/**
 * A JSON-RPC client for Arc. It does no I/O of its own: the caller injects the request function
 * and the sleep function, so the nodes can pass in n8n's request helper.
 */
export interface JsonRpcRequest {
	readonly jsonrpc: '2.0';
	readonly id: number;
	readonly method: string;
	readonly params: readonly unknown[];
}

export interface TransportResponse {
	/** HTTP status. */
	readonly status: number;
	/** Parsed JSON body. */
	readonly body: unknown;
}

/** Sends one request. It must resolve on every HTTP status and throw RpcTimeoutError on a timeout. */
export type RpcTransport = (request: JsonRpcRequest) => Promise<TransportResponse>;

export type Sleep = (milliseconds: number) => Promise<void>;

export interface RawLog {
	readonly address: string;
	readonly topics: readonly string[];
	readonly data: string;
	readonly blockNumber: string;
	readonly transactionHash: string;
	readonly logIndex: string;
	readonly removed?: boolean;
}

export interface LogFilter {
	readonly fromBlock: bigint;
	readonly toBlock: bigint;
	readonly address?: string | readonly string[];
	readonly topics?: ReadonlyArray<string | readonly string[] | null>;
}

export class RpcError extends Error {
	constructor(
		message: string,
		readonly method: string,
	) {
		super(`${method}: ${message}`);
		this.name = 'RpcError';
	}
}

/** The node answered with a JSON-RPC error. */
export class RpcResponseError extends RpcError {
	constructor(
		method: string,
		readonly code: number,
		message: string,
	) {
		super(`error ${code}: ${message}`, method);
		this.name = 'RpcResponseError';
	}
}

/** Error -32012: the block range or the result is too large. Read a smaller range. */
export class RpcRangeTooLargeError extends RpcResponseError {
	constructor(method: string, message: string) {
		super(method, ERROR_RANGE_TOO_LARGE, message);
		this.name = 'RpcRangeTooLargeError';
	}
}

export class RpcHttpError extends RpcError {
	constructor(
		method: string,
		readonly status: number,
	) {
		super(`HTTP ${status}`, method);
		this.name = 'RpcHttpError';
	}
}

export class RpcTimeoutError extends Error {
	constructor(message = 'The RPC request timed out') {
		super(message);
		this.name = 'RpcTimeoutError';
	}
}

/** The answer was not valid JSON-RPC, or not the shape the method returns. */
export class RpcMalformedError extends RpcError {
	constructor(method: string, problem: string) {
		super(`unexpected response: ${problem}`, method);
		this.name = 'RpcMalformedError';
	}
}

export const ERROR_HEAD_NOT_AVAILABLE = -32014;
export const ERROR_RANGE_TOO_LARGE = -32012;

export interface RetryPolicy {
	/** Retries after error -32014, which Arc can return for the newest blocks. */
	readonly headRetries: number;
	readonly headDelayMs: number;
	/** Retries after HTTP 429 or a timeout. The delay doubles each time, up to the maximum. */
	readonly backoffRetries: number;
	readonly backoffDelayMs: number;
	readonly backoffMaxDelayMs: number;
}

export const DEFAULT_RETRY_POLICY: RetryPolicy = {
	headRetries: 5,
	headDelayMs: 500,
	backoffRetries: 5,
	backoffDelayMs: 1000,
	backoffMaxDelayMs: 30_000,
};

export interface RpcClient {
	chainId(): Promise<bigint>;
	blockNumber(): Promise<bigint>;
	getLogs(filter: LogFilter): Promise<RawLog[]>;
}

export type Attempt<T> = { ok: true; value: T } | { ok: false; error: unknown };

/**
 * Returns a failure as a value, so it can be rethrown with its own type outside a catch block.
 * n8n's lint refuses a throw inside one, and core cannot use n8n's error classes: the nodes wrap
 * these errors in NodeApiError.
 */
export async function attempt<T>(run: () => Promise<T>): Promise<Attempt<T>> {
	try {
		return { ok: true, value: await run() };
	} catch (error) {
		return { ok: false, error };
	}
}

const QUANTITY = /^0x[0-9a-fA-F]+$/;

