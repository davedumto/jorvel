/**
 * Sends USDC and EURC from one wallet, one payment after another, and never the same one twice:
 * within a run by signing once and rebroadcasting those bytes, and across runs by writing the hash
 * of a payment reference on-chain as the memo ID and searching for it before signing.
 *
 * The rule after a payment has been broadcast is that nothing is thrown unless it is certain that
 * no money moved. An error would let a retry pay again, so anything uncertain is "unknown".
 */
import { encodeBalanceOf, encodeIsBlacklisted, encodeMemoCall, encodeTransfer } from './abi';
import { isZeroAddress, parseAddress, sameAddress } from './address';
import { windowStart } from './blocks';
import { bytesToHex, utf8ToBytes } from './bytes';
import { decodeTransfers } from './logs';
import type { TokenSymbol } from './logs';
import { addAmounts, amountFromUnits, compareAmounts, formatAmount, parseAmount } from './money';
import type { Amount } from './money';
import { EVENTS, NETWORKS } from './network';
import type { Network } from './network';
import { keccak_256 } from './noble';
import { attempt, readLogs, RpcResponseError } from './rpc';
import type { RawLog, RpcClient, Sleep, TransactionReceipt } from './rpc';
import { signTransaction } from './signer';
import type { Account, SignedTransaction, TransactionRequest } from './signer';

export const MAX_MEMO_BYTES = 1024;
export const DEFAULT_LOOKBACK_HOURS = 24;
/** Arc silently drops a transaction that offers less: https://docs.arc.io/arc/references/evm-differences */
export const MIN_MAX_FEE_PER_GAS = BigInt(20_000_000_000);
/** The most a payment offers per unit of gas, unless the owner says otherwise. */
export const DEFAULT_MAX_FEE_GWEI = 200;
const GWEI = BigInt(1_000_000_000);
/**
 * The JSON-RPC codes that reject a request or its transaction: invalid input, a rejected
 * transaction, and a request that was not understood. Any other code, such as a timeout, an internal
 * error or a request limit, says nothing about the payment, which the node may have taken.
 */
const REJECTIONS = [-32000, -32003, -32600, -32601, -32602, -32700];

const RECEIPT_POLL_MS = 1000;
const RECEIPT_POLLS = 30;
const REBROADCAST_EVERY = 5;
/** Time for a lagging RPC backend to show a receipt before the nonce is taken to be another's. */
const REPLACED_RECHECK_MS = 2000;
/** How often the block is read again while it does not show this wallet's last transaction. */
const BEHIND_POLLS = 10;
/** Bytes appended to a payment without a reference. */
const UNIQUE_BYTES = 16;
/** How often a payment is signed again because another transaction took its nonce. */
const MAX_NONCES = 3;
const NO_MEMO_ID = `0x${'0'.repeat(64)}`;
const ZERO = BigInt(0);
const ONE = BigInt(1);

export class SendError extends Error {
	constructor(
		message: string,
		/** Set when a transaction is involved. */
		readonly transactionHash?: string,
	) {
		super(message);
		this.name = 'SendError';
	}
}

/** A payment the run did not attempt, because an earlier one is not confirmed. */
export class NotTriedError extends SendError {
	constructor(
		message: string,
		/** The unconfirmed transaction in its way. This payment has none of its own. */
		readonly blockedBy: string,
	) {
		super(message);
		this.name = 'NotTriedError';
	}
}

/** A payment as someone typed it. */
export interface TransferInput {
	readonly token: unknown;
	readonly recipient: unknown;
	/** A decimal string. */
	readonly amount: unknown;
	readonly memo?: unknown;
	/** Undefined for a payment without one. Anything else must not come out empty. */
	readonly reference?: unknown;
	/** A whole number of Gwei per gas. Undefined for the default. */
	readonly maxFeeGwei?: unknown;
}

/** A payment that passed the checks that need no network. */
export interface Transfer {
	readonly token: TokenSymbol;
	/** With its checksum capitals. */
	readonly recipient: string;
	/** 6 decimals. */
	readonly amount: Amount;
	readonly memo: string;
	readonly reference: string;
	/** The most to offer per unit of gas, in 18-decimal USDC. */
	readonly maxFeePerGas: bigint;
}

