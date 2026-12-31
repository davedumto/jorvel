/** Findings of the security review: each test states the safe behaviour. */
import { describe, expect, it } from 'vitest';

import { parseAddress } from './address';
import { NETWORKS } from './network';
import { createRpcClient, RpcTimeoutError } from './rpc';
import type { JsonRpcRequest, RpcTransport } from './rpc';
import { DEFAULT_LOOKBACK_HOURS, prepareTransfer, startRun } from './send';
import type { SendContext, Transfer, TransferInput, TransferResult } from './send';
import { accountFromKey } from './signer';
import { FakeChain } from './testing/fake-chain';

const network = NETWORKS.testnet;
const account = accountFromKey('46'.repeat(32));
const ME = account.address;
const RECIPIENT = '0x1111111111111111111111111111111111111111';
const OTHER = '0x2222222222222222222222222222222222222222';
const GWEI = BigInt(1_000_000_000);
const USDC = (amount: number) => BigInt(Math.round(amount * 1_000_000));

function setup(usdc = 100) {
	const chain = new FakeChain({ head: BigInt(500_000) });
	chain.fund(ME, { usdc: USDC(usdc), eurc: USDC(50) });
	/** A sender on this chain, through its own transport when a test bends one. */
	const context = (transport: RpcTransport = chain.transport): SendContext => ({
		client: createRpcClient({ transport, sleep: chain.sleep }),
		account,
		network,
		sleep: chain.sleep,
		lookbackSeconds: DEFAULT_LOOKBACK_HOURS * 3600,
	});
	return { chain, context };
}

const pay = (input: Partial<TransferInput> = {}) =>
	prepareTransfer({ token: 'USDC', recipient: RECIPIENT, amount: '5', ...input });

async function sendOnce(context: SendContext, transfer: Transfer = pay()) {
	return (await startRun(context, [transfer])).send(transfer);
}

const rpcError = (request: JsonRpcRequest, code: number, message: string) => ({
	status: 200,
	body: { jsonrpc: '2.0', id: request.id, error: { code, message } },
});

/** The provider passes the first transaction on itself, and answers from the backend that refused. */
const resentByProvider =
	(chain: FakeChain): RpcTransport =>
	async (request) => {
		const first = request.method === 'eth_sendRawTransaction' && chain.broadcasts.length === 0;
		const answer = await chain.transport(request);
		return first ? rpcError(request, -32003, 'nonce too low') : answer;
	};

/** "latest" and the count at it come from a backend that stopped at block `before`. */
const oldBlock =
	(chain: FakeChain, before: bigint): RpcTransport =>
	async (request) => {
		const [first, tag] = request.params as [string, string];
		if (request.method === 'eth_getTransactionCount' && tag !== 'latest') {
			if (BigInt(tag) <= before) {
				return { status: 200, body: { jsonrpc: '2.0', id: request.id, result: '0x0' } };
			}
		}
		return await chain.transport(
			request.method === 'eth_getBlockByNumber' && first === 'latest'
				? { ...request, params: [`0x${before.toString(16)}`, false] }
				: request,
		);
	};

describe('two payments that look alike but are not the same one', () => {
	it('two runs at once never both report "sent" for one transfer on-chain', async () => {
		const { chain, context } = setup();
		// Both runs read the nonce before either broadcasts, as two n8n executions can.
		let arrived = 0;
		let release = () => {};
		const both = new Promise<void>((resolve) => (release = resolve));
		const together: RpcTransport = async (request) => {
			const answer = await chain.transport(request);
			if (request.method === 'eth_getTransactionCount' && arrived < 2) {
				arrived += 1;
				if (arrived === 2) release();
				await both;
			}
			return answer;
		};

		// For example, two different orders each refunding 5 USDC to one customer.
		const results = await Promise.all([sendOnce(context(together)), sendOnce(context(together))]);

		const reported = results.filter((result) => result.status === 'sent').length;
		expect(chain.payments()).toHaveLength(reported);
	});

	it('a lagging transaction count does not turn the last run’s payment into this one', async () => {
		const { chain, context } = setup();
		const first = await sendOnce(context());

		chain.failNext('stale', { method: 'eth_getTransactionCount' });
		const second: TransferResult = await sendOnce(context());

		// The network refuses the used nonce. Without a reference it is not signed again.
		expect(second.status).toBe('unknown');
		expect(second.transactionHash).not.toBe(first.transactionHash);
		expect(chain.payments()).toHaveLength(1);
	});
});

