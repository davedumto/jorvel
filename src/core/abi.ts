/**
 * The few contract calls the package makes, encoded by the ABI rules:
 * https://docs.soliditylang.org/en/latest/abi-spec.html
 */
import { bytesToHex, concatBytes, hexToBytes, toWord, uintWord, utf8ToBytes } from './bytes';
import { keccak_256 } from './noble';

function selector(signature: string): Uint8Array {
	return keccak_256(utf8ToBytes(signature)).slice(0, 4);
}

function addressWord(address: string): Uint8Array {
	const bytes = hexToBytes(address);
	if (bytes.length !== 20) throw new Error(`Not an address: "${address}".`);
	return toWord(bytes);
}

function bytes32Word(value: string): Uint8Array {
	const bytes = hexToBytes(value);
	if (bytes.length !== 32) throw new Error('Expected 32 bytes.');
	return bytes;
}

/** A dynamic value: its length, then the bytes padded on the right to a whole number of words. */
function dynamicBytes(bytes: Uint8Array): Uint8Array {
	const padded = new Uint8Array(Math.ceil(bytes.length / 32) * 32);
	padded.set(bytes);
	return concatBytes(uintWord(BigInt(bytes.length)), padded);
}

const call = (signature: string, ...words: Uint8Array[]) =>
	bytesToHex(concatBytes(selector(signature), ...words));

export function encodeTransfer(recipient: string, units: bigint): string {
	return call('transfer(address,uint256)', addressWord(recipient), uintWord(units));
}

export function encodeBalanceOf(owner: string): string {
	return call('balanceOf(address)', addressWord(owner));
}

/** Circle's token contracts: true when the address may neither send nor receive the token. */
export function encodeIsBlacklisted(address: string): string {
	return call('isBlacklisted(address)', addressWord(address));
}

/** Circle's Gateway Minter: true once the withdrawal with this spec hash has been minted. */
export function encodeIsTransferSpecHashUsed(transferSpecHash: string): string {
	return call('isTransferSpecHashUsed(bytes32)', bytes32Word(transferSpecHash));
}

/**
 * Arc's Memo contract: makes the call as the sender and records the memo ID and data.
 * https://docs.arc.io/arc/concepts/transaction-memos
 */
export function encodeMemoCall(options: {
	readonly target: string;
	/** The call to make, as hex. */
	readonly data: string;
	readonly memoId: string;
	readonly memo: Uint8Array;
}): string {
	const data = dynamicBytes(hexToBytes(options.data));
	const memo = dynamicBytes(options.memo);
	// Four head words: target, offset of data, memo ID, offset of memo.
	const headLength = 4 * 32;
	return call(
		'memo(address,bytes,bytes32,bytes)',
		addressWord(options.target),
		uintWord(BigInt(headLength)),
		bytes32Word(options.memoId),
		uintWord(BigInt(headLength + data.length)),
		data,
		memo,
	);
}