export type SendStatus = 'sent' | 'already sent' | 'unknown';

export interface TransferResult {
	readonly status: SendStatus;
	readonly transactionHash: string;
	/** Null while unknown. */
	readonly blockNumber: number | null;
	/** USDC, null while unknown. */
	readonly fee: string | null;
	readonly explorerLink: string;
	readonly token: TokenSymbol;
	readonly amount: string;
	readonly recipient: string;
}

function optionalText(value: unknown, label: string): string {
	if (value === undefined || value === null) return '';
	if (typeof value !== 'string' && typeof value !== 'number') {
		throw new SendError(`The ${label} must be text.`);
	}
	return String(value);
}

/** Money sent to one of these is lost. The other network's are refused too, as pasting mistakes. */
function isArcContract(address: string): boolean {
	return Object.values(NETWORKS).some(({ usdc, eurc, memo, gatewayWallet, gatewayMinter }) =>
		[usdc, eurc, memo, gatewayWallet, gatewayMinter].some((contract) =>
			sameAddress(contract, address),
		),
	);
}

function maxFeeOf(value: unknown): bigint {
	const gwei = value === undefined ? DEFAULT_MAX_FEE_GWEI : value;
	const lowest = Number(MIN_MAX_FEE_PER_GAS / GWEI);
	const number = typeof gwei === 'number' || typeof gwei === 'string' ? Number(gwei) : NaN;
	if (!Number.isSafeInteger(number) || number < lowest) {
		throw new SendError(
			`The maximum fee per gas must be a whole number of Gwei, at least ${lowest}.`,
		);
	}
	return BigInt(number) * GWEI;
}

export function prepareTransfer(input: TransferInput): Transfer {
	if (input.token !== 'USDC' && input.token !== 'EURC') {
		throw new SendError(`Unknown token: "${String(input.token)}". Use USDC or EURC.`);
	}
	const recipient = parseAddress(input.recipient, 'recipient');
	if (isZeroAddress(recipient)) {
		throw new SendError('The recipient is the zero address, which Arc refuses.');
	}
	if (isArcContract(recipient)) {
		throw new SendError(
			'The recipient is a token, Memo or Gateway contract on Arc, not a wallet. What is sent there is lost.',
		);
	}
	const amount = parseAmount(
		typeof input.amount === 'string' ? input.amount.trim() : input.amount,
		6,
	);
	if (amount.units === ZERO) throw new SendError('The amount must be more than 0.');
	const memo = optionalText(input.memo, 'memo');
	const memoBytes = utf8ToBytes(memo).length;
	if (memoBytes > MAX_MEMO_BYTES) {
		throw new SendError(`The memo is ${memoBytes} bytes long. The most is ${MAX_MEMO_BYTES}.`);
	}
	const reference = optionalText(input.reference, 'payment reference').trim();
	if (input.reference !== undefined && reference === '') {
		throw new SendError(
			'The payment reference is empty, so nothing would stop this payment being made twice. Give it a value, or remove the field to send without one.',
		);
	}
	const maxFeePerGas = maxFeeOf(input.maxFeeGwei);
	return { token: input.token, recipient, amount, memo, reference, maxFeePerGas };
}

/** An earlier payment with the same reference stands for this one only if it is the same payment. */
function sameAs(transfer: Transfer, earlier: TransferResult): TransferResult {
	const same =
		earlier.token === transfer.token &&
		earlier.amount === formatAmount(transfer.amount) &&
		sameAddress(earlier.recipient, transfer.recipient);
	if (same) return earlier;
	throw new SendError(
		`This payment reference was already used for another payment: ${earlier.amount} ${earlier.token} to ${earlier.recipient} (${earlier.transactionHash}). Nothing was sent. Use a new reference.`,
	);
}

/**
 * Appended to the call data of a payment without a reference. Two payments that look alike, signed
 * at the same nonce, would otherwise be the same bytes: one transaction that both runs would report
 * as theirs. The contracts ignore what follows a call's arguments. The bytes only have to differ;
 * they protect nothing.
 */
function uniqueSuffix(): string {
	const bytes = Uint8Array.from({ length: UNIQUE_BYTES }, () => Math.floor(Math.random() * 256));
	return bytesToHex(bytes).slice(2);
}

