import { Workflow } from 'n8n-workflow';
import type { INodeTypes } from 'n8n-workflow';
import { describe, expect, it } from 'vitest';

import { ArcAccountApi } from '../../credentials/ArcAccountApi.credentials';
import { NETWORKS } from '../../src/core/network';

const { request, rules = [] } = new ArcAccountApi().test;
const { mainnet, testnet } = NETWORKS;

/** Resolves the request's URL with n8n's own expression engine. */
async function url(credential: Record<string, string>): Promise<unknown> {
	const workflow = new Workflow({
		nodes: [],
		connections: {},
		active: false,
		nodeTypes: {} as INodeTypes,
	});
	return workflow.expression.getSimpleParameterValue(
		{ id: '1', name: 'n', type: 't', typeVersion: 1, position: [0, 0], parameters: {} },
		request.baseURL as string,
		'internal',
		{ $credentials: credential },
	);
}

describe('Arc account connection test', () => {
	it('posts eth_chainId', () => {
		expect(request).toMatchObject({
			method: 'POST',
			url: '',
			body: { jsonrpc: '2.0', id: 1, method: 'eth_chainId', params: [] },
			json: true,
		});
	});

	it('sends nothing from the credential but its URL', () => {
		expect(JSON.stringify(request)).not.toMatch(/privateKey|receivingAddress/);
	});

	it.each([
		['testnet, no URL', { network: 'testnet', rpcUrl: '' }, testnet.rpcUrl],
		['mainnet, no URL', { network: 'mainnet', rpcUrl: '' }, mainnet.rpcUrl],
		['a URL of blanks', { network: 'testnet', rpcUrl: '  ' }, testnet.rpcUrl],
		['no URL field', { network: 'testnet' }, testnet.rpcUrl],
		[
			'a URL that was set',
			{ network: 'mainnet', rpcUrl: ' https://node.example/key ' },
			'https://node.example/key',
		],
	])('asks the right endpoint: %s', async (_, credential, expected) => {
		await expect(url(credential)).resolves.toBe(expected);
	});

	/** How n8n applies these rules: the test fails when the value at `key` equals `value`. */
	const fails = (body: unknown) =>
		rules.some((rule) => {
			const { key, value } = rule.properties as { key: string; value: unknown };
			return (body as Record<string, unknown>)[key] === value;
		});

	it('has only body rules, so n8n itself fails every answer that is not 2xx', () => {
		expect(rules.map((rule) => rule.type)).toEqual(['responseSuccessBody']);
	});

	it.each([
		['a JSON-RPC error', { jsonrpc: '2.0', id: 1, error: { code: -32601, message: 'no' } }, true],
		['a page that is not JSON-RPC', '<html></html>', true],
		['an empty object', {}, true],
		['the chain ID', { jsonrpc: '2.0', id: 1, result: '0x4cef52' }, false],
		// The rules cannot compare a value, so activation is what refuses a wrong chain.
		['another chain ID', { jsonrpc: '2.0', id: 1, result: '0x1' }, false],
	])('judges %s', (_, body, expected) => {
		expect(fails(body)).toBe(expected);
	});
});
