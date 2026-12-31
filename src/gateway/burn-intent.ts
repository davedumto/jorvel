/**
 * What the owner signs to withdraw from Gateway: a BurnIntent, as EIP-712 typed data.
 *
 * - Fields and the signing domain: https://developers.circle.com/gateway/howtos/forwarding-service
 *   and https://developers.circle.com/gateway/references/technical-guide
 * - The same in the contracts that verify it (lib/EIP712Domain.sol, lib/BurnIntents.sol,
 *   lib/TransferSpec.sol): https://github.com/circlefin/evm-gateway-contracts
 *
 * The domain has a name and a version only: no chain ID and no contract address. The network is
 * fixed by the contract and token addresses inside the signed fields.
 */
import { bytesToHex, concatBytes, hexToBytes, uintWord, utf8ToBytes } from '../core/bytes';
import { keccak_256 } from '../core/noble';
import type { Account } from '../core/signer';

export interface TransferSpec {
	readonly version: number;
	readonly sourceDomain: number;
	readonly destinationDomain: number;
	/** Addresses are 32-byte values: the 20-byte address padded on the left. */
	readonly sourceContract: string;
	readonly destinationContract: string;
	readonly sourceToken: string;
	readonly destinationToken: string;
	readonly sourceDepositor: string;
	readonly destinationRecipient: string;
	readonly sourceSigner: string;
	readonly destinationCaller: string;
	/** Base units. */
	readonly value: bigint;
	readonly salt: string;
	readonly hookData: string;
}

export interface BurnIntent {
	readonly maxBlockHeight: bigint;
	readonly maxFee: bigint;
	readonly spec: TransferSpec;
}

export const DOMAIN = { name: 'GatewayWallet', version: '1' } as const;

const DOMAIN_TYPE = 'EIP712Domain(string name,string version)';
const TRANSFER_SPEC_TYPE =
	'TransferSpec(uint32 version,uint32 sourceDomain,uint32 destinationDomain,bytes32 sourceContract,bytes32 destinationContract,bytes32 sourceToken,bytes32 destinationToken,bytes32 sourceDepositor,bytes32 destinationRecipient,bytes32 sourceSigner,bytes32 destinationCaller,uint256 value,bytes32 salt,bytes hookData)';
// EIP-712 writes the types a struct refers to after its own.
const BURN_INTENT_TYPE = `BurnIntent(uint256 maxBlockHeight,uint256 maxFee,TransferSpec spec)${TRANSFER_SPEC_TYPE}`;

const hashText = (text: string) => keccak_256(utf8ToBytes(text));
const struct = (type: string, ...words: Uint8Array[]) =>
	keccak_256(concatBytes(hashText(type), ...words));

function bytes32(value: string): Uint8Array {
	const bytes = hexToBytes(value);
	if (bytes.length !== 32) throw new Error('Expected 32 bytes.');
	return bytes;
}

/** An address as the 32-byte value that a TransferSpec carries. */
export function addressToBytes32(address: string): string {
	const bytes = hexToBytes(address.toLowerCase());
	if (bytes.length !== 20) throw new Error(`Not an address: "${address}".`);
	return `0x${'0'.repeat(24)}${address.slice(2).toLowerCase()}`;
}

export function domainSeparator(): Uint8Array {
	return struct(DOMAIN_TYPE, hashText(DOMAIN.name), hashText(DOMAIN.version));
}

function transferSpecStructHash(spec: TransferSpec): Uint8Array {
	const uint = (value: number) => uintWord(BigInt(value));
	return struct(
		TRANSFER_SPEC_TYPE,
		uint(spec.version),
		uint(spec.sourceDomain),
		uint(spec.destinationDomain),
		bytes32(spec.sourceContract),
		bytes32(spec.destinationContract),
		bytes32(spec.sourceToken),
		bytes32(spec.destinationToken),
		bytes32(spec.sourceDepositor),
		bytes32(spec.destinationRecipient),
		bytes32(spec.sourceSigner),
		bytes32(spec.destinationCaller),
		uintWord(spec.value),
		bytes32(spec.salt),
		keccak_256(hexToBytes(spec.hookData)),
	);
}

/** A spec starts with these bytes: bytes4(keccak256("circle.gateway.TransferSpec")). */
const TRANSFER_SPEC_MAGIC = '0xca85def7';

/**
 * How Gateway and its contracts identify a transfer: the keccak-256 of the packed encoding in
 * lib/TransferSpec.sol, which is not the EIP-712 struct hash. Each hash can be minted once. It
 * covers every field, so the same salt with another amount is another transfer.
 */
export function transferSpecHash(spec: TransferSpec): string {
	const uint32 = (value: number) => uintWord(BigInt(value)).slice(28);
	const hookData = hexToBytes(spec.hookData);
	return bytesToHex(
		keccak_256(
			concatBytes(
				hexToBytes(TRANSFER_SPEC_MAGIC),
				uint32(spec.version),
				uint32(spec.sourceDomain),
				uint32(spec.destinationDomain),
				bytes32(spec.sourceContract),
				bytes32(spec.destinationContract),
				bytes32(spec.sourceToken),
				bytes32(spec.destinationToken),
				bytes32(spec.sourceDepositor),
				bytes32(spec.destinationRecipient),
				bytes32(spec.sourceSigner),
				bytes32(spec.destinationCaller),
				uintWord(spec.value),
				bytes32(spec.salt),
				uint32(hookData.length),
				hookData,
			),
		),
	);
}

/** The 32 bytes the owner's key signs. */
export function burnIntentDigest(intent: BurnIntent): Uint8Array {
	const intentHash = struct(
		BURN_INTENT_TYPE,
		uintWord(intent.maxBlockHeight),
		uintWord(intent.maxFee),
		transferSpecStructHash(intent.spec),
	);
	return keccak_256(concatBytes(Uint8Array.of(0x19, 0x01), domainSeparator(), intentHash));
}

/** The signature as Gateway takes it: 65 bytes as hex, r, s, then 27 or 28. */
export function signBurnIntent(intent: BurnIntent, account: Pick<Account, 'signDigest'>): string {
	const { r, s, yParity } = account.signDigest(burnIntentDigest(intent));
	return bytesToHex(concatBytes(uintWord(r), uintWord(s), Uint8Array.of(27 + yParity)));
}
