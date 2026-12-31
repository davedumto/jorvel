/** Ethereum-style addresses, with the EIP-55 checksum: https://eips.ethereum.org/EIPS/eip-55 */
import { bytesToHex, utf8ToBytes } from './bytes';
import { ZERO_ADDRESS } from './network';
import { keccak_256 } from './noble';

const ADDRESS = /^0x[0-9a-fA-F]{40}$/;

export class AddressError extends Error {
	constructor(message: string) {
		super(message);
		this.name = 'AddressError';
	}
}

/*
 * No message here repeats the value. What is typed where an address belongs can be a private key,
 * and n8n shows and logs error messages.
 */

/** Writes an address with its checksum capitals. */
export function toChecksumAddress(address: string): string {
	if (!ADDRESS.test(address)) throw new AddressError('Not an address.');
	const lower = address.slice(2).toLowerCase();
	const digest = bytesToHex(keccak_256(utf8ToBytes(lower))).slice(2);
	let checksummed = '0x';
	for (let index = 0; index < lower.length; index += 1) {
		checksummed += parseInt(digest[index], 16) >= 8 ? lower[index].toUpperCase() : lower[index];
	}
	return checksummed;
}

/**
 * Reads an address someone typed. All lowercase and all uppercase are taken as they are. Mixed case
 * is a checksum, and a wrong one means a mistyped address, so it is refused.
 */
export function parseAddress(value: unknown, label = 'address'): string {
	const text = typeof value === 'string' ? value.trim() : '';
	if (text === '') throw new AddressError(`The ${label} is empty.`);
	if (!ADDRESS.test(text)) {
		throw new AddressError(
			`The ${label} is not an Arc address: it must be 0x followed by 40 hexadecimal characters.`,
		);
	}
	const digits = text.slice(2);
	const mixedCase = digits !== digits.toLowerCase() && digits !== digits.toUpperCase();
	const checksummed = toChecksumAddress(text);
	if (mixedCase && `0x${digits}` !== checksummed) {
		throw new AddressError(
			`The ${label} has wrong capital letters, so one of its characters is likely mistyped.`,
		);
	}
	return checksummed;
}

export function sameAddress(a: string, b: string): boolean {
	return a.toLowerCase() === b.toLowerCase();
}

export function isZeroAddress(address: string): boolean {
	return sameAddress(address, ZERO_ADDRESS);
}
