import type { ICredentialTestFunctions } from 'n8n-workflow';
import { afterEach, describe, expect, it, vi } from 'vitest';

import { testArcAccount } from './testArcAccount';

const waits: number[] = [];
vi.mock('n8n-workflow', () => ({
	sleep: async (milliseconds: number) => {
		waits.push(milliseconds);
		// A socket that answers does so before any timeout.
		for (let i = 0; i < 20; i++) await Promise.resolve();
	},
}));

const RPC = 'https://rpc.testnet.arc.io';
const KEY = `0x${'ab'.repeat(32)}`;

interface Request {
	url: string;
	headers: Record<string, string>;
	body: { id: number; method: string };
	init: RequestInit;
}

type Respond = (request: Request) => Response;

/** Stands in for `fetch`: answers eth_chainId with the given chain, or does what `respond` says. */
function tester(chainId = 5042002, respond?: Respond) {
	const requests: Request[] = [];
	vi.stubGlobal('fetch', async (url: URL, init: RequestInit) => {
		const request: Request = {
			url: url.href,
			headers: init.headers as Record<string, string>,
			body: JSON.parse(init.body as string),
			init,
		};
		requests.push(request);
		if (respond) return respond(request);
		return new Response(
			JSON.stringify({ jsonrpc: '2.0', id: request.body.id, result: `0x${chainId.toString(16)}` }),
		);
	});
	const test = async (data: Record<string, string> = {}) =>
		await testArcAccount.call({} as ICredentialTestFunctions, {
			id: '1',
			name: 'Arc',
			type: 'arcAccountApi',
			data: { network: 'testnet', privateKey: KEY, ...data },
		});
	return { requests, test };
}

type Behaviour = 'open' | 'error' | 'close' | 'silent';

function stubSocket(behaviour: Behaviour) {
	const sockets: Array<{ url: string; closed: boolean }> = [];
	vi.stubGlobal(
		'WebSocket',
		class {
			onopen?: () => void;
			onerror?: () => void;
			onclose?: () => void;
			closed = false;
			constructor(readonly url: string) {
				sockets.push(this);
				void Promise.resolve().then(() => {
					if (behaviour !== 'silent') this[`on${behaviour}`]?.();
				});
			}
			close() {
				this.closed = true;
			}
		},
	);
	return sockets;
}

afterEach(() => {
	vi.unstubAllGlobals();
	waits.length = 0;
});

