/**
 * The secp256k1 and Keccak-256 functions from @noble/curves and @noble/hashes, with the types of
 * the part that is used. The code is vendor/noble.js, generated from the pinned libraries.
 */
import * as bundle from './vendor/noble.js';

export interface Secp256k1Signature {
	readonly r: bigint;
	readonly s: bigint;
	/** 0 or 1: which of the two points with this r signed. */
	readonly recovery: number;
}

export interface Noble {
	readonly secp256k1: {
		/** Signs a 32-byte hash, deterministically (RFC 6979), with a low s. */
		sign(hash: Uint8Array, privateKey: Uint8Array): Secp256k1Signature;
		getPublicKey(privateKey: Uint8Array, isCompressed?: boolean): Uint8Array;
		readonly utils: { isValidPrivateKey(privateKey: Uint8Array): boolean };
	};
	readonly keccak_256: (data: Uint8Array) => Uint8Array;
}

export const { secp256k1, keccak_256 } = bundle as unknown as Noble;
