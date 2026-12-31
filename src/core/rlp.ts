/** RLP, Ethereum's encoding for transactions: https://ethereum.org/developers/docs/data-structures-and-encoding/rlp */
import { concatBytes, uintToBytes } from './bytes';

export type RlpItem = Uint8Array | readonly RlpItem[];

const STRING_OFFSET = 0x80;
const LIST_OFFSET = 0xc0;
const SHORT_LIMIT = 55;

function header(offset: number, length: number): Uint8Array {
	if (length <= SHORT_LIMIT) return Uint8Array.of(offset + length);
	const lengthBytes = uintToBytes(BigInt(length));
	return concatBytes(Uint8Array.of(offset + SHORT_LIMIT + lengthBytes.length), lengthBytes);
}

export function encodeRlp(item: RlpItem): Uint8Array {
	if (item instanceof Uint8Array) {
		// A single byte below 0x80 is its own encoding.
		if (item.length === 1 && item[0] < STRING_OFFSET) return item;
		return concatBytes(header(STRING_OFFSET, item.length), item);
	}
	const body = concatBytes(...item.map(encodeRlp));
	return concatBytes(header(LIST_OFFSET, body.length), body);
}