describe('a lagging RPC backend', () => {
	it('does not make a mined payment be signed and paid a second time', async () => {
		const { chain, context } = setup();
		// The count is current; the receipt and the transaction are about 4 seconds behind.
		chain.failNext('missing', { method: 'eth_getTransactionReceipt', times: 4 });
		chain.failNext('missing', { method: 'eth_getTransactionByHash', times: 2 });

		await sendOnce(context());

		expect(chain.payments()).toHaveLength(1);
	});

	it('does not make a referenced payment be paid again', async () => {
		const { chain, context } = setup();
		const before = chain.head;
		await sendOnce(context(), pay({ reference: 'order-1' }));

		// "latest" comes from a backend that has not seen that block; the nonce count has.
		const lagging: RpcTransport = async (request) => {
			const [first, tag] = request.params as [string, string];
			// A count asked for at that older block is the older count.
			if (request.method === 'eth_getTransactionCount' && tag !== 'latest') {
				if (BigInt(tag) <= before) {
					return { status: 200, body: { jsonrpc: '2.0', id: request.id, result: '0x0' } };
				}
			}
			return await chain.transport(
				request.method === 'eth_getBlockByNumber' && first === 'latest'
					? { ...request, params: [`0x${before.toString(16)}`, false] }
					: request,
			);
		};
		await sendOnce(context(lagging), pay({ reference: 'order-1' }));

		expect(chain.payments()).toHaveLength(1);
	});
});

describe('M1: the fee the RPC endpoint names', () => {
	it('is refused above 200 Gwei per gas, the default, and nothing is signed', async () => {
		const { chain, context } = setup();
		// Signed at twice the price: 201 Gwei.
		chain.gasPrice = BigInt(100_500_000_000);

		await expect(sendOnce(context())).rejects.toThrow(
			'The fee would be 201 Gwei per gas, above the maximum of 200 Gwei. Nothing was sent.',
		);
		expect(chain.broadcasts).toHaveLength(0);
	});

	it('is paid at exactly the maximum', async () => {
		const { chain, context } = setup();
		chain.gasPrice = BigInt(100) * GWEI;

		await expect(sendOnce(context())).resolves.toMatchObject({ status: 'sent' });
	});

	it('is paid above the default when the owner raises the maximum', async () => {
		const { chain, context } = setup();
		chain.gasPrice = BigInt(150) * GWEI;

		await expect(sendOnce(context(), pay({ maxFeeGwei: 400 }))).resolves.toMatchObject({
			status: 'sent',
		});
	});

	it.each([0, 19, 20.5, -1, '', 'high', null, Number.POSITIVE_INFINITY, true])(
		'takes no maximum of %j',
		(maxFeeGwei) => {
			expect(() => pay({ maxFeeGwei })).toThrow('whole number of Gwei, at least 20');
		},
	);
});

describe('M2 and SR-1: the node took the transaction, then answered with an error', () => {
	/**
	 * Try 1 reaches the mempool but its answer is lost; the retry is answered with an error, and the
	 * backend asked next has not seen the pending transaction.
	 */
	const answeredWith = (chain: FakeChain, code: number, message: string): RpcTransport => {
		let sends = 0;
		return async (request) => {
			if (request.method !== 'eth_sendRawTransaction') return await chain.transport(request);
			sends += 1;
			if (sends === 1) {
				chain.sends.push('hold');
				await chain.transport(request);
				throw new RpcTimeoutError();
			}
			return rpcError(request, code, message);
		};
	};

	it.each([
		[-32005, 'request limit exceeded'],
		[-32000, 'insufficient funds for gas * price + value'],
		[-32003, 'nonce too low'],
	])('reports unknown, never "Nothing was sent", after error %i', async (code, message) => {
		const { chain, context } = setup();
		chain.failNext('missing', { method: 'eth_getTransactionByHash', times: 2 });

		const result = await sendOnce(context(answeredWith(chain, code, message)));

		expect(result.status).toBe('unknown');
		chain.mine(chain.pending[0]);
		expect(chain.payments()).toHaveLength(1);
	});

	it.each([
		[-32603, 'internal error'],
		[-32005, 'request limit exceeded'],
	])(
		'reports unknown after error %i with no lost answer: it says nothing',
		async (code, message) => {
			const { chain, context } = setup();
			let first = true;
			const transport: RpcTransport = async (request) => {
				if (request.method !== 'eth_sendRawTransaction' || !first) {
					return await chain.transport(request);
				}
				first = false;
				chain.sends.push('hold');
				await chain.transport(request);
				return rpcError(request, code, message);
			};
			chain.failNext('missing', { method: 'eth_getTransactionByHash', times: 2 });

			await expect(sendOnce(context(transport))).resolves.toMatchObject({ status: 'unknown' });
		},
	);

	it('reports unknown when another payment holds the nonce, as it cannot be sure', async () => {
		const { chain, context } = setup();
		chain.sends.push('hold');
		await sendOnce(context());

		await expect(sendOnce(context(), pay({ recipient: OTHER }))).resolves.toMatchObject({
			status: 'unknown',
		});
	});
});

