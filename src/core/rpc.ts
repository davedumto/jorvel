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

export interface TransactionReceipt {
	readonly transactionHash: string;
	readonly from: string;
	/** False when the transaction reverted: it is in a block, but changed nothing but the fee. */
	readonly succeeded: boolean;
	readonly blockNumber: bigint;
	readonly gasUsed: bigint;
	/** Price per unit of gas, in 18-decimal USDC. */
	readonly gasPrice: bigint;
	readonly logs: RawLog[];
}

export interface TransactionSummary {
	readonly hash: string;
	readonly from: string;
	/** Null while it waits for a block. */
	readonly blockNumber: bigint | null;
}

export interface BlockHeader {
	readonly number: bigint;
	/** Seconds. */
	readonly timestamp: bigint;
}

export interface CallRequest {
	readonly from: string;
	readonly to: string;
	readonly data: string;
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
	/** The node's own words, without the method and code. */
	readonly reason: string;

	constructor(
		method: string,
		readonly code: number,
		message: string,
		/**
		 * The request may have been acted on although this is an error: an earlier try of it got no
		 * answer, or a server error came back with it, as from a proxy that gave up.
		 */
		readonly mayHaveActed: boolean = false,
	) {
		super(`error ${code}: ${message}`, method);
		this.reason = message;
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
	/** Native USDC, 18 decimals. */
	getBalance(address: string): Promise<bigint>;
	/**
	 * The number of the address's transactions that are in a block: its next nonce. As of the
	 * latest block when none is given.
	 */
	getTransactionCount(address: string, block?: bigint): Promise<bigint>;
	gasPrice(): Promise<bigint>;
	maxPriorityFeePerGas(): Promise<bigint>;
	estimateGas(request: CallRequest): Promise<bigint>;
	/** Reads a contract without a transaction. */
	call(to: string, data: string): Promise<string>;
	/** Returns the transaction hash. Sending the same bytes again is harmless. */
	sendRawTransaction(raw: string): Promise<string>;
	/** Null until the transaction is in a block. */
	getTransactionReceipt(hash: string): Promise<TransactionReceipt | null>;
	/** Null when the node does not know the hash. */
	getTransaction(hash: string): Promise<TransactionSummary | null>;
	/** The latest block when no number is given. */
	getBlock(number?: bigint): Promise<BlockHeader>;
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

const HASH = /^0x[0-9a-fA-F]{64}$/;
const HEX_DATA = /^0x([0-9a-fA-F]{2})*$/;

function parseText(method: string, value: unknown, shape: RegExp, what: string): string {
	if (typeof value !== 'string' || !shape.test(value)) {
		throw new RpcMalformedError(method, `not ${what}: ${JSON.stringify(value)}`);
	}
	return value;
}

function parseObject(method: string, value: unknown): Record<string, unknown> {
	if (!isObject(value)) throw new RpcMalformedError(method, 'the result is not an object');
	return value;
}

function parseReceipt(method: string, value: unknown): TransactionReceipt {
	const receipt = parseObject(method, value);
	if (!Array.isArray(receipt.logs)) throw new RpcMalformedError(method, 'a receipt has no logs');
	return {
		transactionHash: parseText(method, receipt.transactionHash, HASH, 'a transaction hash'),
		from: parseText(method, receipt.from, /^0x[0-9a-fA-F]{40}$/, 'an address'),
		succeeded: parseQuantity(method, receipt.status) === BigInt(1),
		blockNumber: parseQuantity(method, receipt.blockNumber),
		gasUsed: parseQuantity(method, receipt.gasUsed),
		gasPrice: parseQuantity(method, receipt.effectiveGasPrice),
		logs: receipt.logs.map((log) => parseLog(method, log)),
	};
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
		let unanswered = false;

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
				if (sent.error instanceof RpcTimeoutError && (await backOff())) {
					unanswered = true;
					continue;
				}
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
				throw new RpcResponseError(method, code, message, unanswered || status >= 500);
			}

			if (status < 200 || status >= 300) throw new RpcHttpError(method, status);
			if (!isObject(body) || !('result' in body)) {
				throw new RpcMalformedError(method, 'no result');
			}
			if (body.id !== id) throw new RpcMalformedError(method, 'the id does not match the request');
			return body.result;
		}
	}

	const quantity = async (method: string, params: readonly unknown[] = []) =>
		parseQuantity(method, await call(method, params));

	return {
		chainId: () => quantity('eth_chainId'),
		blockNumber: () => quantity('eth_blockNumber'),
		getBalance: (address) => quantity('eth_getBalance', [address, 'latest']),
		getTransactionCount: (address, block) =>
			quantity('eth_getTransactionCount', [
				address,
				block === undefined ? 'latest' : toQuantity(block),
			]),
		gasPrice: () => quantity('eth_gasPrice'),
		maxPriorityFeePerGas: () => quantity('eth_maxPriorityFeePerGas'),
		estimateGas: (request) => quantity('eth_estimateGas', [request]),
		async call(to, data) {
			const method = 'eth_call';
			return parseText(method, await call(method, [{ to, data }, 'latest']), HEX_DATA, 'hex data');
		},
		async sendRawTransaction(raw) {
			const method = 'eth_sendRawTransaction';
			return parseText(method, await call(method, [raw]), HASH, 'a transaction hash');
		},
		async getTransactionReceipt(hash) {
			const method = 'eth_getTransactionReceipt';
			const result = await call(method, [hash]);
			return result === null ? null : parseReceipt(method, result);
		},
		async getTransaction(hash) {
			const method = 'eth_getTransactionByHash';
			const result = await call(method, [hash]);
			if (result === null) return null;
			const transaction = parseObject(method, result);
			return {
				hash: parseText(method, transaction.hash, HASH, 'a transaction hash'),
				from: parseText(method, transaction.from, /^0x[0-9a-fA-F]{40}$/, 'an address'),
				blockNumber:
					transaction.blockNumber === null ? null : parseQuantity(method, transaction.blockNumber),
			};
		},
		async getBlock(number) {
			const method = 'eth_getBlockByNumber';
			const tag = number === undefined ? 'latest' : toQuantity(number);
			const block = parseObject(method, await call(method, [tag, false]));
			return {
				number: parseQuantity(method, block.number),
				timestamp: parseQuantity(method, block.timestamp),
			};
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
