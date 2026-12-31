/** Builds logs for cases that cannot be recorded, such as look-alike contracts. */
import { EVENTS } from '../network';
import type { RawLog } from '../rpc';

const hex = (value: bigint | number) => `0x${BigInt(value).toString(16)}`;
const word = (value: bigint | number) => BigInt(value).toString(16).padStart(64, '0');

export const addressTopic = (address: string) =>
	`0x${address.slice(2).toLowerCase().padStart(64, '0')}`;

export const txHash = (value: number) => `0x${word(value)}`;

interface Position {
	block?: number;
	logIndex?: number;
	tx?: string;
}

function at(address: string, topics: string[], data: string, position: Position): RawLog {
	return {
		address,
		topics,
		data,
		blockNumber: hex(position.block ?? 1),
		logIndex: hex(position.logIndex ?? 0),
		transactionHash: position.tx ?? txHash(1),
	};
}

export function transferLog(
	options: Position & { emitter: string; from: string; to: string; units: bigint },
): RawLog {
	return at(
		options.emitter,
		[EVENTS.transfer.topic, addressTopic(options.from), addressTopic(options.to)],
		`0x${word(options.units)}`,
		options,
	);
}

export function beforeMemoLog(options: Position & { emitter: string; index: number }): RawLog {
	return at(options.emitter, [EVENTS.beforeMemo.topic, `0x${word(options.index)}`], '0x', options);
}

export function memoLog(
	options: Position & { emitter: string; index: number; memoId: string; memo: string },
): RawLog {
	const bytes = Buffer.from(options.memo, 'utf8').toString('hex');
	const padded = bytes.padEnd(Math.ceil(bytes.length / 64) * 64, '0');
	const data = `0x${word(7)}${word(96)}${word(options.index)}${word(bytes.length / 2)}${padded}`;
	return at(
		options.emitter,
		[EVENTS.memo.topic, `0x${word(1)}`, `0x${word(2)}`, options.memoId],
		data,
		options,
	);
}
