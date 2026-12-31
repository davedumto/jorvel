/** A scripted chain for tests: set logs and block numbers, and failures on demand. */
import type { JsonRpcRequest, RawLog, RpcTransport, Sleep, TransportResponse } from '../rpc';
import { ERROR_HEAD_NOT_AVAILABLE, ERROR_RANGE_TOO_LARGE, RpcTimeoutError } from '../rpc';

export type Fault = 'head-not-available' | 'range-too-large' | 'rate-limited' | 'timeout';

interface ScheduledFault {
	fault: Fault;
	method?: string;
	remaining: number;
}

interface FilterParams {
	fromBlock: string;
	toBlock: string;
	address?: string | string[];
	topics?: Array<string | string[] | null>;
}

function lower(value: string | string[]): string[] {
	return (Array.isArray(value) ? value : [value]).map((item) => item.toLowerCase());
}

export class FakeChain {
	chainId: bigint;
	head: bigint;
	/** Refuse wider ranges with -32012, as Arc does above 10,000 blocks. */
	maxRange = BigInt(10_000);
	/** Refuse larger results with -32012. */
	maxResults = Number.POSITIVE_INFINITY;
	readonly logs: RawLog[] = [];
	/** Every request received, failed ones included. */
	readonly requests: JsonRpcRequest[] = [];
	/** Every delay asked for. Nothing actually waits. */
	readonly sleeps: number[] = [];
	private readonly faults: ScheduledFault[] = [];

	constructor(options: { chainId?: bigint; head?: bigint; logs?: readonly RawLog[] } = {}) {
		this.chainId = options.chainId ?? BigInt(5042002);
		this.head = options.head ?? BigInt(0);
		this.logs.push(...(options.logs ?? []));
	}

	/** Fails the next `times` requests, of one method if given. Faults apply in the order added. */
	failNext(fault: Fault, options: { times?: number; method?: string } = {}): void {
		this.faults.push({ fault, method: options.method, remaining: options.times ?? 1 });
	}

	readonly sleep: Sleep = async (milliseconds) => {
		this.sleeps.push(milliseconds);
	};

	readonly transport: RpcTransport = async (request) => {
		this.requests.push(request);
		const scheduled = this.faults.find(
			(entry) =>
				entry.remaining > 0 && (entry.method === undefined || entry.method === request.method),
		);
		if (scheduled !== undefined) {
			scheduled.remaining -= 1;
			return this.fail(scheduled.fault, request);
		}
		switch (request.method) {
			case 'eth_chainId':
				return this.answer(request, `0x${this.chainId.toString(16)}`);
			case 'eth_blockNumber':
				return this.answer(request, `0x${this.head.toString(16)}`);
			case 'eth_getLogs':
				return this.getLogs(request);
			default:
				return this.error(request, -32601, 'method not found');
		}
	};

	/** The block ranges asked for by eth_getLogs, in order. */
	ranges(): Array<[bigint, bigint]> {
		return this.requests
			.filter((request) => request.method === 'eth_getLogs')
			.map((request) => {
				const filter = request.params[0] as FilterParams;
				return [BigInt(filter.fromBlock), BigInt(filter.toBlock)];
			});
	}

	private getLogs(request: JsonRpcRequest): TransportResponse {
		const filter = request.params[0] as FilterParams;
		const from = BigInt(filter.fromBlock);
		const to = BigInt(filter.toBlock);
		if (to - from + BigInt(1) > this.maxRange) {
			return this.error(request, ERROR_RANGE_TOO_LARGE, 'range too large');
		}
		const matches = this.logs.filter((log) => {
			const block = BigInt(log.blockNumber);
			if (block < from || block > to || block > this.head) return false;
			if (filter.address && !lower(filter.address).includes(log.address.toLowerCase())) {
				return false;
			}
			return (filter.topics ?? []).every(
				(wanted, position) =>
					wanted === null || lower(wanted).includes(log.topics[position]?.toLowerCase()),
			);
		});
		if (matches.length > this.maxResults) {
			return this.error(request, ERROR_RANGE_TOO_LARGE, 'query exceeds max results');
		}
		return this.answer(request, matches);
	}

	private fail(fault: Fault, request: JsonRpcRequest): TransportResponse {
		switch (fault) {
			case 'head-not-available':
				return this.error(request, ERROR_HEAD_NOT_AVAILABLE, 'block not yet available');
			case 'range-too-large':
				return this.error(request, ERROR_RANGE_TOO_LARGE, 'range too large');
			case 'rate-limited':
				return { status: 429, body: 'Too Many Requests' };
			case 'timeout':
				throw new RpcTimeoutError();
		}
	}

	private answer(request: JsonRpcRequest, result: unknown): TransportResponse {
		return { status: 200, body: { jsonrpc: '2.0', id: request.id, result } };
	}

	private error(request: JsonRpcRequest, code: number, message: string): TransportResponse {
		return { status: 200, body: { jsonrpc: '2.0', id: request.id, error: { code, message } } };
	}
}
