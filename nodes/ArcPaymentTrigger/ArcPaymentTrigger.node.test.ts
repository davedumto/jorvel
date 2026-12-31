import { sleep } from 'n8n-workflow';
import type { IDataObject, INodeExecutionData, ITriggerFunctions } from 'n8n-workflow';
import { afterEach, describe, expect, it, vi } from 'vitest';

import type { JsonRpcRequest } from '../../src/core/rpc';
import { beforeMemoLog, memoLog, txHash } from '../../src/core/testing/fabricate';
import { FakeChain } from '../../src/core/testing/fake-chain';
import { rpcTransport } from '../shared/arcConnection';
import { ArcPaymentTrigger } from './ArcPaymentTrigger.node';
import { FakeSocket, network, payment, WATCHED } from './testing/harness';

function context(
	options: {
		chain?: FakeChain;
		parameters?: IDataObject;
		mode?: string;
		state?: IDataObject;
	} = {},
) {
	const chain = options.chain ?? new FakeChain({ head: BigInt(100) });
	const emitted: IDataObject[] = [];
	const warnings: string[] = [];
	const state = options.state ?? {};
	const parameters: IDataObject = {
		watchedAddress: WATCHED,
		token: 'USDC',
		minimumAmount: '0',
		ignoreMintedUsdc: true,
		options: {},
		...options.parameters,
	};
	const functions = {
		getCredentials: async () => ({ network: 'testnet' }),
		getNodeParameter: (name: string, fallback?: unknown) => parameters[name] ?? fallback,
		getNode: () => ({ name: 'Arc Payment Trigger', type: 'arcPaymentTrigger' }),
		getMode: () => options.mode ?? 'trigger',
		getWorkflowStaticData: () => state,
		logger: { warn: (message: string) => warnings.push(message) },
		emit: (data: INodeExecutionData[][]) => emitted.push(...data[0].map((item) => item.json)),
		helpers: {
			returnJsonArray: (items: IDataObject[]) => items.map((json) => ({ json })),
			httpRequest: async (request: { body: JsonRpcRequest }) => {
				const { status, body } = await chain.transport(request.body);
				return { statusCode: status, body };
			},
		},
	} as unknown as ITriggerFunctions;
	const start = () => new ArcPaymentTrigger().trigger.call(functions);
	return { chain, emitted, warnings, state, start };
}

afterEach(() => {
	vi.unstubAllGlobals();
});

function stubSockets(): FakeSocket[] {
	const sockets: FakeSocket[] = [];
	vi.stubGlobal(
		'WebSocket',
		class extends FakeSocket {
			constructor(url: string) {
				super(url);
				sockets.push(this);
			}
		},
	);
	return sockets;
}

describe('activation', () => {
	it('saves the starting position, opens the socket and closes it on deactivation', async () => {
		const sockets = stubSockets();
		const { start, state } = context();
		const response = await start();
		expect(state).toMatchObject({ block: 100, network: 'testnet', address: WATCHED });
		expect(sockets[0].url).toBe(network.wsUrl);
		await response.closeFunction?.();
		expect(sockets[0].closed).toBe(true);
	});

	it('uses compatibility mode by itself when there is no global WebSocket', async () => {
		vi.stubGlobal('WebSocket', undefined);
		const { start, warnings } = context();
		const response = await start();
		expect(warnings).toEqual([expect.stringContaining('compatibility mode')]);
		await response.closeFunction?.();
	});

	it('logs what goes wrong with the connection', async () => {
		const sockets = stubSockets();
		const { start, warnings } = context();
		const response = await start();
		sockets[0].drop();
		expect(warnings).toEqual([expect.stringContaining('reconnects')]);
		await response.closeFunction?.();
	});

	it('does not warn when compatibility mode was chosen', async () => {
		const sockets = stubSockets();
		const { start, warnings } = context({ parameters: { options: { compatibilityMode: true } } });
		const response = await start();
		expect(sockets).toEqual([]);
		expect(warnings).toEqual([]);
		await response.closeFunction?.();
	});

	it('RPC endpoint is on another network', async () => {
		const chain = new FakeChain({ head: BigInt(100), chainId: BigInt(5042) });
		const { start, state } = context({ chain });
		await expect(start()).rejects.toMatchObject({
			name: 'NodeOperationError',
			message: expect.stringContaining('chain 5042, not Arc testnet (5042002)'),
		});
		expect(state).toEqual({});
	});

	it.each(['eth_chainId', 'eth_blockNumber'])('fails when %s cannot be read', async (method) => {
		const chain = new FakeChain({ head: BigInt(100) });
		const { start } = context({ chain });
		const original = chain.transport;
		Object.assign(chain, {
			transport: async (request: JsonRpcRequest) => {
				if (request.method === method) throw new Error('ECONNREFUSED');
				return original(request);
			},
		});
		await expect(start()).rejects.toMatchObject({ name: 'NodeApiError' });
	});

	it('refuses a bad setting', async () => {
		const { start } = context({ parameters: { watchedAddress: 'me' } });
		await expect(start()).rejects.toMatchObject({ name: 'NodeOperationError' });
	});

	it('A workflow holds a second Arc Payment Trigger', () => {
		const { description } = new ArcPaymentTrigger();
		expect(description.description).toContain('one Arc Payment Trigger per workflow');
		expect(description.properties[0]).toMatchObject({ type: 'notice' });
	});
});

