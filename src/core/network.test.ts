import { getAddress, keccak256, toHex, zeroAddress } from 'viem';
import { describe, expect, it } from 'vitest';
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
		network.gatewayMinter,
	]);

	it.each([...addresses, SYSTEM_EMITTER])('%s has a valid checksum', (address) => {
		expect(address).toBe(getAddress(address));
	});

	it('uses the zero address', () => {
		expect(ZERO_ADDRESS).toBe(zeroAddress);
	});
});

describe('networks', () => {
	// Written out a second time on purpose, so that an accidental edit fails.
	const shared = {
		usdc: '0x3600000000000000000000000000000000000000',
		memo: '0x5294E9927c3306DcBaDb03fe70b92e01cCede505',
		cctpDomain: 26,
	};

	it.each([
		[
			'mainnet',
			{
				...shared,
				chainId: 5042,
				networkId: 'eip155:5042',
				rpcUrl: 'https://rpc.mainnet.arc.io',
				wsUrl: 'wss://rpc.mainnet.arc.io',
				explorerUrl: 'https://explorer.arc.io',
				eurc: '0xbEf5f6d51CB62b58e6A8f77868681825C6fe21c1',
				gatewayWallet: '0x77777777Dcc4d5A8B6E418Fd04D8997ef11000eE',
				gatewayMinter: '0x2222222d7164433c4C09B0b0D809a9b52C04C205',
				gatewayApiUrl: 'https://gateway-api.circle.com',
			},
		],
		[
			'testnet',
			{
				...shared,
				chainId: 5042002,
				networkId: 'eip155:5042002',
				rpcUrl: 'https://rpc.testnet.arc.io',
				wsUrl: 'wss://rpc.testnet.arc.io',
				explorerUrl: 'https://explorer.testnet.arc.io',
				eurc: '0x89B50855Aa3bE2F677cD6303Cec089B5F319D72a',
				gatewayWallet: '0x0077777d7EBA4688BDeF3E311b846F25870A19B9',
				gatewayMinter: '0x0022222ABE238Cc2C7Bb1f21003F0a260052475B',
				gatewayApiUrl: 'https://gateway-api-testnet.circle.com',
			},
		],
	] as const)('has the published %s values', (name, expected) => {
		expect(NETWORKS[name]).toEqual(expected);
	});
});
