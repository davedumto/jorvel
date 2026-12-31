import { sleep } from 'n8n-workflow';
import type { IDataObject, INodeExecutionData, ITriggerFunctions } from 'n8n-workflow';
import { afterEach, describe, expect, it, vi } from 'vitest';

import type { JsonRpcRequest } from '../../src/core/rpc';
import { beforeMemoLog, memoLog, txHash } from '../../src/core/testing/fabricate';
import { FakeChain } from '../../src/core/testing/fake-chain';
import { rpcTransport } from '../../src/core/connection';
import { ArcPaymentTrigger } from './ArcPaymentTrigger.node';
import { FakeSocket, network, payment, WATCHED } from './testing/harness';

function context(
	options: {
		chain?: FakeChain;
		parameters?: IDataObject;
		mode?: string;
		activation?: string;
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
		getActivationMode: () => options.activation ?? 'activate',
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
	vi.useRealTimers();
});

type Opening = 'open' | 'error' | 'close' | 'silent';

/**
 * Activation tries the URL with one socket before the monitor opens its own. `first` says what
 * that trial socket does; the monitor's sockets do only what a test tells them to.
 */
function stubSockets(first: Opening = 'open'): FakeSocket[] {
	const sockets: FakeSocket[] = [];
	vi.stubGlobal(
		'WebSocket',
		class extends FakeSocket {
			constructor(url: string) {
				super(url);
				sockets.push(this);
				if (sockets.length > 1 || first === 'silent') return;
				void Promise.resolve().then(() => this[`on${first}`]?.());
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
		expect(sockets.map((socket) => socket.url)).toEqual([network.wsUrl, network.wsUrl]);
		expect(sockets[0].closed).toBe(true);
		expect(sockets[1].closed).toBe(false);
		await response.closeFunction?.();
		expect(sockets[1].closed).toBe(true);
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
		sockets[1].drop();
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
		const chain = new FakeChain({ head: BigInt(100), chainId: BigInt(1) });
		const { start, state } = context({ chain });
		await expect(start()).rejects.toMatchObject({
			name: 'NodeOperationError',
			message: expect.stringContaining(`chain 1, not Arc testnet (${network.chainId})`),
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

describe('WebSocket cannot open at activation', () => {
	const PROBLEMS = [
		['error', 'the connection failed'],
		['close', 'the connection closed'],
	] as const;

	it.each(['activate', 'create', 'update'])(
		'fails when the user activates the workflow (%s)',
		async (activation) => {
			const sockets = stubSockets('error');
			const { start, state } = context({ activation });
			await expect(start()).rejects.toMatchObject({
				name: 'NodeOperationError',
				message: expect.stringMatching(/connection failed.*Compatibility Mode/),
			});
			expect(state).toEqual({});
			expect(sockets).toHaveLength(1);
			expect(sockets[0].closed).toBe(true);
		},
	);

	it.each(PROBLEMS)('says why: %s', async (opening, problem) => {
		stubSockets(opening);
		await expect(context().start()).rejects.toThrow(problem);
	});

	it('gives up after 10 seconds of silence', async () => {
		vi.useFakeTimers();
		const sockets = stubSockets('silent');
		const failed = expect(context().start()).rejects.toThrow('no answer in 10 seconds');
		await vi.advanceTimersByTimeAsync(10_000);
		await failed;
		expect(sockets[0].closed).toBe(true);
	});

	it('fails when the URL cannot be used at all', async () => {
		vi.stubGlobal(
			'WebSocket',
			class {
				constructor() {
					throw new Error('Invalid URL');
				}
			},
		);
		await expect(context().start()).rejects.toThrow('Invalid URL');
	});

	it.each(['init', 'leadershipChange'])(
		'warns and delivers over HTTP after a restart (%s)',
		async (activation) => {
			vi.useFakeTimers();
			const sockets = stubSockets('error');
			const chain = new FakeChain({ head: BigInt(100) });
			const { start, warnings, emitted } = context({ chain, activation });
			const response = await start();
			expect(warnings).toEqual([expect.stringContaining('uses compatibility mode')]);

			chain.head = BigInt(102);
			chain.logs.push(payment(101));
			await vi.advanceTimersByTimeAsync(2000);
			expect(emitted).toMatchObject([{ blockNumber: 101 }]);
			// Only the trial: compatibility mode opens no socket of its own.
			expect(sockets).toHaveLength(1);
			await response.closeFunction?.();
		},
	);

	it('is not tried when compatibility mode was chosen', async () => {
		const sockets = stubSockets('error');
		const { start } = context({ parameters: { options: { compatibilityMode: true } } });
		const response = await start();
		expect(sockets).toEqual([]);
		await response.closeFunction?.();
	});
});

describe('Replay From Block against the chain', () => {
	const activate = (replayFromBlock: string, state: IDataObject = {}) =>
		context({
			parameters: { options: { replayFromBlock, compatibilityMode: true } },
			state,
		});

	it('refuses a block above the latest one, and saves no position', async () => {
		const { start, state } = activate('101');

		await expect(start()).rejects.toMatchObject({
			name: 'NodeOperationError',
			message:
				'Replay From Block is 101, but the latest block is 100. Enter a block that exists, or clear the field.',
		});
		expect(state).toEqual({});
	});

	it('leaves a saved position alone when it refuses', async () => {
		const saved = { network: 'testnet', address: WATCHED, block: 90, logIndex: 0 };
		const state: IDataObject = { ...saved };

		await expect(activate('5000', state).start()).rejects.toThrow('the latest block is 100');
		expect(state).toEqual(saved);
	});

	it('takes the latest block itself', async () => {
		const { start, state } = activate('100');
		const response = await start();

		expect(state).toMatchObject({ block: 100, replayApplied: '100' });
		await response.closeFunction?.();
	});
});

describe('Listen for test event', () => {
	const listen = async (options: Parameters<typeof context>[0]) => {
		const test = context({ ...options, mode: 'manual' });
		const response = await test.start();
		return { ...test, response };
	};

	it('stays one block behind the head', async () => {
		const chain = new FakeChain({ head: BigInt(100), logs: [payment(100)] });
		const { response, emitted } = await listen({ chain });
		const listening = response.manualTriggerFunction?.();
		const polls = () => chain.requests.filter((r) => r.method === 'eth_blockNumber').length;
		while (polls() < 2) await sleep(100);
		expect(emitted).toEqual([]);
		expect(chain.ranges().every(([, to]) => to <= BigInt(99))).toBe(true);

		chain.head = BigInt(101);
		await listening;
		expect(emitted).toMatchObject([{ blockNumber: 100 }]);
	}, 10_000);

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
		chain.head = BigInt(102);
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
			head: BigInt(101),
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
			head: BigInt(101),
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
