import { describe, expect, it } from 'vitest';
import { NETWORKS } from './network';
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
	it('counts transactions as of the latest block, or of the one given', async () => {
		const { client, chain } = setup();
		await client.getTransactionCount(`0x${'1'.repeat(40)}`);
		await client.getTransactionCount(`0x${'1'.repeat(40)}`, n(100));

		expect(chain.requests.map((r) => r.params[1])).toEqual(['latest', '0x64']);
	});

	it.each([
		['a timeout, so the node may have acted', 'timeout', true],
		['a rate limit, which says it did not', 'rate-limited', false],
	] as const)('tells whether an error came after %s', async (_name, fault, mayHaveActed) => {
		const { client, chain } = setup();
		chain.failNext(fault);
		chain.failNext('internal-error');

		await expect(client.chainId()).rejects.toMatchObject({ mayHaveActed });
	});

	it.each([
		[200, false],
		[400, false],
		[500, true],
		[504, true],
	])(
		'takes an error with status %i to mean it may have acted: %s',
		async (status, mayHaveActed) => {
			const client = answering((request) => ({
				status,
				body: { jsonrpc: '2.0', id: request.id, error: { code: -32000, message: 'no' } },
			}));

			await expect(client.sendRawTransaction('0x02')).rejects.toMatchObject({ mayHaveActed });
		},
	);

	it('reads the chain ID and block number as bigint', async () => {
		const { client, chain } = setup();
		await expect(client.chainId()).resolves.toBe(n(NETWORKS.testnet.chainId));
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

describe('the calls used to send', () => {
	const HASH = `0x${'ab'.repeat(32)}`;
	const RECEIPT = {
		transactionHash: HASH,
		from: address,
		status: '0x1',
		blockNumber: '0x10',
		gasUsed: '0x5208',
		effectiveGasPrice: '0x5',
		logs: [log(16)],
	};
	const result = (value: unknown) =>
		answering((request) => ({
			status: 200,
			body: { jsonrpc: '2.0', id: request.id, result: value },
		}));

	it('asks for what it needs, with the address and the latest block', async () => {
		const requests: JsonRpcRequest[] = [];
		const client = answering((request) => {
			requests.push(request);
			return { status: 200, body: { jsonrpc: '2.0', id: request.id, result: '0x7' } };
		});
		const call = { from: address, to: address, data: '0x' };

		await expect(client.getBalance(address)).resolves.toBe(n(7));
		await expect(client.getTransactionCount(address)).resolves.toBe(n(7));
		await expect(client.gasPrice()).resolves.toBe(n(7));
		await expect(client.maxPriorityFeePerGas()).resolves.toBe(n(7));
		await expect(client.estimateGas(call)).resolves.toBe(n(7));
		expect(requests.map((r) => [r.method, r.params])).toEqual([
			['eth_getBalance', [address, 'latest']],
			['eth_getTransactionCount', [address, 'latest']],
			['eth_gasPrice', []],
			['eth_maxPriorityFeePerGas', []],
			['eth_estimateGas', [call]],
		]);
	});

	it('reads a receipt, a transaction and a block', async () => {
		await expect(result(RECEIPT).getTransactionReceipt(HASH)).resolves.toMatchObject({
			succeeded: true,
			blockNumber: n(16),
			gasUsed: n(21000),
			gasPrice: n(5),
		});
		await expect(
			result({ ...RECEIPT, status: '0x0' }).getTransactionReceipt(HASH),
		).resolves.toMatchObject({ succeeded: false });
		await expect(result(null).getTransactionReceipt(HASH)).resolves.toBeNull();

		const transaction = { hash: HASH, from: address, blockNumber: null };
		await expect(result(transaction).getTransaction(HASH)).resolves.toEqual(transaction);
		await expect(
			result({ ...transaction, blockNumber: '0x2' }).getTransaction(HASH),
		).resolves.toMatchObject({ blockNumber: n(2) });
		await expect(result(null).getTransaction(HASH)).resolves.toBeNull();

		await expect(result({ number: '0x9', timestamp: '0xa' }).getBlock(n(9))).resolves.toEqual({
			number: n(9),
			timestamp: n(10),
		});
	});

	it.each([
		['a receipt that is not an object', 'getTransactionReceipt', 'x'],
		['a receipt without logs', 'getTransactionReceipt', { ...RECEIPT, logs: null }],
		['a receipt with a bad hash', 'getTransactionReceipt', { ...RECEIPT, transactionHash: '0x1' }],
		['a receipt with a bad sender', 'getTransactionReceipt', { ...RECEIPT, from: 7 }],
		['a transaction that is a list', 'getTransaction', []],
		['a block that is missing', 'getBlock', null],
		['call data that is not hex', 'call', 'zz'],
		['a transaction hash that is short', 'sendRawTransaction', '0x12'],
	] as const)('refuses %s', async (_name, method, value) => {
		const client = result(value) as unknown as Record<string, (input: string) => Promise<unknown>>;
		await expect(client[method](HASH)).rejects.toThrow(RpcMalformedError);
	});

	it('keeps the node’s own words for an error', async () => {
		const client = answering((request) => ({
			status: 200,
			body: {
				jsonrpc: '2.0',
				id: request.id,
				error: { code: -32000, message: 'Blocked address' },
			},
		}));

		await expect(client.sendRawTransaction('0x02')).rejects.toMatchObject({
			reason: 'Blocked address',
			code: -32000,
		});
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
