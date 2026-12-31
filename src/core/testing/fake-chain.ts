/**
 * A scripted chain for tests: set logs, blocks and balances, and failures on demand. It takes raw
 * transactions, which viem decodes, and runs the calls Arc Send makes, as Arc testnet was seen to.
 */
import {
	decodeFunctionData,
	keccak256,
	parseAbi,
	parseTransaction,
	recoverTransactionAddress,
} from 'viem';
import type { TransactionSerialized } from 'viem';
import { EVENTS, NETWORKS, SYSTEM_EMITTER } from '../network';
import type { JsonRpcRequest, RawLog, RpcTransport, Sleep, TransportResponse } from '../rpc';
import { ERROR_HEAD_NOT_AVAILABLE, ERROR_RANGE_TOO_LARGE, RpcTimeoutError } from '../rpc';
import { addressTopic, beforeMemoLog, transferLog } from './fabricate';

export type Fault =
	| 'head-not-available'
	| 'range-too-large'
	| 'rate-limited'
	| 'timeout'
	/** An answer of null, as a lagging backend gives for a receipt. */
	| 'missing'
	/** An answer of "0x", as a call to an address with no contract gives. */
	| 'empty'
	/** An answer of zero, as a backend that is behind gives for a transaction count. */
	| 'stale'
	| 'internal-error';

/**
 * What happens to the next transaction sent: put in a block at once (the default), kept waiting,
 * accepted and then forgotten (as below Arc's fee floor), lost on the way with no answer, put in a
 * block with no answer, put in a block as reverted, or refused with a message.
 */
export type SendBehaviour =
	| 'mine'
	| 'hold'
	| 'drop'
	| 'lost'
	| 'mine-without-answer'
	| 'revert'
	| { readonly refuse: string };

const calls = parseAbi([
	'function transfer(address to, uint256 amount)',
	'function balanceOf(address owner)',
	'function isBlacklisted(address account)',
	'function memo(address target, bytes data, bytes32 memoId, bytes memoData)',
	'function isTransferSpecHashUsed(bytes32 transferSpecHash)',
]);
const network = NETWORKS.testnet;
const SCALE = BigInt(10) ** BigInt(12);
const BASE_FEE = BigInt(20_000_000_000);
const ZERO = BigInt(0);
const ONE = BigInt(1);
const word = (value: bigint | number) => BigInt(value).toString(16).padStart(64, '0');
const quantity = (value: bigint | number) => `0x${BigInt(value).toString(16)}`;
const key = (address: string) => address.toLowerCase();

interface Sent {
	readonly hash: string;
	readonly from: string;
	readonly to: string;
	readonly data: `0x${string}`;
	readonly nonce: bigint;
	readonly gas: bigint;
	readonly maxFeePerGas: bigint;
	readonly maxPriorityFeePerGas: bigint;
}

interface Mined {
	readonly sent: Sent;
	readonly succeeded: boolean;
	readonly blockNumber: bigint;
	readonly gasPrice: bigint;
	readonly logs: RawLog[];
}