/** What a payment reference looks like on-chain. */
export function memoIdOf(reference: string): string {
	return bytesToHex(keccak_256(utf8ToBytes(reference)));
}

export interface SendContext {
	readonly client: RpcClient;
	readonly account: Account;
	readonly network: Network;
	readonly sleep: Sleep;
	/** How far back to look for a payment reference. */
	readonly lookbackSeconds: number;
}

export interface SendRun {
	/** Call for one payment at a time, and wait for it before the next. */
	send(transfer: Transfer): Promise<TransferResult>;
}

/** What a broadcast or a wait found out. */
type Broadcast =
	| { kind: 'accepted' }
	| { kind: 'unsure' }
	| { kind: 'nonce-taken' }
	| { kind: 'refused'; reason: string };
type Waited =
	{ kind: 'mined'; receipt: TransactionReceipt } | { kind: 'replaced' } | { kind: 'timeout' };

/**
 * Searches the chain once for every reference in the run, then sends payments one by one. Each
 * payment with a reference also reads the blocks since that search, just before it is signed.
 */
export async function startRun(
	context: SendContext,
	transfers: readonly Transfer[],
): Promise<SendRun> {
	const { client, account, network, sleep } = context;
	const me = account.address;
	const references = [...new Set(transfers.map((transfer) => transfer.reference).filter(Boolean))];
	/** Memo IDs already on-chain from this wallet, and the block the search ran up to. */
	const onChain = new Map<string, RawLog>();
	let searchedTo = ZERO;
	/** Results of this run, by memo ID. */
	const inThisRun = new Map<string, TransferResult>();
	let unconfirmed: string | undefined;
	let nextNonce = ZERO;

	async function searchMemos(memoIds: readonly string[], fromBlock: bigint, toBlock: bigint) {
		const logs = await readLogs(
			client,
			{
				fromBlock,
				toBlock,
				address: network.memo,
				topics: [
					EVENTS.memo.topic,
					`0x${me.slice(2).toLowerCase().padStart(64, '0')}`,
					null,
					memoIds,
				],
			},
			{ sleep },
		);
		// In block order, so the latest one is kept.
		for (const log of logs) if (log.removed !== true) onChain.set(log.topics[3].toLowerCase(), log);
	}

	if (references.length > 0) {
		const latest = await client.getBlock();
		const from = await windowStart(client, latest, context.lookbackSeconds);
		await searchMemos(references.map(memoIdOf), from, latest.number);
		searchedTo = latest.number;
	}

	const explorerLink = (hash: string) => `${network.explorerUrl}/tx/${hash}`;
	const feeOf = (receipt: TransactionReceipt) =>
		formatAmount(amountFromUnits(receipt.gasUsed * receipt.gasPrice, 18));

	/** Describes the payment that already carries a reference. It signs nothing. */
	async function earlierTransfer(log: RawLog, transfer: Transfer): Promise<TransferResult> {
		const hash = log.transactionHash.toLowerCase();
		let receipt = await client.getTransactionReceipt(hash);
		for (let retry = 0; receipt === null && retry < 3; retry += 1) {
			await sleep(RECEIPT_POLL_MS);
			receipt = await client.getTransactionReceipt(hash);
		}
		if (receipt === null) {
			throw new SendError(
				`This payment reference is already on-chain in ${hash}, but that transaction could not be read. Nothing was sent.`,
				hash,
			);
		}
		const mine = decodeTransfers(receipt.logs, network).filter((entry) =>
			sameAddress(entry.sender, me),
		);
		// The one this payment is, or else any of them, to say what the reference was used for.
		const moved =
			mine.find(
				(entry) =>
					entry.token === transfer.token && sameAddress(entry.recipient, transfer.recipient),
			) ?? mine[0];
		if (moved === undefined) {
			throw new SendError(
				`A transaction from this wallet already carries this payment reference but moved no USDC or EURC: ${hash}. Nothing was sent.`,
				hash,
			);
		}
		return sameAs(transfer, {
			status: 'already sent',
			transactionHash: hash,
			blockNumber: Number(receipt.blockNumber),
			fee: feeOf(receipt),
			explorerLink: explorerLink(hash),
			token: moved.token,
			amount: formatAmount(moved.amount),
			recipient: parseAddress(moved.recipient),
		});
	}

	async function refuseBlockedRecipient(transfer: Transfer, token: string): Promise<void> {
		// Circle's token contracts on Arc report their blocklist through isBlacklisted(address).
		const answer = await client.call(token, encodeIsBlacklisted(transfer.recipient));
		if (answer.length !== 66) {
			throw new SendError(`Could not read the ${transfer.token} blocklist. Nothing was sent.`);
		}
		if (BigInt(answer) !== ZERO) {
			throw new SendError(
				`${transfer.recipient} is on the ${transfer.token} blocklist, so Arc would refuse the transfer. Nothing was sent.`,
			);
		}
	}

	/** Refuses unless the wallet covers the amount and the most the fee can be. */
	async function checkBalances(transfer: Transfer, token: string, maxFee: bigint): Promise<void> {
		const native = amountFromUnits(await client.getBalance(me), 18);
		const fee = amountFromUnits(maxFee, 18);
		const feeText = maxFee === ZERO ? '' : ` plus up to ${formatAmount(fee)} USDC for the fee`;
		const needs = `this payment needs ${formatAmount(transfer.amount)} ${transfer.token}`;
		const short = (held: Amount, symbol: string, what: string) =>
			new SendError(
				`Not enough ${symbol}: the wallet holds ${formatAmount(held)}, and ${what}. Nothing was sent.`,
			);

		if (transfer.token === 'USDC') {
			if (compareAmounts(native, addAmounts(transfer.amount, fee)) < 0) {
				throw short(native, 'USDC', `${needs}${feeText}`);
			}
			return;
		}
		const held = amountFromUnits(BigInt(await client.call(token, encodeBalanceOf(me))), 6);
		if (compareAmounts(held, transfer.amount) < 0) throw short(held, 'EURC', needs);
		if (compareAmounts(native, fee) < 0) {
			throw short(native, 'USDC', `the fee can be up to ${formatAmount(fee)} USDC`);
		}
	}

	/** Checks the balance, asks for the gas and the price, and returns all but the nonce. */
	async function build(transfer: Transfer): Promise<Omit<TransactionRequest, 'nonce'>> {
		const token = transfer.token === 'USDC' ? network.usdc : network.eurc;
		await refuseBlockedRecipient(transfer, token);
		// Without the fee first: a short balance would otherwise fail as a reverted estimate.
		await checkBalances(transfer, token, ZERO);

		const moveTokens = encodeTransfer(transfer.recipient, transfer.amount.units);
		const usesMemo = transfer.memo !== '' || transfer.reference !== '';
		const to = usesMemo ? network.memo : token;
		const call = usesMemo
			? encodeMemoCall({
					target: token,
					data: moveTokens,
					memoId: transfer.reference === '' ? NO_MEMO_ID : memoIdOf(transfer.reference),
					memo: utf8ToBytes(transfer.memo),
				})
			: moveTokens;
		// With a reference the same payment is meant to be the same bytes, so that it happens once.
		const data = transfer.reference === '' ? `${call}${uniqueSuffix()}` : call;

		const estimate = await client.estimateGas({ from: me, to, data });
		const gas = (estimate * BigInt(125)) / BigInt(100);
		const doubled = (await client.gasPrice()) * BigInt(2);
		const maxFeePerGas = doubled > MIN_MAX_FEE_PER_GAS ? doubled : MIN_MAX_FEE_PER_GAS;
		if (maxFeePerGas > transfer.maxFeePerGas) {
			// Rounded up, so that the figure shown is above the maximum shown.
			const asked = (maxFeePerGas + GWEI - ONE) / GWEI;
			throw new SendError(
				`The fee would be ${asked} Gwei per gas, above the maximum of ${transfer.maxFeePerGas / GWEI} Gwei. Nothing was sent.`,
			);
		}
		const priority = await client.maxPriorityFeePerGas();
		await checkBalances(transfer, token, gas * maxFeePerGas);

		return {
			chainId: network.chainId,
			maxPriorityFeePerGas: priority < maxFeePerGas ? priority : maxFeePerGas,
			maxFeePerGas,
			gas,
			to,
			value: ZERO,
			data,
		};
	}

	async function broadcast(signed: SignedTransaction): Promise<Broadcast> {
		const sent = await attempt(() => client.sendRawTransaction(signed.raw));
		if (sent.ok) return { kind: 'accepted' };
		// A timeout or a broken connection: the transaction may or may not have arrived.
		if (!(sent.error instanceof RpcResponseError)) return { kind: 'unsure' };
		const { code, reason, mayHaveActed } = sent.error;
		if (/already known|known transaction/i.test(reason)) return { kind: 'accepted' };
		if (mayHaveActed || !REJECTIONS.includes(code)) return { kind: 'unsure' };
		if (/nonce too low|replacement transaction underpriced|nonce already/i.test(reason)) {
			return { kind: 'nonce-taken' };
		}
		return { kind: 'refused', reason };
	}

	/** The receipt, or null when there is none yet or it cannot be read now. */
	async function receiptOf(hash: string): Promise<TransactionReceipt | null> {
		const read = await attempt(() => client.getTransactionReceipt(hash));
		return read.ok ? read.value : null;
	}

	/** Whether the node knows the transaction. True when it cannot say, to stay on the safe side. */
	async function mayBeKnown(hash: string): Promise<boolean> {
		const receipt = await attempt(() => client.getTransactionReceipt(hash));
		const transaction = await attempt(() => client.getTransaction(hash));
		return !receipt.ok || !transaction.ok || receipt.value !== null || transaction.value !== null;
	}

	/**
	 * Waits for the receipt. "replaced" is looked for only where signing again is safe: the node
	 * said another transaction has the nonce, and the payment has a reference to search for. Else a
	 * missing receipt proves nothing, because backends lag and a provider can pass a transaction on
	 * by itself. Signing that payment again could pay twice.
	 */
	async function waitFor(
		signed: SignedTransaction,
		nonce: bigint,
		{ rebroadcast, mayReplace }: { rebroadcast: boolean; mayReplace: boolean },
	): Promise<Waited> {
		let lostSightings = 0;
		for (let poll = 1; poll <= RECEIPT_POLLS; poll += 1) {
			const receipt = await receiptOf(signed.hash);
			if (receipt !== null) return { kind: 'mined', receipt };
			const count = mayReplace ? await attempt(() => client.getTransactionCount(me)) : undefined;
			if (count?.ok && count.value > nonce) {
				// Some transaction used the nonce. It can be these same bytes, sent by another run of
				// a referenced payment, so make sure twice.
				await sleep(REPLACED_RECHECK_MS);
				const late = await receiptOf(signed.hash);
				if (late !== null) return { kind: 'mined', receipt: late };
				const own = await attempt(() => client.getTransaction(signed.hash));
				if (own.ok && (own.value === null || own.value.blockNumber === null)) {
					lostSightings += 1;
					if (lostSightings === 2) return { kind: 'replaced' };
					continue;
				}
			}
			// The same bytes: the network takes them once. A refusal now changes nothing.
			if (rebroadcast && poll % REBROADCAST_EVERY === 0) await broadcast(signed);
			await sleep(RECEIPT_POLL_MS);
		}
		return { kind: 'timeout' };
	}

	/**
	 * A block, and the nonce as of that block. A reference search up to the block then covers every
	 * payment that used a lower nonce: a backend that is behind gives an old nonce, which the network
	 * refuses, and never a new nonce with an old search. It waits for a block that shows at least
	 * the transactions already known of.
	 */
	async function nonceAsOfBlock(atLeast: bigint) {
		for (let poll = 1; ; poll += 1) {
			const block = await client.getBlock();
			const nonce = await client.getTransactionCount(me, block.number);
			if (nonce >= atLeast) return { block, nonce };
			if (poll === BEHIND_POLLS) {
				throw new SendError(
					"The RPC endpoint is behind: it does not show this wallet's last transaction. Nothing was sent. Try again later.",
				);
			}
			await sleep(RECEIPT_POLL_MS);
		}
	}

	/**
	 * The payment on-chain under this reference, searched for up to a block that shows every
	 * transaction already known of. It asks again for one that has arrived since the last search.
	 */
	async function findByReference(memoId: string): Promise<RawLog | undefined> {
		const { block } = await nonceAsOfBlock(nextNonce);
		await searchMemos([memoId], searchedTo, block.number);
		return onChain.get(memoId);
	}

	async function send(transfer: Transfer): Promise<TransferResult> {
		const memoId = transfer.reference === '' ? undefined : memoIdOf(transfer.reference);
		if (memoId !== undefined) {
			const earlier = inThisRun.get(memoId);
			if (earlier !== undefined) {
				// An unconfirmed payment stays unknown: it cannot be called sent.
				const status = earlier.status === 'unknown' ? earlier.status : 'already sent';
				return sameAs(transfer, { ...earlier, status });
			}
			const log = onChain.get(memoId);
			if (log !== undefined) return earlierTransfer(log, transfer);
		}
		if (unconfirmed !== undefined) {
			throw new NotTriedError(
				`Not sent: the earlier payment ${unconfirmed} is not confirmed yet, and payments go one at a time. Check it, then run again.`,
				unconfirmed,
			);
		}

		for (let attemptNumber = 1; attemptNumber <= MAX_NONCES; attemptNumber += 1) {
			const built = await attempt(() => build(transfer));
			if (!built.ok) {
				// An earlier payment with this reference can be why: it took the money, or the price
				// has risen since. Saying "nothing was sent" about its reference would be false.
				const log = memoId === undefined ? undefined : await findByReference(memoId);
				if (log !== undefined) return earlierTransfer(log, transfer);
				throw built.error;
			}
			const request = built.value;
			const { block, nonce } = await nonceAsOfBlock(nextNonce);

			// An earlier payment with this reference may have reached a block since the run's search.
			// One that used a lower nonce is found here. One that is still waiting holds this nonce,
			// so only one of the two can happen.
			if (memoId !== undefined) {
				await searchMemos([memoId], searchedTo, block.number);
				const log = onChain.get(memoId);
				if (log !== undefined) return earlierTransfer(log, transfer);
			}

			const signed = signTransaction({ ...request, nonce }, account);
			// A referenced payment is the same bytes each time. If the node has them already, an
			// earlier run sent this payment, though its block was not in view above.
			const known =
				memoId === undefined ? undefined : await attempt(() => client.getTransaction(signed.hash));
			const sentBefore = known !== undefined && known.ok && known.value !== null;

			const first = await broadcast(signed);
			if (first.kind === 'refused' && !(await mayBeKnown(signed.hash))) {
				throw new SendError(`The network refused the payment: ${first.reason}. Nothing was sent.`);
			}
			const waited = await waitFor(signed, nonce, {
				rebroadcast: first.kind === 'accepted' || first.kind === 'unsure',
				mayReplace: first.kind === 'nonce-taken' && memoId !== undefined,
			});

			if (waited.kind === 'mined') {
				const { receipt } = waited;
				nextNonce = nonce + ONE;
				if (!receipt.succeeded) {
					throw new SendError(
						`The transaction reverted, so no ${transfer.token} moved, but its fee of ${feeOf(receipt)} USDC was charged: ${signed.hash}`,
						signed.hash,
					);
				}
				const status = sentBefore ? 'already sent' : 'sent';
				return record(memoId, transfer, signed.hash, status, receipt);
			}

			if (waited.kind === 'timeout') {
				unconfirmed = signed.hash;
				return record(memoId, transfer, signed.hash, 'unknown');
			}

			// The node refused it and another transaction has its nonce. Sign again, after the checks
			// above: the reference is searched for up to a block that includes that transaction.
			nextNonce = nonce + ONE;
		}
		throw new SendError(
			`Other transactions from this wallet took the nonce ${MAX_NONCES} times, so this payment was not sent. Send from a wallet that nothing else is using.`,
		);
	}

	function record(
		memoId: string | undefined,
		transfer: Transfer,
		hash: string,
		status: SendStatus,
		receipt?: TransactionReceipt,
	): TransferResult {
		const result: TransferResult = {
			status,
			transactionHash: hash,
			blockNumber: receipt === undefined ? null : Number(receipt.blockNumber),
			fee: receipt === undefined ? null : feeOf(receipt),
			explorerLink: explorerLink(hash),
			token: transfer.token,
			amount: formatAmount(transfer.amount),
			recipient: transfer.recipient,
		};
		if (memoId !== undefined) inThisRun.set(memoId, result);
		return result;
	}

	return { send };
}
