import { describe, expect, it } from 'vitest';
import type { JsonRpcRequest, RawLog, TransportResponse } from './rpc';
import {
	createRpcClient,
	readLogs,
	RpcHttpError,
	RpcMalformedError,
	RpcRangeTooLargeError,
	RpcResponseError,
	RpcTimeoutError,
} from './rpc';
import { transferLog } from './testing/fabricate';
import { FakeChain } from './testing/fake-chain';

const n = (value: number) => BigInt(value);
const address = '0x1111111111111111111111111111111111111111';

function setup(chain = new FakeChain({ head: n(100) })) {
	const client = createRpcClient({ transport: chain.transport, sleep: chain.sleep });
	return { chain, client };
}

function log(block: number, logIndex = 0): RawLog {
	return transferLog({
		emitter: address,
		from: address,
		to: address,
		units: n(1),
		block,
		logIndex,
	});
}

/** A client whose transport always gives the same answer. */
function answering(respond: (request: JsonRpcRequest) => TransportResponse) {
	return createRpcClient({
		transport: async (request) => respond(request),
		sleep: async () => {},
	});
}

describe('typed calls', () => {
	it('reads the chain ID and block number as bigint', async () => {
		const { client, chain } = setup();
		await expect(client.chainId()).resolves.toBe(n(5042002));
		await expect(client.blockNumber()).resolves.toBe(n(100));
		expect(chain.requests.map((r) => r.method)).toEqual(['eth_chainId', 'eth_blockNumber']);
		expect(chain.requests[0].id).not.toBe(chain.requests[1].id);
	});

	it('sends a log filter with hex block numbers', async () => {
		const { client, chain } = setup(new FakeChain({ head: n(100), logs: [log(16)] }));
		await expect(client.getLogs({ fromBlock: n(16), toBlock: n(31), address })).resolves.toEqual([
			{ ...log(16), removed: false },
		]);
		expect(chain.requests[0].params).toEqual([
			{ fromBlock: '0x10', toBlock: '0x1f', address, topics: undefined },
		]);
	});

	it.each([
		['no body', { status: 200, body: undefined }],
		['a text body', { status: 200, body: 'nope' }],
		['no result', { status: 200, body: { jsonrpc: '2.0', id: 1 } }],
		['another id', { status: 200, body: { jsonrpc: '2.0', id: 999, result: '0x1' } }],
		['a number result', { status: 200, body: { jsonrpc: '2.0', id: 1, result: 1 } }],
		['an empty quantity', { status: 200, body: { jsonrpc: '2.0', id: 1, result: '0x' } }],
	])('rejects %s', async (_, response) => {
		await expect(answering(() => response).blockNumber()).rejects.toThrow(RpcMalformedError);
	});

	it.each([
		['not a list', {}],
		['a null entry', [null]],
		['a pending log', [{ ...log(1), blockNumber: null }]],
		['a log without an index', [{ ...log(1), logIndex: undefined }]],
		['a log with a bad topic', [{ ...log(1), topics: [1] }]],
	])('rejects logs that are %s', async (_, result) => {
		const client = answering((r) => ({ status: 200, body: { id: r.id, result } }));
		await expect(client.getLogs({ fromBlock: n(1), toBlock: n(1) })).rejects.toThrow(
			RpcMalformedError,
		);
	});

	it('surfaces other JSON-RPC errors without retrying', async () => {
		let calls = 0;
		const client = answering((r) => {
			calls += 1;
			return { status: 400, body: { id: r.id, error: { code: -32602, message: 'bad params' } } };
		});
		await expect(client.blockNumber()).rejects.toMatchObject({
			name: 'RpcResponseError',
			code: -32602,
			method: 'eth_blockNumber',
		});
		expect(calls).toBe(1);
	});

	it('surfaces an HTTP error that has no JSON-RPC error', async () => {
		const client = answering(() => ({ status: 503, body: 'unavailable' }));
		await expect(client.chainId()).rejects.toMatchObject({ name: 'RpcHttpError', status: 503 });
	});

	it('surfaces a transport failure that is not a timeout', async () => {
		let calls = 0;
		const client = createRpcClient({
			transport: async () => {
				calls += 1;
				throw new Error('ECONNREFUSED');
			},
			sleep: async () => {},
		});
		await expect(client.chainId()).rejects.toThrow('ECONNREFUSED');
		expect(calls).toBe(1);
	});
});

