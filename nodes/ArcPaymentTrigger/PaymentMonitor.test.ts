import { describe, expect, it } from 'vitest';

import { SYSTEM_EMITTER } from '../../src/core/network';
import { beforeMemoLog, memoLog, txHash } from '../../src/core/testing/fabricate';
import { FakeChain } from '../../src/core/testing/fake-chain';
import { FakeHost, network, ONE, payment, SENDER, WATCHED } from './testing/harness';
import { END_OF_BLOCK } from './position';

const range = (from: number, to: number) =>
	Array.from({ length: to - from + 1 }, (_, i) => from + i);

/** A host that is already watching, with its first scan done. */
async function watching(parameters = {}, chain = new FakeChain({ head: BigInt(100) })) {
	const host = new FakeHost(chain);
	await host.activate(parameters);
	host.socket?.open();
	await host.clock.advance(2000);
	return host;
}

async function announce(host: FakeHost, ...logs: ReturnType<typeof payment>[]) {
	host.mine(...logs);
	for (const log of logs) host.socket.log(log);
	await host.clock.advance(3000);
}

describe('starting position', () => {
	it('starts nothing for payments made before activation, the latest block included', async () => {
		const chain = new FakeChain({ head: BigInt(100), logs: [payment(99), payment(100)] });
		const host = await watching({}, chain);
		// Another block, so that the scan reaches block 100 and has to skip what is in it.
		host.chain.head = BigInt(101);
		host.monitor?.requestScan();
		await host.clock.advance(2000);
		expect(host.chain.ranges().slice(-1)[0]).toEqual([BigInt(100), BigInt(100)]);
		expect(host.delivered).toEqual([]);
		expect(host.saved).toMatchObject({ block: 100, logIndex: END_OF_BLOCK, address: WATCHED });
	});

	it('starts again from the latest block when the watched address changes', async () => {
		const host = await watching();
		host.deactivate();
		host.mine(payment(105, { to: SENDER }));
		await host.activate({ watchedAddress: SENDER });
		await host.clock.advance(2000);
		expect(host.delivered).toEqual([]);
		// The head: the payment's block and the one after it.
		expect(host.saved).toMatchObject({ block: 106, address: SENDER });
	});
});

describe('live mode', () => {
	it('subscribes to logs and new heads, and delivers within seconds of the log', async () => {
		const host = await watching();
		expect(host.socket.url).toBe(network.wsUrl);
		expect(host.socket.sent.map((m) => m.params[0])).toEqual(['logs', 'newHeads']);

		host.mine(payment(101));
		host.socket.log(payment(101));
		// The one wait is the pause before the memo read.
		await host.clock.advance(500);
		expect(host.blocks).toEqual([101]);
		expect(host.saved).toMatchObject({ block: 101, paymentKey: host.delivered[0].paymentKey });
	});

	it('takes nothing from the socket message itself', async () => {
		const host = await watching();
		host.socket.log(payment(101));
		await host.clock.advance(10_000);
		expect(host.delivered).toEqual([]);
	});

	it('scans on a log that names no block', async () => {
		const host = await watching();
		host.mine(payment(101));
		host.socket.receive({ method: 'eth_subscription', params: { result: { topics: [] } } });
		await host.clock.advance(500);
		expect(host.blocks).toEqual([101]);
	});

	it('retries until the HTTP endpoint reaches the announced block', async () => {
		const host = await watching();
		host.socket.log(payment(101));
		await host.clock.advance(700);
		host.mine(payment(101));
		await host.clock.advance(700);
		expect(host.blocks).toEqual([101]);
	});

	it('runs one scan at a time, in block and log order', async () => {
		const host = await watching();
		const logs = [payment(101, { logIndex: 1 }), payment(101), payment(102)];
		host.mine(...logs);
		for (const log of logs) host.socket.log(log);
		host.monitor?.requestScan();
		await host.clock.advance(3000);
		expect(host.delivered.map((p) => [p.blockNumber, p.logIndex])).toEqual([
			[101, 0],
			[101, 1],
			[102, 0],
		]);
	});

	it('scans on the 60-second timer when the socket says nothing', async () => {
		const host = await watching();
		host.mine(payment(101));
		for (let second = 0; second < 62; second++) {
			host.socket.head(101 + second);
			await host.clock.advance(1000);
		}
		expect(host.blocks).toEqual([101]);
		expect(host.sockets).toHaveLength(1);
	});

	it('ignores messages that are not notifications', async () => {
		const host = await watching();
		const before = host.chain.requests.length;
		host.socket.onmessage?.({ data: 'not json' });
		host.socket.receive({ id: 1, result: '0xabc' });
		host.socket.receive({ method: 'eth_subscription', params: { result: {} } });
		await host.clock.advance(1000);
		expect(host.chain.requests).toHaveLength(before);
	});
});

