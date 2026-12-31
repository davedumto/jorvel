/**
 * Signs for Arc with a private key: the key's address, a 32-byte digest, and EIP-1559
 * transactions (https://eips.ethereum.org/EIPS/eip-1559). No error here includes the key, or any
 * part of it.
 */
import { toChecksumAddress } from './address';
import { bytesToHex, concatBytes, hexToBytes, uintToBytes } from './bytes';
import { NETWORKS } from './network';
import { keccak_256, secp256k1 } from './noble';
import { encodeRlp } from './rlp';

export class SignerError extends Error {
	constructor(message: string) {
		super(message);
		this.name = 'SignerError';
	}
}

const PRIVATE_KEY = /^(?:0x)?[0-9a-fA-F]{64}$/;
const BAD_KEY = 'The private key must be 64 hex characters, with or without 0x.';

export interface Signature {
	readonly r: bigint;
	readonly s: bigint;
	/** 0 or 1. */
	readonly yParity: number;
}

/** Holds a key without showing it: the bytes stay inside these two functions. */
export interface Account {
	/** With its checksum capitals. */
	readonly address: string;
	signDigest(digest: Uint8Array): Signature;
}

export function addressFromPublicKey(uncompressed: Uint8Array): string {
	// The first byte is the 0x04 prefix. The address is the last 20 bytes of the hash of the rest.
	return toChecksumAddress(bytesToHex(keccak_256(uncompressed.slice(1)).slice(-20)));
}

/**
 * The address whose key made this signature over a 32-byte digest, or undefined when it is no
 * signature at all. The 65 bytes are r, s, then 27 or 28, or 0 or 1.
 */
export function recoverAddress(digest: Uint8Array, signature: string): string | undefined {
	try {
		const bytes = hexToBytes(signature);
		if (bytes.length !== 65) return undefined;
		const v = bytes[64];
		const key = secp256k1.Signature.fromCompact(bytes.slice(0, 64))
			.addRecoveryBit(v >= 27 ? v - 27 : v)
			.recoverPublicKey(digest);
		return addressFromPublicKey(key.toRawBytes(false));
	} catch {
		return undefined;
	}
}

export function accountFromKey(privateKey: unknown): Account {
	const text = typeof privateKey === 'string' ? privateKey.trim() : '';
	if (text === '') throw new SignerError('The credential has no private key.');
	if (!PRIVATE_KEY.test(text)) throw new SignerError(BAD_KEY);
	const key = hexToBytes(text.startsWith('0x') ? text : `0x${text}`);
	// Zero and numbers past the curve's order are not keys.
	if (!secp256k1.utils.isValidPrivateKey(key)) {
		throw new SignerError('The private key is not a usable secp256k1 key.');
	}

	return {
		address: addressFromPublicKey(secp256k1.getPublicKey(key, false)),
		signDigest(digest) {
			if (digest.length !== 32) throw new SignerError('Only a 32-byte digest can be signed.');
			const { r, s, recovery } = secp256k1.sign(digest, key);
			// 2 and 3 need an r past the curve's order: about one signature in 2^127.
			if (recovery !== 0 && recovery !== 1) {
				throw new SignerError('This signature cannot be written in a transaction. Try again.');
			}
			return { r, s, yParity: recovery };
		},
	};
}

export interface TransactionRequest {
	readonly chainId: number;
	readonly nonce: bigint;
	readonly maxPriorityFeePerGas: bigint;
	readonly maxFeePerGas: bigint;
	readonly gas: bigint;
	readonly to: string;
	/** Native value, in 18-decimal units. */
	readonly value: bigint;
	/** Call data as hex. */
	readonly data: string;
}

export interface SignedTransaction {
	/** The bytes to broadcast. */
	readonly raw: string;
	readonly hash: string;
}

const ARC_CHAIN_IDS: readonly number[] = Object.values(NETWORKS).map((network) => network.chainId);
const EIP1559_TYPE = Uint8Array.of(2);

export function signTransaction(
	transaction: TransactionRequest,
	account: Account,
): SignedTransaction {
	const { chainId, nonce, maxPriorityFeePerGas, maxFeePerGas, gas, to, value, data } = transaction;
	if (!ARC_CHAIN_IDS.includes(chainId)) {
		throw new SignerError(`Chain ${chainId} is not an Arc network.`);
	}
	if (!/^0x[0-9a-fA-F]{40}$/.test(to)) throw new SignerError('The transaction has no recipient.');
	if (maxPriorityFeePerGas > maxFeePerGas) {
		throw new SignerError('The priority fee cannot be above the maximum fee.');
	}

	const fields = [
		uintToBytes(BigInt(chainId)),
		uintToBytes(nonce),
		uintToBytes(maxPriorityFeePerGas),
		uintToBytes(maxFeePerGas),
		uintToBytes(gas),
		hexToBytes(to),
		uintToBytes(value),
		hexToBytes(data),
		[], // no access list
	];
	const digest = keccak_256(concatBytes(EIP1559_TYPE, encodeRlp(fields)));
	const { r, s, yParity } = account.signDigest(digest);
	const raw = concatBytes(
		EIP1559_TYPE,
		encodeRlp([...fields, uintToBytes(BigInt(yParity)), uintToBytes(r), uintToBytes(s)]),
	);
	return { raw: bytesToHex(raw), hash: bytesToHex(keccak_256(raw)) };
}
