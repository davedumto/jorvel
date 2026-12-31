/** Reads the payments the owner asked for from a block range: the one path every run comes from. */
import { decodePayments, filterByMinimum, ignoreMintedUsdc } from '../../src/core/logs';
import type { PaymentRecord } from '../../src/core/logs';
import { EVENTS, SYSTEM_EMITTER } from '../../src/core/network';
import { readLogChunks, readLogs } from '../../src/core/rpc';
import type { LogFilter, RpcClient, Sleep } from '../../src/core/rpc';
import type { TriggerSettings } from './settings';

export const PAUSE_BETWEEN_REQUESTS_MS = 200;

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

	for await (const chunk of readLogChunks(client, filter, options)) {
		let memoLogs: Awaited<ReturnType<typeof readLogs>> = [];
		// Memos are read only for the blocks that hold a transfer to the watched address.
		if (chunk.logs.length > 0) {
			await sleep(PAUSE_BETWEEN_REQUESTS_MS);
			memoLogs = await readLogs(
				client,
				{
					address: settings.network.memo,
					fromBlock: BigInt(chunk.logs[0].blockNumber),
					toBlock: BigInt(chunk.logs[chunk.logs.length - 1].blockNumber),
				},
				options,
			);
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