describe('a scan stays one block behind the head that it read', () => {
	/** The newest block of the chain holds a payment, and no block has followed it. */
	function newest(host: FakeHost, block: number) {
		host.chain.logs.push(payment(block));
		host.chain.head = BigInt(block);
	}

	it('leaves the newest block until another follows it', async () => {
		const host = await watching();
		newest(host, 101);
		host.socket.log(payment(101));
		await host.clock.advance(1500);
		expect(host.delivered).toEqual([]);
		expect(host.saved).toMatchObject({ block: 100 });

		host.chain.head = BigInt(102);
		await host.clock.advance(1000);
		expect(host.blocks).toEqual([101]);
	});

	it('asks for no logs past it, even when the head moves during a long catch-up', async () => {
		const host = await watching({ chunkSize: 10, compatibilityMode: true });
		host.chain.head = BigInt(200);
		await host.clock.advance(60_000);
		const first = host.chain.ranges().length;
		expect(first).toBeGreaterThan(0);
		host.chain.head = BigInt(300);
		await host.clock.advance(5_000);
		// The whole of the first catch-up, its later chunks included, ends at 199.
		expect(Math.max(...host.chain.ranges().map(([, to]) => Number(to)))).toBe(199);

		await host.clock.advance(120_000);
		expect(Math.max(...host.chain.ranges().map(([, to]) => Number(to)))).toBe(299);
		expect(host.state).toMatchObject({ block: 299 });
	});
});

describe('a run of payments in one block after another', () => {
	it.each([
		[16, 500],
		[30, 500],
		[6, 1000],
	])('does not hold back the last of %i, a block every %i ms', async (count, blockMs) => {
		const host = await watching();
		const block = async (number: number, pays: boolean) => {
			host.chain.head = BigInt(number);
			host.socket.head(number);
			if (pays) {
				host.chain.logs.push(payment(number));
				host.socket.log(payment(number));
			}
			await host.clock.advance(blockMs);
		};
		for (let number = 101; number <= 100 + count; number += 1) await block(number, true);
		// Five seconds more, without payments: far less than the minute between timed scans.
		const after = 5000 / blockMs;
		for (let extra = 1; extra <= after; extra += 1) await block(100 + count + extra, false);

		expect(host.blocks).toHaveLength(count);
	});
});

describe('WebSocket closes or goes quiet', () => {
	it('reconnects with a growing delay, and the timer keeps scanning meanwhile', async () => {
		const host = await watching();
		host.socket.drop();
		expect(host.sockets).toHaveLength(1);
		await host.clock.advance(1000);
		expect(host.sockets).toHaveLength(2);
		host.socket.drop();
		await host.clock.advance(1999);
		expect(host.sockets).toHaveLength(2);
		await host.clock.advance(1);
		expect(host.sockets).toHaveLength(3);
		expect(host.warnings[1]).toContain('2s');
	});

	it('reconnects after about 10 seconds without a new block', async () => {
		const host = await watching();
		await host.clock.advance(12_000);
		expect(host.sockets[0].closed).toBe(true);
		expect(host.sockets.length).toBeGreaterThan(1);
	});

	it('resets the delay once blocks arrive again', async () => {
		const host = await watching();
		host.socket.drop();
		await host.clock.advance(1000);
		host.socket.head(101);
		host.socket.drop();
		await host.clock.advance(1000);
		expect(host.sockets).toHaveLength(3);
	});

	it('delivers a payment missed while disconnected, once', async () => {
		const host = await watching();
		host.socket.drop();
		host.mine(payment(101));
		await host.clock.advance(1000);
		host.socket.open();
		host.socket.log(payment(101));
		await host.clock.advance(3000);
		expect(host.blocks).toEqual([101]);
	});

	it('ignores the old socket after replacing it', async () => {
		const host = await watching();
		const old = host.socket;
		old.drop();
		await host.clock.advance(1000);
		old.drop();
		old.log(payment(101));
		await host.clock.advance(2000);
		expect(host.sockets).toHaveLength(2);
	});

	it('reconnects when a subscription is refused or the socket errors', async () => {
		const host = await watching();
		host.socket.receive({ id: 1, error: { code: -32000 } });
		await host.clock.advance(1000);
		host.socket.onerror?.();
		await host.clock.advance(2000);
		expect(host.sockets).toHaveLength(3);
	});

	it('stays closed after deactivation', async () => {
		const host = await watching();
		host.socket.drop();
		host.deactivate();
		await host.clock.advance(60_000);
		expect(host.sockets).toHaveLength(1);
	});
});

