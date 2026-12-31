/** Byte and hex helpers for the signer and the ABI encoder. */

const HEX = /^0x([0-9a-fA-F]{2})*$/;

export function hexToBytes(hex: string): Uint8Array {
	if (!HEX.test(hex)) throw new Error('Not a hex string of whole bytes.');
	const bytes = new Uint8Array(hex.length / 2 - 1);
	for (let index = 0; index < bytes.length; index += 1) {
		bytes[index] = parseInt(hex.slice(2 + index * 2, 4 + index * 2), 16);
	}
	return bytes;
}

export function bytesToHex(bytes: Uint8Array): string {
	let hex = '0x';
	for (const byte of bytes) hex += byte.toString(16).padStart(2, '0');
	return hex;
}

export function concatBytes(...parts: readonly Uint8Array[]): Uint8Array {
	const whole = new Uint8Array(parts.reduce((length, part) => length + part.length, 0));
	let offset = 0;
	for (const part of parts) {
		whole.set(part, offset);
		offset += part.length;
	}
	return whole;
}

export function utf8ToBytes(text: string): Uint8Array {
	// encodeURIComponent gives UTF-8. TextEncoder and Buffer are not in every n8n lint allow list.
	const encoded = encodeURIComponent(text);
	const bytes: number[] = [];
	for (let index = 0; index < encoded.length; index += 1) {
		if (encoded[index] === '%') {
			bytes.push(parseInt(encoded.slice(index + 1, index + 3), 16));
			index += 2;
		} else {
			bytes.push(encoded.charCodeAt(index));
		}
	}
	return Uint8Array.from(bytes);
}

/** A non-negative integer as big-endian bytes with no leading zeros. Zero is no bytes at all. */
export function uintToBytes(value: bigint): Uint8Array {
	if (value < BigInt(0)) throw new Error('A negative number cannot be encoded.');
	if (value === BigInt(0)) return new Uint8Array(0);
	const hex = value.toString(16);
	return hexToBytes(`0x${hex.length % 2 === 0 ? hex : `0${hex}`}`);
}

/** Pads on the left to 32 bytes: how the ABI and EIP-712 write numbers and addresses. */
export function toWord(bytes: Uint8Array): Uint8Array {
	if (bytes.length > 32) throw new Error('The value does not fit in 32 bytes.');
	const word = new Uint8Array(32);
	word.set(bytes, 32 - bytes.length);
	return word;
}

export function uintWord(value: bigint): Uint8Array {
	return toWord(uintToBytes(value));
}
