/** Reads the payments the owner asked for from a block range: the one path every run comes from. */
import { decodePayments, filterByMinimum, ignoreMintedUsdc } from '../../src/core/logs';
import type { PaymentRecord } from '../../src/core/logs';
import { EVENTS, SYSTEM_EMITTER } from '../../src/core/network';
import { attempt, readLogChunks, readLogs } from '../../src/core/rpc';
import type { LogFilter, RawLog, RpcClient, Sleep } from '../../src/core/rpc';
import type { TriggerSettings } from './settings';

export const PAUSE_BETWEEN_REQUESTS_MS = 200;
/**
 * Up to this many blocks, the memo logs are requested at the same time as the transfers, which
 * saves a round trip while a payer is waiting. Longer ranges are catch-up.
 */
export const PARALLEL_MEMO_BLOCKS = 200;
/**
 * A scan stops this far behind the head it read, and never reads past it. A provider answers from
 * several nodes, and the one that is asked for the logs may be a little behind the one that named
 * the head. See docs/decisions.md for what Arc does then.
 */
export const HEAD_MARGIN = BigInt(1);

/** The last block that may be read, given the head read just now. */
export function lastReadable(head: bigint): bigint {
	return head > HEAD_MARGIN ? head - HEAD_MARGIN : BigInt(0);
}

/** What both the range read and the live subscription ask for. */
export function transferFilter(settings: TriggerSettings): {
	address: string[];
	topics: Array<string | null>;
} {
	return {
		address: settings.tokens.map((token) =>
			token === 'USDC' ? SYSTEM_EMITTER : settings.network.eurc,
		),
		topics: [
			EVENTS.transfer.topic,
			null,
			`0x${settings.watchedAddress.slice(2).padStart(64, '0')}`,
		],
	};
}

/** A 32-byte hex filter matches the memo ID; any other text must equal the memo exactly. */
function matchesMemo(payment: PaymentRecord, filter: string): boolean {
	if (filter === '') return true;
	if (/^0x[0-9a-fA-F]{64}$/.test(filter)) return payment.memoId === filter.toLowerCase();
	return payment.memo === `0x${Buffer.from(filter, 'utf8').toString('hex')}`;
}

export interface PaymentChunk {
	readonly toBlock: bigint;
	readonly payments: PaymentRecord[];
}

export async function* readPaymentChunks(
	client: RpcClient,
	settings: TriggerSettings,
	sleep: Sleep,
	fromBlock: bigint,
	toBlock: bigint,
): AsyncGenerator<PaymentChunk, void, void> {
	const options = { sleep, chunkSize: settings.chunkSize, pauseMs: PAUSE_BETWEEN_REQUESTS_MS };
	const filter: LogFilter = { ...transferFilter(settings), fromBlock, toBlock };

	const readMemos = (from: bigint, to: bigint) =>
		attempt(() =>
			readLogs(client, { address: settings.network.memo, fromBlock: from, toBlock: to }, options),
		);
	const isShort = fromBlock <= toBlock && toBlock - fromBlock < BigInt(PARALLEL_MEMO_BLOCKS);
	const early = isShort ? readMemos(fromBlock, toBlock) : undefined;

	for await (const chunk of readLogChunks(client, filter, options)) {
		let memoLogs: RawLog[] = [];
		// A long range reads memos only for the blocks that hold a transfer to the watched address.
		if (chunk.logs.length > 0) {
			const read = await (early ??
				readMemos(
					BigInt(chunk.logs[0].blockNumber),
					BigInt(chunk.logs[chunk.logs.length - 1].blockNumber),
				));
			if (!read.ok) throw read.error;
			memoLogs = read.value;
		}

		let payments = decodePayments(
			chunk.logs,
			{ network: settings.network, watchedAddress: settings.watchedAddress },
			memoLogs,
		);
		payments = filterByMinimum(payments, settings.minimum);
		if (settings.ignoreMintedUsdc) payments = ignoreMintedUsdc(payments);
		yield {
			toBlock: chunk.toBlock,
			payments: payments.filter((payment) => matchesMemo(payment, settings.memoFilter)),
		};
	}
}