describe('compatibility mode', () => {
	it.each([
		['the setting is on', { compatibilityMode: true }, {}],
		['Node has no WebSocket', {}, { webSocket: false }],
	])('checks once a minute when %s', async (_, parameters, options) => {
		const host = new FakeHost();
		await host.activate(parameters, options);
		await host.clock.advance(2000);
		host.mine(payment(101));
		await host.clock.advance(55_000);
		expect(host.delivered).toEqual([]);
		await host.clock.advance(6000);
		expect(host.blocks).toEqual([101]);
		expect(host.sockets).toEqual([]);
		expect(host.monitor?.live).toBe(false);
	});
});

describe('restart during catch-up', () => {
	it('delivers every payment once', async () => {
		const host = await watching({ chunkSize: 5 });
		host.deactivate();
		host.mine(...range(101, 130).map((block) => payment(block)));
		host.onEmit = (record) => {
			if (record.blockNumber === 112) host.deactivate();
		};
		await host.activate({ chunkSize: 5 });
		await host.clock.advance(10_000);
		expect(host.blocks).toEqual(range(101, 112));

		host.onEmit = undefined;
		await host.activate({ chunkSize: 5 });
		await host.clock.advance(20_000);
		expect(host.blocks).toEqual(range(101, 130));
	});

	it('resumes between two payments of one block', async () => {
		const host = await watching();
		host.deactivate();
		host.mine(payment(101), payment(101, { logIndex: 1 }));
		host.onEmit = () => host.deactivate();
		await host.activate();
		await host.clock.advance(3000);
		host.onEmit = undefined;
		await host.activate();
		await host.clock.advance(3000);
		expect(host.delivered.map((p) => p.logIndex)).toEqual([0, 1]);
	});
});

describe('RPC unreachable or rate-limited', () => {
	it('retries, then delivers once', async () => {
		const host = await watching();
		host.chain.failNext('rate-limited', { times: 3 });
		await announce(host, payment(101));
		await host.clock.advance(10_000);
		expect(host.blocks).toEqual([101]);
	});

	it('ends the scan, and the next one retries from the same place', async () => {
		const host = await watching();
		// Six for each of the two reads in flight.
		host.chain.failNext('timeout', { method: 'eth_getLogs', times: 12 });
		host.mine(payment(101));
		host.socket.log(payment(101));
		for (let second = 0; second < 40; second++) {
			host.socket.head(101);
			await host.clock.advance(1000);
		}
		expect(host.delivered).toEqual([]);
		expect(host.saved).toMatchObject({ block: 100 });
		expect(host.warnings.join()).toContain('could not scan');

		host.socket.log(payment(101));
		await host.clock.advance(2000);
		expect(host.blocks).toEqual([101]);
	});
});

describe('RPC returns error -32014 near the newest block', () => {
	it('waits briefly and retries', async () => {
		const host = await watching();
		host.chain.failNext('head-not-available', { method: 'eth_getLogs', times: 2 });
		await announce(host, payment(101));
		expect(host.blocks).toEqual([101]);
	});
});

describe('RPC refuses a block range (-32012)', () => {
	it('halves the chunk, keeps the smaller size and misses nothing', async () => {
		const host = await watching();
		host.deactivate();
		host.chain.maxRange = BigInt(8);
		host.mine(...range(101, 140).map((block) => payment(block)));
		await host.activate();
		await host.clock.advance(60_000);
		expect(host.blocks).toEqual(range(101, 140));
		const refused = host.chain.ranges().filter(([from, to]) => to - from >= BigInt(8));
		// 41 blocks, halved twice for transfers, then accepted.
		expect(refused.length).toBeLessThan(10);
	});
});