describe('Arc account connection test', () => {
	it('passes when the RPC URL is on the chosen network, and opens no socket', async () => {
		const sockets = stubSocket('open');
		const { test, requests } = tester();
		await expect(test()).resolves.toEqual({
			status: 'OK',
			message: 'Connected to Arc testnet (chain 5042002).',
		});
		expect(requests.map((r) => [r.url, r.body.method])).toEqual([[`${RPC}/`, 'eth_chainId']]);
		expect(requests[0].init.method).toBe('POST');
		expect(requests[0].headers).toEqual({ 'content-type': 'application/json' });
		expect(requests[0].init.signal).toBeInstanceOf(AbortSignal);
		expect(sockets).toEqual([]);
	});

	it('never sends the private key or an address', async () => {
		const { test, requests } = tester();
		await test({ receivingAddress: `0x${'11'.repeat(20)}` });
		expect(JSON.stringify(requests)).not.toContain('abab');
		expect(JSON.stringify(requests)).not.toContain('1111111111');
	});

	it.each([
		['testnet', 5042, /chain 5042, not Arc testnet \(5042002\)/],
		['mainnet', 5042002, /chain 5042002, not Arc mainnet \(5042\)/],
	])('fails a %s credential whose RPC is on chain %i', async (network, chainId, message) => {
		const result = await tester(chainId).test({ network });
		expect(result).toEqual({ status: 'Error', message: expect.stringMatching(message) });
	});

	it('uses the RPC URL that was set', async () => {
		const { test, requests } = tester();
		await test({ rpcUrl: 'https://node.example/key' });
		expect(requests[0].url).toBe('https://node.example/key');
	});

	it('sends a login that is in the RPC URL as basic authorization', async () => {
		const { test, requests } = tester();
		await expect(test({ rpcUrl: 'https://me:p%40ss@node.example/x' })).resolves.toMatchObject({
			status: 'OK',
		});
		expect(requests[0].url).toBe('https://node.example/x');
		expect(requests[0].headers.authorization).toBe(
			`Basic ${Buffer.from('me:p@ss').toString('base64')}`,
		);
	});

	it.each([
		[{ network: 'devnet' }, /Unknown network/],
		[{ rpcUrl: 'rpc.testnet.arc.io' }, /must start with https/],
		[{ wsUrl: 'https://x' }, /must start with wss/],
	])('fails %j without sending anything', async (data, message) => {
		const { test, requests } = tester();
		await expect(test(data)).resolves.toMatchObject({
			status: 'Error',
			message: expect.stringMatching(message),
		});
		expect(requests).toEqual([]);
	});

	it('fails with no credential data', async () => {
		const result = await testArcAccount.call({} as ICredentialTestFunctions, {
			id: '1',
			name: 'Arc',
			type: 'arcAccountApi',
		});
		expect(result.status).toBe('Error');
	});

	it.each<[string, Respond, RegExp]>([
		[
			'the host is unknown',
			() => {
				const cause = new Error('getaddrinfo ENOTFOUND node.example');
				throw Object.assign(new TypeError('fetch failed'), { cause });
			},
			/ENOTFOUND node\.example/,
		],
		[
			'the connection is refused',
			() => {
				const cause = Object.assign(new Error(''), { code: 'ECONNREFUSED' });
				throw Object.assign(new TypeError('fetch failed'), { cause });
			},
			/ECONNREFUSED/,
		],
		[
			'the request fails with no cause',
			() => {
				throw new TypeError('fetch failed');
			},
			/fetch failed/,
		],
		['the server answers 401', () => new Response('no', { status: 401 }), /HTTP 401/],
		['the answer is not JSON-RPC', () => new Response('<html>'), /unexpected/],
	])('fails when %s', async (_, respond, message) => {
		const result = await tester(0, respond).test();
		expect(result).toEqual({ status: 'Error', message: expect.stringMatching(message) });
	});

	it.each<[string, Respond, RegExp]>([
		['rate limited', () => new Response('', { status: 429 }), /HTTP 429/],
		[
			'timing out',
			() => {
				throw new DOMException('The operation was aborted due to timeout', 'TimeoutError');
			},
			/timed out/,
		],
	])('retries once and no more when %s', async (_, respond, message) => {
		const { test, requests } = tester(0, respond);
		await expect(test()).resolves.toMatchObject({
			status: 'Error',
			message: expect.stringMatching(message),
		});
		expect(requests).toHaveLength(2);
		expect(waits).toEqual([1000]);
	});
});

describe('Arc account connection test with a WebSocket URL set', () => {
	const wsUrl = 'wss://node.example';

	it('passes when the socket opens, and closes it', async () => {
		const sockets = stubSocket('open');
		await expect(tester().test({ wsUrl })).resolves.toMatchObject({ status: 'OK' });
		expect(sockets).toMatchObject([{ url: wsUrl, closed: true }]);
	});

	it.each([
		['error', /connection failed/],
		['close', /connection closed/],
		['silent', /no answer in 10 seconds/],
	] as const)('fails when the socket does %s, and closes it', async (behaviour, message) => {
		const sockets = stubSocket(behaviour);
		await expect(tester().test({ wsUrl })).resolves.toEqual({
			status: 'Error',
			message: expect.stringMatching(message),
		});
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
		await expect(tester().test({ wsUrl })).resolves.toMatchObject({
			status: 'Error',
			message: 'Could not open the WebSocket URL: Invalid URL.',
		});
	});

	it('says so when Node has no WebSocket client, without failing', async () => {
		vi.stubGlobal('WebSocket', undefined);
		await expect(tester().test({ wsUrl })).resolves.toEqual({
			status: 'OK',
			message: expect.stringContaining('was not checked'),
		});
	});

	it('does not open the socket when the chain is wrong', async () => {
		const sockets = stubSocket('open');
		await expect(tester(1).test({ wsUrl })).resolves.toMatchObject({ status: 'Error' });
		expect(sockets).toEqual([]);
	});
});