describe('Listen for test event', () => {
	const listen = async (options: Parameters<typeof context>[0]) => {
		const test = context({ ...options, mode: 'manual' });
		const response = await test.start();
		return { ...test, response };
	};

	it('shows the newest payment in the latest chunk and moves no position', async () => {
		const chain = new FakeChain({
			head: BigInt(100),
			logs: [payment(40), payment(98), payment(99)],
		});
		const { response, emitted, state } = await listen({ chain });
		await response.manualTriggerFunction?.();
		expect(emitted).toMatchObject([{ blockNumber: 99, amount: '1', kind: 'transfer' }]);
		expect(state).toEqual({});
	});

	it('looks only in the latest chunk', async () => {
		const chain = new FakeChain({ head: BigInt(100), logs: [payment(10)] });
		const { response, emitted } = await listen({
			chain,
			parameters: { options: { chunkSize: 50 } },
		});
		const listening = response.manualTriggerFunction?.();
		chain.head = BigInt(101);
		chain.logs.push(payment(101));
		await listening;
		expect(emitted).toMatchObject([{ blockNumber: 101 }]);
	}, 10_000);

	it('keeps waiting while no new block arrives', async () => {
		const chain = new FakeChain({ head: BigInt(100) });
		const { response, emitted } = await listen({ chain });
		const listening = response.manualTriggerFunction?.();
		const polls = () => chain.requests.filter((r) => r.method === 'eth_blockNumber').length;
		while (polls() < 2) await sleep(100);
		await response.closeFunction?.();
		await listening;
		expect(emitted).toEqual([]);
	}, 10_000);

	it('ends without a payment when listening is stopped', async () => {
		const { response, emitted } = await listen({});
		const listening = response.manualTriggerFunction?.();
		await response.closeFunction?.();
		await listening;
		expect(emitted).toEqual([]);
	}, 10_000);

	it('reports an RPC error', async () => {
		const chain = new FakeChain({ head: BigInt(100) });
		const { response } = await listen({ chain });
		chain.maxRange = BigInt(0);
		await expect(response.manualTriggerFunction?.()).rejects.toMatchObject({
			name: 'NodeApiError',
		});
	});

	it.each([
		['order-1', 'order-1'],
		['\uFFFD not the bytes', '\uFFFD not the bytes'],
	])('adds the memo as text: %s', async (memo, memoText) => {
		const at = { emitter: network.memo, index: 1, block: 100, tx: txHash(1) };
		const chain = new FakeChain({
			head: BigInt(100),
			logs: [
				beforeMemoLog({ ...at, logIndex: 0 }),
				payment(100, { logIndex: 1, tx: txHash(1) }),
				memoLog({ ...at, logIndex: 2, memoId: txHash(2), memo }),
			],
		});
		const { response, emitted } = await listen({ chain });
		await response.manualTriggerFunction?.();
		expect(emitted).toMatchObject([{ memoText }]);
	});

	it('leaves memoText out for bytes that are not text', async () => {
		const at = { emitter: network.memo, index: 1, block: 100, tx: txHash(1) };
		const memo = memoLog({ ...at, logIndex: 2, memoId: txHash(2), memo: 'a' });
		const chain = new FakeChain({
			head: BigInt(100),
			logs: [
				beforeMemoLog({ ...at, logIndex: 0 }),
				payment(100, { logIndex: 1, tx: txHash(1) }),
				{ ...memo, data: `${memo.data.slice(0, -64)}ff${'0'.repeat(62)}` },
			],
		});
		const { response, emitted } = await listen({ chain });
		await response.manualTriggerFunction?.();
		expect(emitted[0].memo).toBe('0xff');
		expect(emitted[0]).not.toHaveProperty('memoText');
	});
});

describe('the RPC transport', () => {
	const request: JsonRpcRequest = { jsonrpc: '2.0', id: 1, method: 'eth_chainId', params: [] };

	it('asks for the full response and keeps error statuses', async () => {
		let sent: unknown;
		const transport = rpcTransport(async (options) => {
			sent = options;
			return { statusCode: 429, body: 'slow down' };
		}, 'https://rpc');
		await expect(transport(request)).resolves.toEqual({ status: 429, body: 'slow down' });
		expect(sent).toMatchObject({
			returnFullResponse: true,
			ignoreHttpStatusErrors: true,
			timeout: 15_000,
		});
	});

	it.each([{ code: 'ECONNABORTED' }, { code: 'ETIMEDOUT' }, { message: 'timeout exceeded' }])(
		'reports %j as a timeout',
		async (error) => {
			const transport = rpcTransport(async () => {
				throw error;
			}, 'https://rpc');
			await expect(transport(request)).rejects.toMatchObject({ name: 'RpcTimeoutError' });
		},
	);

	it('passes other errors on', async () => {
		const transport = rpcTransport(async () => {
			throw new Error('ENOTFOUND');
		}, 'https://rpc');
		await expect(transport(request)).rejects.toThrow('ENOTFOUND');
	});
});