describe('n8n crashes, or fails to create the run, after the payment was recorded', () => {
	it('gives that payment no run, and Replay from block recovers it', async () => {
		const host = await watching();
		host.createsRuns = false;
		await announce(host, payment(101));
		host.deactivate();
		host.createsRuns = true;
		await host.activate();
		await host.clock.advance(3000);
		expect(host.delivered).toEqual([]);

		host.deactivate();
		await host.activate({ replayFromBlock: '101' });
		await host.clock.advance(3000);
		expect(host.blocks).toEqual([101]);
	});
});

describe('The workflow is deactivated during a scan', () => {
	it('stops before recording or handing over the next payment', async () => {
		const host = await watching();
		host.onEmit = () => host.deactivate();
		await announce(host, payment(101), payment(102), payment(103));
		expect(host.blocks).toEqual([101]);
		expect(host.saved).toMatchObject({ block: 101, logIndex: 0 });
		expect(host.state).toEqual(host.saved);
	});

	it('does not mark a range as read when stopped while reading it', async () => {
		const chain = new FakeChain({ head: BigInt(100) });
		const answer = chain.transport;
		const hook: { onRead?: () => void } = {};
		Object.assign(chain, {
			transport: async (request: Parameters<typeof answer>[0]) => {
				if (request.method === 'eth_getLogs') hook.onRead?.();
				return answer(request);
			},
		});
		const host = await watching({}, chain);
		hook.onRead = () => host.deactivate();
		host.mine(payment(101, { to: SENDER }));
		host.monitor?.requestScan();
		await host.clock.advance(1000);
		expect(host.state.block).toBe(100);
	});

	it('records nothing when stopped while reading', async () => {
		const host = await watching();
		host.mine(payment(101));
		host.chain.failNext('timeout', { method: 'eth_getLogs' });
		host.socket.log(payment(101));
		await host.clock.advance(100);
		host.deactivate();
		await host.clock.advance(5000);
		expect(host.delivered).toEqual([]);
		expect(host.state).toMatchObject({ block: 100 });
	});
});

describe('Replay from block is left set', () => {
	it('applies it once, and again only when its value changes', async () => {
		const host = await watching();
		await announce(host, payment(101), payment(102));
		const restart = async (replayFromBlock: string) => {
			host.deactivate();
			await host.activate({ replayFromBlock });
			await host.clock.advance(3000);
		};

		await restart('102');
		expect(host.blocks).toEqual([101, 102, 102]);
		await restart('102');
		expect(host.blocks).toEqual([101, 102, 102]);
		await restart('101');
		expect(host.blocks).toEqual([101, 102, 102, 101, 102]);
		await restart('');
		await restart('101');
		expect(host.blocks).toEqual([101, 102, 102, 101, 102, 101, 102]);
	});

	it('starts nothing twice after a replay that found nothing and a restart', async () => {
		const host = await watching({ replayFromBlock: '50' });
		host.deactivate();
		// The quiet trigger's later position was never saved, so the empty blocks are read again.
		await host.activate({ replayFromBlock: '50' });
		expect(host.state.block).toBe(50);
		await host.clock.advance(3000);
		host.socket.open();
		await announce(host, payment(101));
		host.deactivate();
		await host.activate({ replayFromBlock: '50' });
		await host.clock.advance(3000);
		expect(host.blocks).toEqual([101]);
	});

	it('wins over the starting position on first activation', async () => {
		const chain = new FakeChain({ head: BigInt(100), logs: [payment(90)] });
		const host = await watching({ replayFromBlock: '90' }, chain);
		expect(host.blocks).toEqual([90]);
	});

	it('waits for a block that does not exist yet without moving back', async () => {
		const host = await watching({ replayFromBlock: '150' });
		expect(host.state.block).toBe(150);
		await announce(host, payment(150));
		expect(host.blocks).toEqual([150]);
	});
});

describe('A look-alike token reaches the watched address', () => {
	it('ignores it, and the USDC token contract too', async () => {
		const host = await watching();
		await announce(
			host,
			payment(101, { emitter: '0x9999999999999999999999999999999999999999' }),
			payment(102, { emitter: network.usdc, units: BigInt(1_000_000) }),
		);
		expect(host.delivered).toEqual([]);
	});
});

