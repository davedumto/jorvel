import { getAddress, keccak256, toHex, zeroAddress } from 'viem';
import { describe, expect, it } from 'vitest';
import doc from '../../docs/technical-doc.md?raw';
import { EVENTS, NETWORKS, SYSTEM_EMITTER, ZERO_ADDRESS } from './network';

describe('event topics', () => {
	it.each(Object.entries(EVENTS))('%s topic is the keccak-256 of its signature', (_, event) => {
		expect(event.topic).toBe(keccak256(toHex(event.signature)));
	});
});

describe('addresses', () => {
	const addresses = Object.values(NETWORKS).flatMap((network) => [
		network.usdc,
		network.eurc,
		network.memo,
		network.gatewayWallet,
	]);

	it.each([...addresses, SYSTEM_EMITTER])('%s has a valid checksum', (address) => {
		expect(address).toBe(getAddress(address));
	});

	it('uses the zero address', () => {
		expect(ZERO_ADDRESS).toBe(zeroAddress);
	});
});

describe('networks', () => {
	it('matches the table in the design', () => {
		const table = doc.slice(
			doc.indexOf('## Arc network settings'),
			doc.indexOf('USDC has two faces'),
		);
		const fields = [
			['Chain ID', 'chainId'],
			['Network ID in payment requests', 'networkId'],
			['| RPC URL', 'rpcUrl'],
			['WebSocket URL', 'wsUrl'],
			['| Explorer', 'explorerUrl'],
			['USDC, ERC-20', 'usdc'],
			['EURC (6', 'eurc'],
			['Memo contract', 'memo'],
			['Gateway Wallet contract', 'gatewayWallet'],
			['Gateway API', 'gatewayApiUrl'],
			['CCTP domain ID', 'cctpDomain'],
		] as const;

		for (const [label, field] of fields) {
			const row = table.split('\n').find((line) => line.includes(label)) ?? '';
			const [, , mainnet, testnet] = row.split('|').map((cell) => cell.trim().replace(/`/g, ''));
			expect([String(NETWORKS.mainnet[field]), String(NETWORKS.testnet[field])], label).toEqual([
				mainnet,
				testnet,
			]);
		}
	});
});
