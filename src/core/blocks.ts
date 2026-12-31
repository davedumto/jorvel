/** Turns "so many hours ago" into a block number. */
import type { RpcClient } from './rpc';

/** Blocks used to measure how fast blocks arrive. */
const BLOCK_SAMPLE = BigInt(10_000);
const ZERO = BigInt(0);
const ONE = BigInt(1);

/** The first block of a window that ends at `latest`. Block times are measured, not assumed. */
export async function windowStart(
	client: Pick<RpcClient, 'getBlock'>,
	latest: { readonly number: bigint; readonly timestamp: bigint },
	lookbackSeconds: number,
): Promise<bigint> {
	const sampleAt = latest.number > BLOCK_SAMPLE ? latest.number - BLOCK_SAMPLE : ZERO;
	const sample = await client.getBlock(sampleAt);
	const blocks = latest.number - sample.number;
	const seconds = latest.timestamp - sample.timestamp;
	const lookback = BigInt(Math.ceil(lookbackSeconds));
	const target = latest.timestamp - lookback;
	// 5% more than the measured rate asks for. A young chain has no rate to measure.
	const back =
		seconds > ZERO ? (lookback * blocks * BigInt(105)) / (seconds * BigInt(100)) : blocks;
	let from = latest.number > back ? latest.number - back : ZERO;
	const step = back / BigInt(4) + ONE;
	while (from > ZERO && (await client.getBlock(from)).timestamp > target) {
		from = from > step ? from - step : ZERO;
	}
	return from;
}