describe('SR-2: the RPC provider sends the transaction on to a second backend itself', () => {
	it('does not sign and pay a second time', async () => {
		const { chain, context } = setup();
		chain.failNext('missing', { method: 'eth_getTransactionReceipt', times: 4 });
		chain.failNext('missing', { method: 'eth_getTransactionByHash', times: 2 });

		await sendOnce(context(resentByProvider(chain)));

		expect(chain.payments()).toHaveLength(1);
		expect(new Set(chain.broadcasts).size).toBe(1);
	});

	it('reports unknown, with one signature, when the receipt never shows', async () => {
		const { chain, context } = setup();
		chain.failNext('missing', { method: 'eth_getTransactionReceipt', times: 1000 });
		chain.failNext('missing', { method: 'eth_getTransactionByHash', times: 1000 });

		const result = await sendOnce(context(resentByProvider(chain)));

		expect(result.status).toBe('unknown');
		expect(new Set(chain.broadcasts).size).toBe(1);
		expect(chain.payments()).toHaveLength(1);
	});
});

describe('M4: a reference that was already used for another payment', () => {
	const first = { reference: 'order-1' };
	const others: Array<[string, Partial<TransferInput>]> = [
		['recipient', { recipient: OTHER }],
		['amount', { amount: '7' }],
		['token', { token: 'EURC' }],
	];

	it.each(others)('fails with another %s, against the chain', async (_, change) => {
		const { chain, context } = setup();
		const sent = await sendOnce(context(), pay(first));

		await expect(sendOnce(context(), pay({ ...first, ...change }))).rejects.toThrow(
			`This payment reference was already used for another payment: 5 USDC to ${RECIPIENT} (${sent.transactionHash}). Nothing was sent.`,
		);
		expect(chain.payments()).toHaveLength(1);
	});

	it.each(others)('fails with another %s, within one run', async (_, change) => {
		const { chain, context } = setup();
		const transfers = [pay(first), pay({ ...first, ...change })];
		const run = await startRun(context(), transfers);
		await run.send(transfers[0]);

		await expect(run.send(transfers[1])).rejects.toThrow('already used for another payment');
		expect(chain.payments()).toHaveLength(1);
	});

	it('takes the same payment written differently', async () => {
		const { context } = setup();
		await sendOnce(context(), pay(first));

		await expect(
			sendOnce(context(), pay({ ...first, amount: '5.000000', recipient: RECIPIENT, memo: 'x' })),
		).resolves.toMatchObject({ status: 'already sent' });
	});
});

describe('M5: a reference that was asked for and came out empty', () => {
	it.each(['', '   ', null])('is refused: %j', (reference) => {
		expect(() => pay({ reference })).toThrow('The payment reference is empty');
	});

	it('is not asked of a payment that has no reference at all', () => {
		expect(pay().reference).toBe('');
		expect(pay({ reference: undefined }).reference).toBe('');
	});
});

describe('L1: a contract as the recipient', () => {
	it.each(['usdc', 'eurc', 'memo', 'gatewayWallet', 'gatewayMinter'] as const)(
		'refuses the %s contract',
		(name) => {
			for (const recipient of [network[name], network[name].toLowerCase()]) {
				expect(() => pay({ recipient })).toThrow('a token, Memo or Gateway contract');
			}
		},
	);
});

describe('M3: what was typed where an address belongs', () => {
	const key = `0x${'46'.repeat(32)}`;

	it.each([
		['a private key', key],
		['a private key without 0x', key.slice(2)],
		['an address with a wrong checksum', '0x3ea511d054CeEBC85794977E9Ad63B63BE877C20'],
	])('is never repeated in the error: %s', (_, typed) => {
		let message = '';
		try {
			parseAddress(typed, 'receiving address');
		} catch (error) {
			message = (error as Error).message;
		}
		expect(message).toContain('receiving address');
		expect(message.toLowerCase()).not.toContain(typed.slice(2, 14).toLowerCase());
	});
});