describe('Workflow fails on a payment from the trigger', () => {
	it('does not start it again', async () => {
		const host = await watching();
		await announce(host, payment(101));
		await host.clock.advance(180_000);
		expect(host.blocks).toEqual([101]);
	});
});

describe('filters', () => {
	const minted = (block: number) =>
		payment(block, { from: '0x0000000000000000000000000000000000000000' });
	const eurc = (block: number, units = BigInt(1_000_000)) =>
		payment(block, { emitter: network.eurc, units });

	it('ignores minted USDC by default', async () => {
		const host = await watching();
		await announce(host, minted(101), payment(102));
		expect(host.blocks).toEqual([102]);
	});

	it('delivers minted USDC as kind "mint" when the setting is off', async () => {
		const host = await watching({ ignoreMintedUsdc: false });
		await announce(host, minted(101));
		expect(host.delivered).toMatchObject([{ kind: 'mint' }]);
	});

	it.each([
		['USDC', [101]],
		['EURC', [102]],
		['both', [101, 102]],
	])('reads only the chosen token: %s', async (token, blocks) => {
		const host = await watching({ token });
		await announce(host, payment(101), eurc(102));
		expect(host.blocks).toEqual(blocks);
	});

	it('applies the minimum to the exact amount, and still moves past smaller payments', async () => {
		const host = await watching({ minimumAmount: '1' });
		await announce(
			host,
			payment(101, { units: ONE - BigInt(1) }),
			payment(102),
			eurc(103, BigInt(999_999)),
		);
		expect(host.blocks).toEqual([102]);
		expect(host.state.block).toBe(103);
	});

	const memoId = txHash(0xabc);
	const withMemo = (block: number, text: string) => [
		beforeMemoLog({ emitter: network.memo, index: block, block, logIndex: 0, tx: txHash(block) }),
		payment(block, { logIndex: 1, tx: txHash(block) }),
		memoLog({
			emitter: network.memo,
			index: block,
			memoId,
			memo: text,
			block,
			logIndex: 2,
			tx: txHash(block),
		}),
	];

	it.each([
		['the exact memo text', 'order-1', [101]],
		['the memo ID', memoId.toUpperCase().replace('0X', '0x'), [101, 102]],
		['nothing that matches part of a memo', 'order', []],
	])('filters by %s', async (_, memoFilter, blocks) => {
		const host = await watching({ memoFilter });
		await announce(host, ...withMemo(101, 'order-1'), ...withMemo(102, 'order-2'), payment(103));
		expect(host.blocks).toEqual(blocks);
	});

	const memoReads = (host: FakeHost) =>
		host.chain.requests.filter((r) => JSON.stringify(r.params).includes(network.memo));

	it('asks for memos together with the transfers on a short range', async () => {
		const host = await watching();
		const before = host.chain.requests.length;
		await announce(host, payment(101));
		const methods = host.chain.requests.slice(before).map((r) => JSON.stringify(r.params));
		expect(methods[1]).toContain(network.memo);
		expect(methods[2]).toContain(SYSTEM_EMITTER);
	});

	it('on a long range reads the Memo contract only where a transfer was found', async () => {
		const host = await watching();
		host.deactivate();
		host.mine(payment(101, { to: SENDER }));
		host.chain.head = BigInt(1000);
		const before = memoReads(host).length;
		await host.activate();
		await host.clock.advance(3000);
		expect(memoReads(host)).toHaveLength(before);

		host.deactivate();
		host.mine(payment(1500));
		await host.activate();
		await host.clock.advance(3000);
		expect(memoReads(host).slice(before)).toHaveLength(1);
		expect(memoReads(host)[before].params[0]).toMatchObject({
			fromBlock: '0x5dc',
			toBlock: '0x5dc',
		});
	});

	it('ends the scan when the memos cannot be read, and retries', async () => {
		const host = await watching();
		const answer = host.chain.transport;
		let fail = true;
		host.deactivate();
		Object.assign(host.chain, {
			transport: async (request: Parameters<typeof answer>[0]) => {
				if (fail && JSON.stringify(request.params).includes(network.memo)) {
					throw new Error('ECONNRESET');
				}
				return answer(request);
			},
		});
		host.mine(payment(101));
		await host.activate();
		await host.clock.advance(3000);
		expect(host.delivered).toEqual([]);
		fail = false;
		await host.clock.advance(61_000);
		expect(host.blocks).toEqual([101]);
	});
});
