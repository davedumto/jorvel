/** "Listen for test event". It reads only; the saved position is never touched. */
import type { PaymentRecord } from '../../src/core/logs';
import type { RpcClient, Sleep } from '../../src/core/rpc';
import { lastReadable, readPaymentChunks } from './payments';
import type { TriggerSettings } from './settings';

export const TEST_POLL_MS = 2000;

async function newestIn(
	client: RpcClient,
	settings: TriggerSettings,
	sleep: Sleep,
	fromBlock: bigint,
	toBlock: bigint,
): Promise<PaymentRecord | undefined> {
	let newest: PaymentRecord | undefined;
	for await (const chunk of readPaymentChunks(client, settings, sleep, fromBlock, toBlock)) {
		newest = chunk.payments[chunk.payments.length - 1] ?? newest;
	}
	return newest;
}

/**
 * Returns the newest payment in the latest chunk of blocks, or else waits for one.
 * Returns nothing if the listening is stopped first.
 */
export async function findTestPayment(
	client: RpcClient,
	settings: TriggerSettings,
	sleep: Sleep,
	isStopped: () => boolean,
): Promise<PaymentRecord | undefined> {
	let latest = lastReadable(await client.blockNumber());
	const earliest = latest - BigInt(settings.chunkSize) + BigInt(1);
	let from = earliest > BigInt(0) ? earliest : BigInt(0);

	while (!isStopped()) {
		const payment = await newestIn(client, settings, sleep, from, latest);
		if (payment !== undefined) return payment;
		if (latest >= from) from = latest + BigInt(1);
		await sleep(TEST_POLL_MS);
		latest = lastReadable(await client.blockNumber());
	}
	return undefined;
}
