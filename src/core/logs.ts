/** Turns raw logs into payment records for one watched address. */
import { sameAddress } from './address';
import type { Amount, Decimals } from './money';
import { amountFromUnits, compareAmounts, formatAmount, toSixDecimals } from './money';
import type { Network } from './network';
import { EVENTS, SYSTEM_EMITTER, ZERO_ADDRESS } from './network';
import type { RawLog } from './rpc';
import { compareLogPosition } from './rpc';

export type TokenSymbol = 'USDC' | 'EURC';

/** Plain JSON values, so a record can be a workflow item as it is. Addresses are lowercase. */
export interface PaymentRecord {
	/** transactionHash + ":" + logIndex. */
	readonly paymentKey: string;
	/** "mint" when the sender is the zero address. */
	readonly kind: 'transfer' | 'mint';
	readonly token: TokenSymbol;
	/** Exact amount as a decimal string. */
	readonly amount: string;
	/** Exact amount in base units. */
	readonly rawAmount: string;
	readonly decimals: Decimals;
	/** The amount at 6 decimals, rounded down. For display, not for decisions. */
	readonly amount6: string;
	readonly sender: string;
	readonly recipient: string;
	readonly blockNumber: number;
	readonly logIndex: number;
	readonly transactionHash: string;
	readonly explorerLink: string;
	readonly memoId?: string;
	/** Memo bytes as hex. */
	readonly memo?: string;
}

export interface DecodeContext {
	readonly network: Network;
	readonly watchedAddress: string;
}

const ADDRESS = /^0x[0-9a-fA-F]{40}$/;
const WORD = /^0x[0-9a-fA-F]{64}$/;

function topicToAddress(topic: string): string {
	return `0x${topic.slice(-40).toLowerCase()}`;
}

function topicIs(log: RawLog, topic: string): boolean {
	return log.topics[0]?.toLowerCase() === topic;
}

/**
 * The only two emitters that count. The USDC token contract also logs a 6-decimal Transfer for an
 * ERC-20 call; reading it would count the same movement twice.
 */
function tokenOf(log: RawLog, network: Network): { token: TokenSymbol; decimals: Decimals } | null {
	if (sameAddress(log.address, SYSTEM_EMITTER)) return { token: 'USDC', decimals: 18 };
	if (sameAddress(log.address, network.eurc)) return { token: 'EURC', decimals: 6 };
	return null;
}

/** One movement of USDC or EURC, read from a Transfer log. Addresses are lowercase. */
export interface TokenTransfer {
	readonly token: TokenSymbol;
	readonly amount: Amount;
	readonly sender: string;
	readonly recipient: string;
}

function toTransfer(log: RawLog, network: Network): TokenTransfer | null {
	const emitter = tokenOf(log, network);
	if (emitter === null || log.removed === true || !topicIs(log, EVENTS.transfer.topic)) return null;
	// An ERC-20 Transfer has two indexed addresses and one data word.
	if (log.topics.length !== 3 || !WORD.test(log.data)) return null;
	return {
		token: emitter.token,
		amount: amountFromUnits(BigInt(log.data), emitter.decimals),
		sender: topicToAddress(log.topics[1]),
		recipient: topicToAddress(log.topics[2]),
	};
}

/** Every USDC and EURC movement in a transaction's logs, each once. */
export function decodeTransfers(logs: readonly RawLog[], network: Network): TokenTransfer[] {
	return logs.flatMap((log) => toTransfer(log, network) ?? []);
}

function toPayment(log: RawLog, context: DecodeContext): PaymentRecord | null {
	const transfer = toTransfer(log, context.network);
	if (transfer === null) return null;
	const { token, amount: exact, sender, recipient } = transfer;
	if (!sameAddress(recipient, context.watchedAddress)) return null;

	const sixDecimals = exact.decimals === 18 ? toSixDecimals(exact).sixDecimals : exact;
	const transactionHash = log.transactionHash.toLowerCase();
	const logIndex = Number(log.logIndex);

	return {
		paymentKey: `${transactionHash}:${logIndex}`,
		kind: sender === ZERO_ADDRESS ? 'mint' : 'transfer',
		token,
		amount: formatAmount(exact),
		rawAmount: exact.units.toString(),
		decimals: exact.decimals,
		amount6: formatAmount(sixDecimals),
		sender,
		recipient,
		blockNumber: Number(log.blockNumber),
		logIndex,
		transactionHash,
		explorerLink: `${context.network.explorerUrl}/tx/${transactionHash}`,
	};
}