describe('SR-6: a rerun that reads an old block', () => {
	it('says "already sent", not "sent", about the earlier run’s payment', async () => {
		const { chain, context } = setup();
		const before = chain.head;
		await sendOnce(context(), pay({ reference: 'order-1' }));

		const again = await sendOnce(context(oldBlock(chain, before)), pay({ reference: 'order-1' }));

		expect(chain.payments()).toHaveLength(1);
		expect(again.status).toBe('already sent');
	});

	it('says "already sent" about an earlier run’s payment that was still waiting', async () => {
		const { chain, context } = setup();
		chain.sends.push('hold');
		await sendOnce(context(), pay({ reference: 'order-1' }));
		const [waiting] = chain.pending;
		// It reaches a block only after the rerun has broadcast, so the search cannot find it.
		const before = chain.broadcasts.length;
		chain.onSleep = () => {
			if (chain.broadcasts.length > before) chain.mine(waiting);
		};

		await expect(sendOnce(context(), pay({ reference: 'order-1' }))).resolves.toMatchObject({
			status: 'already sent',
			transactionHash: waiting,
		});
	});
});

describe('only a rejection says a payment was refused', () => {
	/** The node takes the transaction, answers with this error, and does not show it yet. */
	const takesThenSays =
		(chain: FakeChain, code: number, message: string): RpcTransport =>
		async (request) => {
			if (request.method !== 'eth_sendRawTransaction') return await chain.transport(request);
			chain.sends.push('hold');
			await chain.transport(request);
			chain.failNext('missing', { method: 'eth_getTransactionByHash' });
			return rpcError(request, code, message);
		};

	it.each([
		[-32002, 'request timed out'],
		[-32016, 'over rate limit'],
		[-32099, 'something this node has never heard of'],
	])('error %i leaves it unknown', async (code, message) => {
		const { chain, context } = setup();

		const result = await sendOnce(context(takesThenSays(chain, code, message)));

		expect(result.status).toBe('unknown');
		chain.mine(chain.pending[0]);
		expect(chain.payments()).toHaveLength(1);
	});

	it.each([-32000, -32003, -32600, -32601, -32602, -32700])(
		'error %i, which rejects the request, still says nothing was sent',
		async (code) => {
			const { chain, context } = setup();
			const rejects: RpcTransport = async (request) =>
				request.method === 'eth_sendRawTransaction'
					? rpcError(request, code, 'rejected')
					: await chain.transport(request);

			await expect(sendOnce(context(rejects))).rejects.toThrow(
				'The network refused the payment: rejected. Nothing was sent.',
			);
		},
	);
});

describe('a rerun while the earlier run’s payment is still waiting', () => {
	/** The first run's payment waits for a block; it gets one while the rerun is waiting. */
	async function rerun(funds: number, gasAfterwards: bigint) {
		const { chain, context } = setup(funds);
		chain.sends.push('hold');
		const first = await sendOnce(context(), pay({ reference: 'order-1' }));

		// The price moved, so the rerun signs other bytes, which the node refuses.
		chain.gasPrice = BigInt(24) * GWEI;
		let sleeps = 0;
		chain.onSleep = () => {
			sleeps += 1;
			if (sleeps !== 3) return;
			chain.mine(first.transactionHash);
			chain.gasPrice = gasAfterwards;
		};
		return { chain, first, second: sendOnce(context(), pay({ reference: 'order-1' })) };
	}

	it.each([
		['the wallet held enough for one payment only', 5.01, BigInt(24) * GWEI],
		['the gas price has passed the maximum fee by then', 100, BigInt(150) * GWEI],
	])('says already sent when %s', async (_, funds, gas) => {
		const { chain, first, second } = await rerun(funds, gas);

		await expect(second).resolves.toMatchObject({
			status: 'already sent',
			transactionHash: first.transactionHash,
		});
		expect(chain.payments()).toHaveLength(1);
	});

	it('still refuses a referenced payment that was never made', async () => {
		const { chain, context } = setup();
		chain.gasPrice = BigInt(150) * GWEI;

		await expect(sendOnce(context(), pay({ reference: 'order-1' }))).rejects.toThrow(
			'above the maximum of 200 Gwei. Nothing was sent.',
		);
		expect(chain.broadcasts).toHaveLength(0);
	});

	it('does not claim anything when it cannot search after refusing', async () => {
		const { chain, context } = setup();
		const run = await startRun(context(), [pay({ reference: 'order-1' })]);
		chain.gasPrice = BigInt(150) * GWEI;
		chain.head += BigInt(1);
		chain.failNext('internal-error', { method: 'eth_getLogs' });

		await expect(run.send(pay({ reference: 'order-1' }))).rejects.toThrow('internal error');
		expect(chain.broadcasts).toHaveLength(0);
	});
});
