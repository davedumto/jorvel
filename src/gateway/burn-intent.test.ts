import { TypedDataEncoder, Wallet } from 'ethers';
import { hashDomain, hashTypedData, keccak256, pad, toHex } from 'viem';
import { privateKeyToAccount } from 'viem/accounts';
import { describe, expect, it } from 'vitest';
import { bytesToHex } from '../core/bytes';
import { NETWORKS } from '../core/network';
import { accountFromKey } from '../core/signer';
import { seededRandom } from '../core/testing/random';
import {
	addressToBytes32,
	burnIntentDigest,
	domainSeparator,
	DOMAIN,
	signBurnIntent,
	transferSpecHash,
} from './burn-intent';
import type { BurnIntent, TransferSpec } from './burn-intent';
import { specHash } from './testing/fake-gateway';

const hex = (bytes: Uint8Array) => bytesToHex(bytes) as `0x${string}`;

// The types as Circle's forwarding service how-to declares them.
const TYPES = {
	TransferSpec: [
		{ name: 'version', type: 'uint32' },
		{ name: 'sourceDomain', type: 'uint32' },
		{ name: 'destinationDomain', type: 'uint32' },
		{ name: 'sourceContract', type: 'bytes32' },
		{ name: 'destinationContract', type: 'bytes32' },
		{ name: 'sourceToken', type: 'bytes32' },
		{ name: 'destinationToken', type: 'bytes32' },
		{ name: 'sourceDepositor', type: 'bytes32' },
		{ name: 'destinationRecipient', type: 'bytes32' },
		{ name: 'sourceSigner', type: 'bytes32' },
		{ name: 'destinationCaller', type: 'bytes32' },
		{ name: 'value', type: 'uint256' },
		{ name: 'salt', type: 'bytes32' },
		{ name: 'hookData', type: 'bytes' },
	],
	BurnIntent: [
		{ name: 'maxBlockHeight', type: 'uint256' },
		{ name: 'maxFee', type: 'uint256' },
		{ name: 'spec', type: 'TransferSpec' },
	],
};

const viemTypedData = (intent: BurnIntent) =>
	({
		domain: DOMAIN,
		types: TYPES,
		primaryType: 'BurnIntent',
		message: intent,
	}) as never;

function randomIntent(random: ReturnType<typeof seededRandom>): BurnIntent {
	const word = () => hex(random.bytes(32));
	return {
		maxBlockHeight: random.uint(32),
		maxFee: random.uint(32),
		spec: {
			version: random.below(2 ** 31),
			sourceDomain: random.below(100),
			destinationDomain: random.below(100),
			sourceContract: word(),
			destinationContract: word(),
			sourceToken: word(),
			destinationToken: word(),
			sourceDepositor: word(),
			destinationRecipient: word(),
			sourceSigner: word(),
			destinationCaller: word(),
			value: random.uint(32),
			salt: word(),
			hookData: hex(random.bytes(random.pick([0, 0, 1, 32, 100]))),
		},
	};
}

/** Testnet's contracts, written out: the chain answered for these, whatever is being tested. */
const RECORDED_ON = {
	gatewayWallet: '0x0077777d7EBA4688BDeF3E311b846F25870A19B9',
	gatewayMinter: '0x0022222ABE238Cc2C7Bb1f21003F0a260052475B',
	usdc: '0x3600000000000000000000000000000000000000',
};

