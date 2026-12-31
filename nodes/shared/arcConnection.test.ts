import { describe, expect, it } from 'vitest';

import { RpcTimeoutError } from '../../src/core/rpc';
import { rpcTransport } from './arcConnection';

const request = { jsonrpc: '2.0', id: 1, method: 'eth_chainId', params: [] } as const;

describe('rpcTransport', () => {
	it.each([undefined, null, new Error('getaddrinfo ENOTFOUND')])(
		'passes on a failure that is not a timeout: %s',
		async (thrown) => {
			const transport = rpcTransport(async () => Promise.reject(thrown), 'https://x');
			await expect(transport(request)).rejects.toBe(thrown);
		},
	);

	it.each([
		{ code: 'ECONNABORTED' },
		{ code: 'ETIMEDOUT' },
		new Error('Connect Timeout Error'),
		new Error('request timed out'),
	])('reports %j as a timeout', async (thrown) => {
		const transport = rpcTransport(async () => Promise.reject(thrown), 'https://x');
		await expect(transport(request)).rejects.toBeInstanceOf(RpcTimeoutError);
	});
});