/** One memo call: the log positions between its BeforeMemo and its Memo event. */
interface MemoFrame {
	readonly transactionHash: string;
	readonly start: number;
	readonly end: number;
	readonly memoId: string;
	readonly memo: string;
}

/** Reads the memo bytes out of the Memo event data: callDataHash, offset, memoIndex, then bytes. */
function parseMemoData(data: string): { memoIndex: bigint; memo: string } | null {
	if (!/^0x([0-9a-fA-F]{64}){4,}$/.test(data)) return null;
	const hex = data.slice(2);
	const word = (position: number) => BigInt(`0x${hex.slice(position, position + 64)}`);
	const offset = Number(word(64)) * 2;
	if (!Number.isSafeInteger(offset) || offset % 64 !== 0 || offset + 64 > hex.length) return null;
	const length = Number(word(offset)) * 2;
	const start = offset + 64;
	if (!Number.isSafeInteger(length) || start + length > hex.length) return null;
	return { memoIndex: word(128), memo: `0x${hex.slice(start, start + length).toLowerCase()}` };
}

/**
 * Pairs BeforeMemo and Memo events from the Memo contract. Memo calls can nest, so frames close
 * innermost first. Events without a partner are ignored.
 */
function readMemoFrames(memoLogs: readonly RawLog[], network: Network): MemoFrame[] {
	const frames: MemoFrame[] = [];
	const open = new Map<string, Array<{ memoIndex: bigint; start: number }>>();
	const ordered = memoLogs
		.filter((log) => sameAddress(log.address, network.memo) && log.removed !== true)
		.sort(compareLogPosition);

	for (const log of ordered) {
		const transactionHash = log.transactionHash.toLowerCase();
		const stack = open.get(transactionHash) ?? [];
		open.set(transactionHash, stack);

		if (topicIs(log, EVENTS.beforeMemo.topic) && WORD.test(log.topics[1] ?? '')) {
			stack.push({ memoIndex: BigInt(log.topics[1]), start: Number(log.logIndex) });
		} else if (topicIs(log, EVENTS.memo.topic) && WORD.test(log.topics[3] ?? '')) {
			const parsed = parseMemoData(log.data);
			if (parsed === null) continue;
			const position = stack.map((frame) => frame.memoIndex).lastIndexOf(parsed.memoIndex);
			if (position === -1) continue;
			const [frame] = stack.splice(position);
			frames.push({
				transactionHash,
				start: frame.start,
				end: Number(log.logIndex),
				memoId: log.topics[3].toLowerCase(),
				memo: parsed.memo,
			});
		}
	}

	return frames;
}

/** A transfer gets the memo of the innermost frame around it. */
function attachMemo(payment: PaymentRecord, frames: readonly MemoFrame[]): PaymentRecord {
	let innermost: MemoFrame | undefined;
	for (const frame of frames) {
		const encloses =
			frame.transactionHash === payment.transactionHash &&
			frame.start < payment.logIndex &&
			payment.logIndex < frame.end;
		if (encloses && (innermost === undefined || frame.start > innermost.start)) innermost = frame;
	}
	if (innermost === undefined) return payment;
	return { ...payment, memoId: innermost.memoId, memo: innermost.memo };
}

/**
 * Returns the payments to the watched address, in block and log-index order, each once.
 * memoLogs are the Memo contract's logs for the same block range.
 */
export function decodePayments(
	transferLogs: readonly RawLog[],
	context: DecodeContext,
	memoLogs: readonly RawLog[] = [],
): PaymentRecord[] {
	if (!ADDRESS.test(context.watchedAddress)) {
		throw new Error(`Not an address: "${context.watchedAddress}".`);
	}
	const frames = readMemoFrames(memoLogs, context.network);
	const payments = new Map<string, PaymentRecord>();
	for (const log of transferLogs) {
		const payment = toPayment(log, context);
		if (payment !== null) payments.set(payment.paymentKey, attachMemo(payment, frames));
	}
	return [...payments.values()].sort(compareLogPosition);
}

/** Keeps payments of at least the minimum, compared on the exact amount. */
export function filterByMinimum(
	payments: readonly PaymentRecord[],
	minimum: Amount,
): PaymentRecord[] {
	return payments.filter(
		(payment) =>
			compareAmounts(amountFromUnits(BigInt(payment.rawAmount), payment.decimals), minimum) >= 0,
	);
}

/** Drops minted USDC: Gateway withdrawals and bridge arrivals. Minted EURC is kept. */
export function ignoreMintedUsdc(payments: readonly PaymentRecord[]): PaymentRecord[] {
	return payments.filter((payment) => !(payment.token === 'USDC' && payment.kind === 'mint'));
}
