/** The hashing of typed data: https://eips.ethereum.org/EIPS/eip-712 */
import { concatBytes, hexToBytes, toWord, utf8ToBytes } from './bytes';
import { keccak_256 } from './noble';

/** A string field, as it appears in a struct. */
export const hashText = (text: string): Uint8Array => keccak_256(utf8ToBytes(text));

/** The hash of a struct: its type, then each field as one 32-byte word. */
export function structHash(type: string, ...words: Uint8Array[]): Uint8Array {
	return keccak_256(concatBytes(hashText(type), ...words));
}

/** An address field, as it appears in a struct. */
export function addressWord(address: string): Uint8Array {
	const bytes = hexToBytes(address.toLowerCase());
	if (bytes.length !== 20) throw new Error('Not an address.');
	return toWord(bytes);
}

/** The 32 bytes a key signs for a message in a domain. */
export function typedDataDigest(domainSeparator: Uint8Array, message: Uint8Array): Uint8Array {
	return keccak_256(concatBytes(Uint8Array.of(0x19, 0x01), domainSeparator, message));
}