describe('retries', () => {
	it('retries -32014 after a short wait', async () => {
		const { client, chain } = setup();
		chain.failNext('head-not-available', { times: 2 });
		await expect(client.blockNumber()).resolves.toBe(n(100));
		expect(chain.sleeps).toEqual([500, 500]);
	});

	it('gives up on -32014 after the limit', async () => {
		const { client, chain } = setup();
		chain.failNext('head-not-available', { times: 6 });
		await expect(client.blockNumber()).rejects.toThrow(RpcResponseError);
		expect(chain.requests).toHaveLength(6);
	});

	it.each(['rate-limited', 'timeout'] as const)(
		'backs off with growing delays on %s',
		async (f) => {
			const { client, chain } = setup();
			chain.failNext(f, { times: 3 });
			await expect(client.blockNumber()).resolves.toBe(n(100));
			expect(chain.sleeps).toEqual([1000, 2000, 4000]);
		},
	);

	it.each([
		['rate-limited', RpcHttpError],
		['timeout', RpcTimeoutError],
	] as const)('gives up on %s after the limit', async (fault, error) => {
		const { client, chain } = setup();
		chain.failNext(fault, { times: 6 });
		await expect(client.blockNumber()).rejects.toThrow(error);
		expect(chain.requests).toHaveLength(6);
		expect(chain.sleeps).toEqual([1000, 2000, 4000, 8000, 16000]);
	});

	it('caps the delay', async () => {
		const chain = new FakeChain();
		const client = createRpcClient({
			transport: chain.transport,
			sleep: chain.sleep,
			retry: { backoffMaxDelayMs: 2500 },
		});
		chain.failNext('timeout', { times: 4 });
		await client.blockNumber();
		expect(chain.sleeps).toEqual([1000, 2000, 2500, 2500]);
	});

	it('counts the two kinds of retry separately', async () => {
		const { client, chain } = setup();
		chain.failNext('rate-limited', { times: 5 });
		chain.failNext('head-not-available', { times: 5 });
		await expect(client.blockNumber()).resolves.toBe(n(100));
		expect(chain.requests).toHaveLength(11);
	});

	it('surfaces -32012 at once', async () => {
		const { client, chain } = setup();
		chain.failNext('range-too-large');
		await expect(client.getLogs({ fromBlock: n(1), toBlock: n(2) })).rejects.toThrow(
			RpcRangeTooLargeError,
		);
		expect(chain.requests).toHaveLength(1);
		expect(chain.sleeps).toEqual([]);
	});
});