/** The token movement a call makes, read from its data. */
function movementOf(to: string, data: `0x${string}`) {
	let token = to;
	let inner = data;
	let memo: { id: string; bytes: string } | undefined;
	if (key(to) === key(network.memo)) {
		const call = decodeFunctionData({ abi: calls, data });
		if (call.functionName !== 'memo') return undefined;
		const [target, targetData, memoId, memoData] = call.args;
		token = target;
		inner = targetData;
		memo = { id: memoId, bytes: memoData };
	}
	const transfer = decodeFunctionData({ abi: calls, data: inner });
	if (transfer.functionName !== 'transfer') return undefined;
	const [recipient, units] = transfer.args;
	const symbol = key(token) === key(network.eurc) ? ('EURC' as const) : ('USDC' as const);
	return { token, symbol, recipient, units, memo, data: inner };
}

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

	/** Native USDC, 18 decimals, by address. */
	private readonly native = new Map<string, bigint>();
	/** EURC, 6 decimals, by address. */
	private readonly eurc = new Map<string, bigint>();
	/** Transactions in a block, by sender: the next nonce. */
	private readonly counts = new Map<string, bigint>();
	private readonly waiting = new Map<string, Sent>();
	private readonly mined = new Map<string, Mined>();
	/** Addresses on the USDC or EURC blocklist. */
	readonly blocked = { USDC: new Set<string>(), EURC: new Set<string>() };
	/** Behaviour of the next transactions sent, in order. */
	readonly sends: SendBehaviour[] = [];
	/** Withdrawals the Gateway Minter has minted, by transfer spec hash. */
	private readonly minted = new Set<string>();
	/** Every raw transaction received, duplicates included. */
	readonly broadcasts: string[] = [];
	gasPrice = BigInt(25_000_000_000);
	priorityFee = BigInt(5_000_000_000);
	gasUsed = BigInt(50_000);
	/** Seconds per block, and the time of block 0. */
	blockSeconds = 0.5;
	readonly genesis = 1_700_000_000;
	/** Replaces the even block times, for a chain whose speed changed. */
	timestampOf?: (number: number) => number;
	/** Called after each sleep, to script what happens while the caller waits. */
	onSleep?: (milliseconds: number) => void;

	constructor(options: { chainId?: bigint; head?: bigint; logs?: readonly RawLog[] } = {}) {
		this.chainId = options.chainId ?? BigInt(network.chainId);
		this.head = options.head ?? BigInt(0);
		this.logs.push(...(options.logs ?? []));
	}

	/** Fails the next `times` requests, of one method if given. Faults apply in the order added. */
	failNext(fault: Fault, options: { times?: number; method?: string } = {}): void {
		this.faults.push({ fault, method: options.method, remaining: options.times ?? 1 });
	}

	readonly sleep: Sleep = async (milliseconds) => {
		this.sleeps.push(milliseconds);
		this.onSleep?.(milliseconds);
	};

	fund(address: string, amounts: { usdc?: bigint; eurc?: bigint }): void {
		// USDC in 6 decimals here too; the chain holds it in 18.
		if (amounts.usdc !== undefined) this.native.set(key(address), amounts.usdc * SCALE);
		if (amounts.eurc !== undefined) this.eurc.set(key(address), amounts.eurc);
	}

	/** USDC (6 decimals, rounded down) and EURC an address holds. */
	held(address: string): { usdc: bigint; eurc: bigint } {
		return {
			usdc: (this.native.get(key(address)) ?? ZERO) / SCALE,
			eurc: this.eurc.get(key(address)) ?? ZERO,
		};
	}

	/** Circle's mint of a withdrawal: a new block with the Minter's AttestationUsed event. */
	mintWithdrawal(transferSpecHash: string, recipient: string, transactionHash: string): void {
		this.head += ONE;
		this.minted.add(transferSpecHash.toLowerCase());
		this.logs.push({
			address: network.gatewayMinter,
			topics: [
				EVENTS.attestationUsed.topic,
				addressTopic(network.usdc),
				addressTopic(recipient),
				transferSpecHash.toLowerCase(),
			],
			data: '0x',
			blockNumber: quantity(this.head),
			logIndex: '0x0',
			transactionHash,
		});
	}

	/** The successful token movements in blocks, in order: what was really paid. */
	payments() {
		return [...this.mined.values()]
			.filter((entry) => entry.succeeded)
			.flatMap((entry) => {
				const movement = movementOf(entry.sent.to, entry.sent.data);
				if (movement === undefined) return [];
				const { symbol, recipient, units, memo } = movement;
				return [{ hash: entry.sent.hash, token: symbol, recipient, units, memoId: memo?.id }];
			});
	}

	/** The logs a receipt answers with: change them to stage an unusual transaction. */
	receiptLogs(hash: string): RawLog[] {
		return this.mined.get(hash)?.logs ?? [];
	}

	get pending(): string[] {
		return [...this.waiting.keys()];
	}

	/** Puts a waiting transaction in a block. */
	mine(hash: string): void {
		const sent = this.waiting.get(hash);
		if (sent !== undefined) this.include(sent, true);
	}

	/** As if another program used the wallet: its next nonce is taken. */
	useNonce(address: string): void {
		const nonce = this.counts.get(key(address)) ?? ZERO;
		this.counts.set(key(address), nonce + ONE);
		for (const [hash, sent] of this.waiting) {
			if (sent.from === key(address) && sent.nonce === nonce) this.waiting.delete(hash);
		}
		this.head += ONE;
	}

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
			case 'eth_getBalance':
				return this.answer(
					request,
					quantity(this.native.get(key(String(request.params[0]))) ?? ZERO),
				);
			case 'eth_getTransactionCount':
				return this.answer(
					request,
					quantity(this.counts.get(key(String(request.params[0]))) ?? ZERO),
				);
			case 'eth_gasPrice':
				return this.answer(request, quantity(this.gasPrice));
			case 'eth_maxPriorityFeePerGas':
				return this.answer(request, quantity(this.priorityFee));
			case 'eth_estimateGas':
				return this.estimate(request);
			case 'eth_call':
				return this.read(request);
			case 'eth_sendRawTransaction':
				return this.receive(request);
			case 'eth_getTransactionReceipt':
				return this.receipt(request);
			case 'eth_getTransactionByHash':
				return this.transaction(request);
			case 'eth_getBlockByNumber':
				return this.block(request);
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

	private timeOf(number: bigint): bigint {
		const seconds = this.timestampOf?.(Number(number)) ?? Number(number) * this.blockSeconds;
		return BigInt(this.genesis + Math.floor(seconds));
	}

	private block(request: JsonRpcRequest): TransportResponse {
		const tag = String(request.params[0]);
		const number = tag === 'latest' ? this.head : BigInt(tag);
		return this.answer(request, {
			number: quantity(number),
			timestamp: quantity(this.timeOf(number)),
		});
	}

	/** Why a call would fail, or null. */
	private problem(from: string, to: string, data: `0x${string}`): string | null {
		const movement = movementOf(to, data);
		if (movement === undefined) return 'execution reverted';
		const { symbol, recipient, units } = movement;
		if (this.blocked[symbol].has(key(recipient))) return 'execution reverted: Blocked address';
		if (this.held(from)[symbol === 'USDC' ? 'usdc' : 'eurc'] < units) {
			return 'execution reverted: ERC20: transfer amount exceeds balance';
		}
		return null;
	}

	private estimate(request: JsonRpcRequest): TransportResponse {
		const { from, to, data } = request.params[0] as {
			from: string;
			to: string;
			data: `0x${string}`;
		};
		if (this.blocked.USDC.has(key(from))) return this.error(request, -32603, 'Blocked address');
		const problem = this.problem(from, to, data);
		if (problem !== null) return this.error(request, 3, problem);
		return this.answer(request, quantity(this.gasUsed));
	}

	private read(request: JsonRpcRequest): TransportResponse {
		const { to, data } = request.params[0] as { to: string; data: `0x${string}` };
		const call = decodeFunctionData({ abi: calls, data });
		const symbol = key(to) === key(network.eurc) ? 'EURC' : 'USDC';
		if (call.functionName === 'balanceOf') {
			const held = this.held(call.args[0]);
			return this.answer(request, `0x${word(symbol === 'USDC' ? held.usdc : held.eurc)}`);
		}
		if (call.functionName === 'isTransferSpecHashUsed') {
			// An address with no contract answers "0x".
			if (key(to) !== key(network.gatewayMinter)) return this.answer(request, '0x');
			return this.answer(request, `0x${word(this.minted.has(call.args[0]) ? 1 : 0)}`);
		}
		if (call.functionName === 'isBlacklisted') {
			return this.answer(request, `0x${word(this.blocked[symbol].has(key(call.args[0])) ? 1 : 0)}`);
		}
		return this.error(request, 3, 'execution reverted');
	}

	private async receive(request: JsonRpcRequest): Promise<TransportResponse> {
		const raw = String(request.params[0]) as TransactionSerialized<'eip1559'>;
		this.broadcasts.push(raw);
		const hash = keccak256(raw);
		// Arc answers a transaction it already has with its hash.
		if (this.waiting.has(hash) || this.mined.has(hash)) return this.answer(request, hash);

		const parsed = parseTransaction(raw);
		const from = key(await recoverTransactionAddress({ serializedTransaction: raw }));
		const sent: Sent = {
			hash,
			from,
			to: String(parsed.to),
			data: parsed.data ?? '0x',
			nonce: BigInt(parsed.nonce ?? 0),
			gas: parsed.gas ?? ZERO,
			maxFeePerGas: parsed.maxFeePerGas ?? ZERO,
			maxPriorityFeePerGas: parsed.maxPriorityFeePerGas ?? ZERO,
		};
		if (parsed.chainId !== Number(this.chainId))
			return this.error(request, -32000, 'invalid chain id');
		if (this.blocked.USDC.has(from)) return this.error(request, -32000, 'Blocked address');

		const next = this.counts.get(from) ?? ZERO;
		if (sent.nonce < next) {
			return this.error(
				request,
				-32003,
				`nonce too low: next nonce ${next}, tx nonce ${sent.nonce}`,
			);
		}
		const rival = [...this.waiting.values()].find(
			(other) => other.from === from && other.nonce === sent.nonce,
		);
		if (rival !== undefined && sent.maxFeePerGas <= rival.maxFeePerGas) {
			return this.error(request, -32000, 'replacement transaction underpriced');
		}
		if ((this.native.get(from) ?? ZERO) < sent.gas * sent.maxFeePerGas) {
			return this.error(request, -32003, 'insufficient funds for gas * price + value');
		}

		const behaviour = this.sends.shift() ?? 'mine';
		if (typeof behaviour === 'object') return this.error(request, -32000, behaviour.refuse);
		if (behaviour === 'lost') throw new RpcTimeoutError();
		if (behaviour === 'drop') return this.answer(request, hash);
		if (rival !== undefined) this.waiting.delete(rival.hash);
		this.waiting.set(hash, sent);
		if (behaviour !== 'hold') this.include(sent, behaviour !== 'revert');
		if (behaviour === 'mine-without-answer') throw new RpcTimeoutError();
		return this.answer(request, hash);
	}

	/** Puts a transaction in a new block, moving the money and writing the logs Arc would. */
	private include(sent: Sent, mayMove: boolean): void {
		const next = this.counts.get(sent.from) ?? ZERO;
		// A nonce gap keeps it waiting.
		if (sent.nonce !== next) return;
		this.waiting.delete(sent.hash);
		this.counts.set(sent.from, next + ONE);
		this.head += ONE;

		const price = BASE_FEE + sent.maxPriorityFeePerGas;
		const gasPrice = price < sent.maxFeePerGas ? price : sent.maxFeePerGas;
		const succeeded = mayMove && this.problem(sent.from, sent.to, sent.data) === null;
		const logs: RawLog[] = [];
		const movement = succeeded ? movementOf(sent.to, sent.data) : undefined;
		if (movement !== undefined) {
			const { token, symbol, recipient, units, memo } = movement;
			const at = () => ({ block: Number(this.head), tx: sent.hash, logIndex: logs.length });
			const move = (emitter: string, amount: bigint) =>
				logs.push(transferLog({ ...at(), emitter, from: sent.from, to: recipient, units: amount }));
			if (memo !== undefined)
				logs.push(beforeMemoLog({ ...at(), emitter: network.memo, index: 0 }));
			if (symbol === 'USDC') {
				move(SYSTEM_EMITTER, units * SCALE);
				move(token, units);
				this.add(this.native, sent.from, -units * SCALE);
				this.add(this.native, recipient, units * SCALE);
			} else {
				move(token, units);
				this.add(this.eurc, sent.from, -units);
				this.add(this.eurc, recipient, units);
			}
			if (memo !== undefined) logs.push(this.memoLog(sent.from, token, movement.data, memo, at()));
		}
		this.add(this.native, sent.from, -this.gasUsed * gasPrice);
		this.logs.push(...logs);
		this.mined.set(sent.hash, { sent, succeeded, blockNumber: this.head, gasPrice, logs });
	}

	/** Memo(sender, target, callDataHash, memoId, memo, memoIndex), as recorded from Arc testnet. */
	private memoLog(
		sender: string,
		target: string,
		data: `0x${string}`,
		memo: { id: string; bytes: string },
		at: { block: number; tx: string; logIndex: number },
	): RawLog {
		const bytes = memo.bytes.slice(2);
		const padded = bytes.padEnd(Math.ceil(bytes.length / 64) * 64, '0');
		return {
			address: network.memo,
			topics: [
				EVENTS.memo.topic,
				addressTopic(sender),
				addressTopic(target),
				memo.id.toLowerCase(),
			],
			data: `0x${keccak256(data).slice(2)}${word(96)}${word(0)}${word(bytes.length / 2)}${padded}`,
			blockNumber: quantity(at.block),
			transactionHash: at.tx,
			logIndex: quantity(at.logIndex),
		};
	}

	private add(balances: Map<string, bigint>, address: string, change: bigint): void {
		balances.set(key(address), (balances.get(key(address)) ?? ZERO) + change);
	}

	private receipt(request: JsonRpcRequest): TransportResponse {
		const entry = this.mined.get(String(request.params[0]));
		if (entry === undefined) return this.answer(request, null);
		return this.answer(request, {
			transactionHash: entry.sent.hash,
			from: entry.sent.from,
			to: entry.sent.to,
			status: entry.succeeded ? '0x1' : '0x0',
			blockNumber: quantity(entry.blockNumber),
			gasUsed: quantity(this.gasUsed),
			effectiveGasPrice: quantity(entry.gasPrice),
			logs: entry.logs,
		});
	}

	private transaction(request: JsonRpcRequest): TransportResponse {
		const hash = String(request.params[0]);
		const entry = this.mined.get(hash);
		const sent = entry?.sent ?? this.waiting.get(hash);
		if (sent === undefined) return this.answer(request, null);
		return this.answer(request, {
			hash,
			from: sent.from,
			blockNumber: entry === undefined ? null : quantity(entry.blockNumber),
		});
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
			case 'missing':
				return this.answer(request, null);
			case 'empty':
				return this.answer(request, '0x');
			case 'stale':
				return this.answer(request, '0x0');
			case 'internal-error':
				return this.error(request, -32603, 'internal error');
		}
	}

	private answer(request: JsonRpcRequest, result: unknown): TransportResponse {
		return { status: 200, body: { jsonrpc: '2.0', id: request.id, result } };
	}

	private error(request: JsonRpcRequest, code: number, message: string): TransportResponse {
		return { status: 200, body: { jsonrpc: '2.0', id: request.id, error: { code, message } } };
	}
}
