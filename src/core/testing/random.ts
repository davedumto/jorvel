/** Repeatable random bytes for tests: the same seed gives the same cases on every run. */
import { utf8ToBytes } from '../bytes';
import { keccak_256 } from '../noble';

export function seededRandom(seed: string) {
	let counter = 0;

	function bytes(length: number): Uint8Array {
		const out = new Uint8Array(length);
		for (let offset = 0; offset < length; offset += 32) {
			counter += 1;
			const block = keccak_256(utf8ToBytes(`${seed}:${counter}`));
			out.set(block.subarray(0, Math.min(32, length - offset)), offset);
		}
		return out;
	}

	/** A whole number from 0 up to, but not including, the limit. */
	const below = (limit: number) => bytes(4).reduce((total, byte) => total * 256 + byte, 0) % limit;

	/** A number of up to maxBytes bytes, with a random length, so small and huge values both come up. */
	const uint = (maxBytes: number) =>
		bytes(below(maxBytes + 1)).reduce(
			(total, byte) => (total << BigInt(8)) | BigInt(byte),
			BigInt(0),
		);

	const pick = <T>(choices: readonly T[]) => choices[below(choices.length)];

	return { bytes, below, uint, pick };
}