describe('readLogs', () => {
	const read = (chain: FakeChain, from: number, to: number, chunkSize?: number) =>
		readLogs(
			setup(chain).client,
			{ fromBlock: n(from), toBlock: n(to) },
			{
				sleep: chain.sleep,
				chunkSize,
			},
		);

	it('walks the range in chunks of 9,999 blocks, both ends included', async () => {
		const chain = new FakeChain({ head: n(30_000), logs: [log(1), log(10_000), log(20_005)] });
		const logs = await read(chain, 1, 20_005);
		expect(chain.ranges()).toEqual([
			[n(1), n(9999)],
			[n(10_000), n(19_998)],
			[n(19_999), n(20_005)],
		]);
		expect(logs.map((l) => Number(l.blockNumber))).toEqual([1, 10_000, 20_005]);
		expect(chain.sleeps).toEqual([200, 200]);
	});

	it('reads one block', async () => {
		const chain = new FakeChain({ head: n(10), logs: [log(5)] });
		await expect(read(chain, 5, 5)).resolves.toHaveLength(1);
		expect(chain.sleeps).toEqual([]);
	});

	it('reads nothing when the start is past the end', async () => {
		const chain = new FakeChain({ head: n(10) });
		await expect(read(chain, 6, 5)).resolves.toEqual([]);
		expect(chain.requests).toEqual([]);
	});

	it('halves the chunk on -32012 and keeps the smaller size', async () => {
		const chain = new FakeChain({ head: n(100), logs: [log(1), log(26), log(100)] });
		chain.maxRange = n(30);
		const logs = await read(chain, 1, 100, 100);
		expect(chain.ranges()).toEqual([
			[n(1), n(100)],
			[n(1), n(50)],
			[n(1), n(25)],
			[n(26), n(50)],
			[n(51), n(75)],
			[n(76), n(100)],
		]);
		expect(logs.map((l) => Number(l.blockNumber))).toEqual([1, 26, 100]);
	});

	it('halves from the blocks asked for when fewer than a chunk remain', async () => {
		const chain = new FakeChain({ head: n(10) });
		chain.failNext('range-too-large');
		await read(chain, 1, 10);
		expect(chain.ranges()).toEqual([
			[n(1), n(10)],
			[n(1), n(5)],
			[n(6), n(10)],
		]);
	});

	it('halves when there are too many results', async () => {
		const chain = new FakeChain({ head: n(4), logs: [log(1), log(2), log(3), log(4)] });
		chain.maxResults = 2;
		await expect(read(chain, 1, 4)).resolves.toHaveLength(4);
	});

	it('gives up when a single block is refused', async () => {
		const chain = new FakeChain({ head: n(4), logs: [log(1, 0), log(1, 1)] });
		chain.maxResults = 1;
		await expect(read(chain, 1, 4)).rejects.toThrow(RpcRangeTooLargeError);
	});

	it('returns logs in block and log-index order', async () => {
		const chain = new FakeChain({
			head: n(5),
			logs: [log(3, 1), log(2, 10), log(3, 0), log(2, 2)],
		});
		const logs = await read(chain, 1, 5);
		expect(logs.map((l) => [Number(l.blockNumber), Number(l.logIndex)])).toEqual([
			[2, 2],
			[2, 10],
			[3, 0],
			[3, 1],
		]);
	});

	it('throws rather than return part of a range', async () => {
		const chain = new FakeChain({ head: n(30_000), logs: [log(1)] });
		const { client } = setup(chain);
		let calls = 0;
		const failing = {
			getLogs: async (filter: Parameters<typeof client.getLogs>[0]) => {
				calls += 1;
				if (calls === 2) throw new RpcTimeoutError();
				return client.getLogs(filter);
			},
		};
		await expect(
			readLogs(failing, { fromBlock: n(1), toBlock: n(20_000) }, { sleep: chain.sleep }),
		).rejects.toThrow(RpcTimeoutError);
	});

	it.each([0, -1, 1.5, Number.NaN])('refuses a chunk size of %s', async (size) => {
		await expect(read(new FakeChain(), 1, 2, size)).rejects.toThrow(RangeError);
	});

	it('refuses a negative start', async () => {
		await expect(read(new FakeChain(), -1, 2)).rejects.toThrow(/negative/);
	});
});

describe('FakeChain', () => {
	it('fails only the method named', async () => {
		const chain = new FakeChain({ head: n(5) });
		const { client } = setup(chain);
		chain.failNext('timeout', { method: 'eth_getLogs' });
		await expect(client.blockNumber()).resolves.toBe(n(5));
		expect(chain.sleeps).toEqual([]);
		await client.getLogs({ fromBlock: n(1), toBlock: n(5) });
		expect(chain.sleeps).toEqual([1000]);
	});

	it('filters by topic and answers unknown methods with an error', async () => {
		const chain = new FakeChain({ head: n(5), logs: [log(1)] });
		const { client } = setup(chain);
		const range = { fromBlock: n(1), toBlock: n(5) };
		await expect(
			client.getLogs({ ...range, topics: [null, log(1).topics[1]] }),
		).resolves.toHaveLength(1);
		await expect(client.getLogs({ ...range, topics: [['0x00']] })).resolves.toEqual([]);
		const response = await chain.transport({ jsonrpc: '2.0', id: 1, method: 'x', params: [] });
		expect(response.body).toMatchObject({ error: { code: -32601 } });
	});
});