function isObject(value: unknown): value is Record<string, unknown> {
	return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function parseQuantity(method: string, value: unknown): bigint {
	if (typeof value !== 'string' || !QUANTITY.test(value)) {
		throw new RpcMalformedError(method, `not a hex quantity: ${JSON.stringify(value)}`);
	}
	return BigInt(value);
}

function toQuantity(value: bigint): string {
	return `0x${value.toString(16)}`;
}

function parseLog(method: string, value: unknown): RawLog {
	if (!isObject(value)) throw new RpcMalformedError(method, 'a log is not an object');
	const { address, topics, data, blockNumber, transactionHash, logIndex, removed } = value;
	if (
		typeof address !== 'string' ||
		typeof data !== 'string' ||
		typeof transactionHash !== 'string' ||
		typeof blockNumber !== 'string' ||
		!QUANTITY.test(blockNumber) ||
		typeof logIndex !== 'string' ||
		!QUANTITY.test(logIndex) ||
		!Array.isArray(topics) ||
		!topics.every((topic): topic is string => typeof topic === 'string')
	) {
		throw new RpcMalformedError(method, 'a log is missing a field');
	}
	return {
		address,
		topics,
		data,
		blockNumber,
		transactionHash,
		logIndex,
		removed: removed === true,
	};
}

export function createRpcClient(options: {
	transport: RpcTransport;
	sleep: Sleep;
	retry?: Partial<RetryPolicy>;
}): RpcClient {
	const { transport, sleep } = options;
	const policy: RetryPolicy = { ...DEFAULT_RETRY_POLICY, ...options.retry };
	let nextId = 1;

	async function call(method: string, params: readonly unknown[]): Promise<unknown> {
		let headAttempts = 0;
		let backoffAttempts = 0;

		/** Waits before the next try, or returns false when the limit is reached. */
		async function backOff(): Promise<boolean> {
			if (backoffAttempts >= policy.backoffRetries) return false;
			const delay = policy.backoffDelayMs * 2 ** backoffAttempts;
			backoffAttempts += 1;
			await sleep(Math.min(delay, policy.backoffMaxDelayMs));
			return true;
		}

		for (;;) {
			const id = nextId++;
			const sent = await attempt(() => transport({ jsonrpc: '2.0', id, method, params }));
			if (!sent.ok) {
				if (sent.error instanceof RpcTimeoutError && (await backOff())) continue;
				throw sent.error;
			}

			const { status, body } = sent.value;
			if (status === 429) {
				if (await backOff()) continue;
				throw new RpcHttpError(method, status);
			}

			if (isObject(body) && isObject(body.error)) {
				const code = Number(body.error.code);
				const message = String(body.error.message);
				if (code === ERROR_HEAD_NOT_AVAILABLE && headAttempts < policy.headRetries) {
					headAttempts += 1;
					await sleep(policy.headDelayMs);
					continue;
				}
				if (code === ERROR_RANGE_TOO_LARGE) throw new RpcRangeTooLargeError(method, message);
				throw new RpcResponseError(method, code, message);
			}

			if (status < 200 || status >= 300) throw new RpcHttpError(method, status);
			if (!isObject(body) || !('result' in body)) {
				throw new RpcMalformedError(method, 'no result');
			}
			if (body.id !== id) throw new RpcMalformedError(method, 'the id does not match the request');
			return body.result;
		}
	}

	return {
		async chainId() {
			return parseQuantity('eth_chainId', await call('eth_chainId', []));
		},
		async blockNumber() {
			return parseQuantity('eth_blockNumber', await call('eth_blockNumber', []));
		},
		async getLogs({ fromBlock, toBlock, address, topics }) {
			const method = 'eth_getLogs';
			const result = await call(method, [
				{ fromBlock: toQuantity(fromBlock), toBlock: toQuantity(toBlock), address, topics },
			]);
			if (!Array.isArray(result)) throw new RpcMalformedError(method, 'the result is not a list');
			return result.map((log) => parseLog(method, log));
		},
	};
}

/** Orders logs by block number, then by log index. */
export function compareLogPosition(
	a: { blockNumber: string | number; logIndex: string | number },
	b: { blockNumber: string | number; logIndex: string | number },
): number {
	return Number(a.blockNumber) - Number(b.blockNumber) || Number(a.logIndex) - Number(b.logIndex);
}

export const DEFAULT_CHUNK_SIZE = 9999;
export const DEFAULT_PAUSE_MS = 200;

export interface RangeReadOptions {
	readonly sleep: Sleep;
	/** Blocks per request. */
	readonly chunkSize?: number;
	/** Pause between requests. */
	readonly pauseMs?: number;
}

export interface LogChunk {
	/** The last block this chunk covers. */
	readonly toBlock: bigint;
	/** In block and log-index order. */
	readonly logs: RawLog[];
}

/**
 * Reads the logs from filter.fromBlock to filter.toBlock, both included, one request at a time,
 * so a long range can be handled as it arrives. Yields nothing when fromBlock is past toBlock.
 * A refused range is halved, and the smaller size is kept for the rest of the read.
 */
export async function* readLogChunks(
	client: Pick<RpcClient, 'getLogs'>,
	filter: LogFilter,
	{ sleep, chunkSize = DEFAULT_CHUNK_SIZE, pauseMs = DEFAULT_PAUSE_MS }: RangeReadOptions,
): AsyncGenerator<LogChunk, void, void> {
	if (!Number.isInteger(chunkSize) || chunkSize < 1) {
		throw new RangeError(`The chunk size must be a whole number of at least 1, not ${chunkSize}.`);
	}
	if (filter.fromBlock < BigInt(0)) throw new RangeError('fromBlock cannot be negative.');

	let size = BigInt(chunkSize);
	let from = filter.fromBlock;
	let isFirstRequest = true;

	while (from <= filter.toBlock) {
		const last = from + size - BigInt(1);
		const to = last < filter.toBlock ? last : filter.toBlock;
		if (!isFirstRequest) await sleep(pauseMs);
		isFirstRequest = false;

		const read = await attempt(() => client.getLogs({ ...filter, fromBlock: from, toBlock: to }));
		if (read.ok) {
			yield { toBlock: to, logs: read.value.sort(compareLogPosition) };
			from = to + BigInt(1);
			continue;
		}
		const blocks = to - from + BigInt(1);
		if (!(read.error instanceof RpcRangeTooLargeError) || blocks === BigInt(1)) throw read.error;
		size = blocks / BigInt(2);
	}
}

/** Reads a whole range with readLogChunks. It throws rather than return a partial list. */
export async function readLogs(
	client: Pick<RpcClient, 'getLogs'>,
	filter: LogFilter,
	options: RangeReadOptions,
): Promise<RawLog[]> {
	const logs: RawLog[] = [];
	for await (const chunk of readLogChunks(client, filter, options)) logs.push(...chunk.logs);
	return logs.sort(compareLogPosition);
}
