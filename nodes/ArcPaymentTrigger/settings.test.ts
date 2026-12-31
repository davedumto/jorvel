import { describe, expect, it } from 'vitest';

import { NETWORKS } from '../../src/core/network';
import { arcConnection } from '../../src/core/connection';
import { settingsFor, WATCHED } from './testing/harness';

const { mainnet, testnet } = NETWORKS;

describe('trigger settings', () => {
	it('normalizes what was typed', () => {
		expect(
			settingsFor({
				watchedAddress: ` 0x${'AB'.repeat(20)} `,
				replayFromBlock: '007',
				minimumAmount: '',
				memoFilter: ' x ',
			}),
		).toMatchObject({
			watchedAddress: `0x${'ab'.repeat(20)}`,
			replayFromBlock: '7',
			memoFilter: 'x',
			minimum: { units: BigInt(0), decimals: 18 },
		});
	});

	it('uses the default chunk size when none is given', () => {
		expect(settingsFor({ chunkSize: undefined }).chunkSize).toBe(9999);
	});

	it.each([
		[{ watchedAddress: '' }, /40 hexadecimal/],
		[{ watchedAddress: `${WATCHED}00` }, /40 hexadecimal/],
		[{ watchedAddress: `0x${'0'.repeat(40)}` }, /zero address/],
		[{ token: 'DAI' }, /USDC, EURC or both/],
		[{ replayFromBlock: '-1' }, /block number/],
		[{ replayFromBlock: -1 }, /block number/],
		[{ replayFromBlock: '1.5' }, /block number/],
		[{ replayFromBlock: 1.5 }, /block number/],
		[{ replayFromBlock: '1e3' }, /block number/],
		[{ replayFromBlock: 'latest' }, /block number/],
		[{ replayFromBlock: '1 000' }, /block number/],
		[{ replayFromBlock: ['5'] }, /block number/],
		[{ replayFromBlock: true }, /block number/],
		[{ replayFromBlock: Number.NaN }, /block number/],
		[{ replayFromBlock: '0x10' }, /block number/],
		[{ chunkSize: 0 }, /Chunk Size/],
		[{ chunkSize: 1.5 }, /Chunk Size/],
		[{ minimumAmount: '1,5' }, /Not a decimal number/],
		[{ minimumAmount: '-1' }, /negative/],
	])('refuses %j', (parameters, message) => {
		expect(() => settingsFor(parameters)).toThrow(message);
	});
});

describe('endpoints from the credential', () => {
	it.each([
		[{ network: 'mainnet' }, mainnet.rpcUrl, mainnet.wsUrl],
		[{ network: 'testnet', rpcUrl: ' ' }, testnet.rpcUrl, testnet.wsUrl],
		[
			{ network: 'testnet', rpcUrl: 'https://node.example/key' },
			'https://node.example/key',
			'wss://node.example/key',
		],
		[
			{ network: 'testnet', rpcUrl: 'http://localhost:8545' },
			'http://localhost:8545',
			'ws://localhost:8545',
		],
		[{ network: 'testnet', wsUrl: 'wss://other.example' }, testnet.rpcUrl, 'wss://other.example'],
	])('reads %j', (credential, rpcUrl, wsUrl) => {
		expect(arcConnection(credential)).toMatchObject({ rpcUrl, wsUrl });
	});

	it.each([
		[{ network: 'devnet' }, /Unknown network/],
		[{ network: 'testnet', rpcUrl: 'ftp://x' }, /RPC URL/],
		[{ network: 'testnet', wsUrl: 'https://x' }, /WebSocket URL/],
	])('refuses %j', (credential, message) => {
		expect(() => arcConnection(credential)).toThrow(message);
	});
});