describe('what the owner signs to withdraw', () => {
	it('uses the domain that the Gateway Wallet contract reports', () => {
		// domainSeparator() read from 0x0077777d7EBA4688BDeF3E311b846F25870A19B9 on Arc testnet.
		const onChain = '0x23a37920eca61226c76d13c4462857a362147e4b18da665dba894fa297ae4f34';
		expect(bytesToHex(domainSeparator())).toBe(onChain);
		expect(
			hashDomain({
				domain: DOMAIN,
				types: {
					EIP712Domain: [
						{ name: 'name', type: 'string' },
						{ name: 'version', type: 'string' },
					],
				},
			}),
		).toBe(onChain);
	});

	it('matches the type hashes in the contract source', () => {
		const typeHash = (text: string) => keccak256(toHex(text));
		const transferSpec = `TransferSpec(${TYPES.TransferSpec.map((f) => `${f.type} ${f.name}`).join(',')})`;
		// TRANSFER_SPEC_TYPEHASH and BURN_INTENT_TYPEHASH in lib/TransferSpec.sol and lib/BurnIntents.sol.
		expect(typeHash(transferSpec)).toBe(
			'0x44409c7ba8872720f5fc290d2788c2d70a3905b7ca1cdb2ffa152791a69e089b',
		);
		expect(
			typeHash(
				`BurnIntent(uint256 maxBlockHeight,uint256 maxFee,TransferSpec spec)${transferSpec}`,
			),
		).toBe('0x8b99d17a83a2dd1add9fc2a450e22732c7e8564aa110ab99c20485a7a10ba37c');
	});

	it('matches viem and ethers, digest and signature, on random intents', async () => {
		const random = seededRandom('burn intents');
		for (let count = 0; count < 500; count += 1) {
			const intent = randomIntent(random);
			const key = hex(random.bytes(32));

			const digest = bytesToHex(burnIntentDigest(intent));
			expect(digest).toBe(hashTypedData(viemTypedData(intent)));
			expect(digest).toBe(TypedDataEncoder.hash(DOMAIN, TYPES, intent));

			const signature = signBurnIntent(intent, accountFromKey(key));
			expect(signature).toBe(await privateKeyToAccount(key).signTypedData(viemTypedData(intent)));
			expect(signature).toBe(await new Wallet(key).signTypedData(DOMAIN, TYPES, intent));
		}
	}, 60_000);

	it('changes with the network, through the addresses it names', () => {
		const spec = randomIntent(seededRandom('networks')).spec;
		const on = (gatewayWallet: string) =>
			bytesToHex(
				burnIntentDigest({
					maxBlockHeight: BigInt(1),
					maxFee: BigInt(1),
					spec: { ...spec, sourceContract: addressToBytes32(gatewayWallet) },
				}),
			);
		expect(on(NETWORKS.mainnet.gatewayWallet)).not.toBe(on(RECORDED_ON.gatewayWallet));
	});

	it('pads an address to 32 bytes', () => {
		const address = NETWORKS.testnet.gatewayWallet;
		expect(addressToBytes32(address)).toBe(pad(address.toLowerCase() as `0x${string}`));
		expect(() => addressToBytes32('0x12')).toThrow('Not an address');
	});

	it('refuses a field that is not 32 bytes', () => {
		const intent = randomIntent(seededRandom('short'));
		expect(() => burnIntentDigest({ ...intent, spec: { ...intent.spec, salt: '0x12' } })).toThrow(
			'32 bytes',
		);
	});
});

describe('the transfer spec hash', () => {
	const owner = addressToBytes32('0x3Ea511d054CeEBC85794977E9Ad63B63BE877C20');
	const spec = (value: bigint): TransferSpec => ({
		version: 1,
		sourceDomain: 26,
		destinationDomain: 26,
		sourceContract: addressToBytes32(RECORDED_ON.gatewayWallet),
		destinationContract: addressToBytes32(RECORDED_ON.gatewayMinter),
		sourceToken: addressToBytes32(RECORDED_ON.usdc),
		destinationToken: addressToBytes32(RECORDED_ON.usdc),
		sourceDepositor: owner,
		destinationRecipient: owner,
		sourceSigner: owner,
		destinationCaller: `0x${'0'.repeat(64)}`,
		value,
		salt: keccak256(toHex('salt-probe-1')),
		hookData: '0x',
	});

	// Two withdrawals made on Arc testnet on 2026-12-31: each hash is in the Minter's event.
	it.each([
		[BigInt(10_000), '0xf241c1158067a2768d7a5fc024691adf9deb4cc4f8cf149cbf441760c5551f1c'],
		[BigInt(20_000), '0xa538eb956329b5ac9c76515882e2ddf295bbea861f0c9b8c7e953e8b688d8cb2'],
	])('is the hash testnet minted for %s base units', (value, hash) => {
		expect(transferSpecHash(spec(value))).toBe(hash);
	});

	it('matches viem’s packed encoding on random specs', () => {
		const random = seededRandom('spec-hash');
		for (let round = 0; round < 200; round += 1) {
			const { spec: any } = randomIntent(random);
			const written = Object.fromEntries(
				Object.entries(any).map(([name, value]) => [name, String(value)]),
			);
			// The fake encodes hook data of no length only.
			const plain = { ...any, hookData: '0x' };
			expect(transferSpecHash(plain)).toBe(specHash({ ...written, hookData: '0x' }));
		}
	});

	it('covers the hook data and its length', () => {
		expect(transferSpecHash({ ...spec(BigInt(1)), hookData: '0x00' })).not.toBe(
			transferSpecHash(spec(BigInt(1))),
		);
	});
});
