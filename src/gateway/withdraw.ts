/**
 * Withdraws the owner's Gateway balance to their own address on Arc. The owner signs a burn intent,
 * and Circle submits the mint: https://developers.circle.com/gateway/howtos/forwarding-service
 * The fee comes out of the Gateway balance on top of the amount.
 *
 * A withdrawal with a reference happens once. The reference's hash is the intent's salt, so a
 * repeat of the same amount has the same transfer spec hash. Gateway refuses a hash it has taken,
 * and its contracts mint each hash once.
 */
import { randomBytes } from 'node:crypto';

import { encodeIsTransferSpecHashUsed } from '../core/abi';
import { sameAddress } from '../core/address';
import { windowStart } from '../core/blocks';
import { bytesToHex } from '../core/bytes';
import { addAmounts, compareAmounts, formatAmount, parseAmount } from '../core/money';
import type { Amount } from '../core/money';
import { EVENTS, ZERO_ADDRESS } from '../core/network';
import type { Network } from '../core/network';
import { attempt, readLogs } from '../core/rpc';
import type { RpcClient, Sleep } from '../core/rpc';
import { memoIdOf } from '../core/send';
import type { Account } from '../core/signer';
import { addressToBytes32, signBurnIntent, transferSpecHash } from './burn-intent';
import type { BurnIntent, TransferSpec } from './burn-intent';
import { GatewayError } from './gateway-client';
import type { GatewayClient, TransferState } from './gateway-client';

/** USDC. Circle's quote on testnet has moved between about 0.025 and 0.12. */
export const DEFAULT_MAX_FEE = '0.15';

const RESEND_DELAY_MS = 2000;
const STATE_POLL_MS = 2000;
const STATE_POLLS = 30;
/** How far back to look for the mint of an earlier withdrawal, to report its hash. */
const MINT_SEARCH_SECONDS = 24 * 3600;
/** Gateway's words when it has already taken a transfer spec, as seen on testnet. */
const ALREADY_USED = /already been used/i;

export interface WithdrawContext {
	readonly gateway: GatewayClient;
	/** Read only when a reference has been used before. */
	readonly client: RpcClient;
	readonly account: Account;
	readonly network: Network;
	/** The address whose earnings these are. */
	readonly receivingAddress: string;
	readonly sleep: Sleep;
}

/** A withdrawal as someone typed it. */
export interface WithdrawalInput {
	readonly amount: unknown;
	/** Empty means the default. */
	readonly maxFee?: unknown;
	/** Undefined for a withdrawal without one. Anything else must not come out empty. */
	readonly reference?: unknown;
}

/** A withdrawal that passed the checks that need no network. */
export interface Withdrawal {
	readonly amount: Amount;
	readonly maxFee: Amount;
	readonly reference: string;
}

export interface WithdrawResult {
	readonly status: 'sent' | 'already withdrawn' | 'unknown';
	/** The mint on Arc, once Circle has submitted it. */
	readonly transactionHash: string | null;
	/** Null when the request got no usable answer, and for an earlier withdrawal. */
	readonly transferId: string | null;
	/** The fee Circle quoted before signing. Null for an earlier withdrawal. */
	readonly quotedFee: string | null;
	/** USDC taken from the Gateway balance on top of the amount. */
	readonly fee: string | null;
	readonly amount: string;
	readonly recipient: string;
	readonly explorerLink: string | null;
	readonly note?: string;
}

function positive(value: unknown, what: string): Amount {
	const parsed = parseAmount(typeof value === 'string' ? value.trim() : value, 6);
	if (parsed.units === BigInt(0)) throw new GatewayError(`The ${what} must be more than 0.`, true);
	return parsed;
}

export function prepareWithdrawal(input: WithdrawalInput): Withdrawal {
	const { maxFee = '' } = input;
	return {
		amount: positive(input.amount, 'amount'),
		maxFee: positive(maxFee === '' ? DEFAULT_MAX_FEE : maxFee, 'maximum fee'),
		reference: referenceOf(input.reference),
	};
}

function referenceOf(value: unknown): string {
	if (value === undefined) return '';
	if (typeof value !== 'string' && typeof value !== 'number') {
		throw new GatewayError('The reference must be text.', true);
	}
	const reference = String(value).trim();
	if (reference === '') {
		throw new GatewayError(
			'The reference is empty, so nothing would stop this withdrawal being made twice. Give it a value, or remove the field to withdraw without one.',
			true,
		);
	}
	return reference;
}

function specFor(context: WithdrawContext, { amount, reference }: Withdrawal): TransferSpec {
	const { network } = context;
	const owner = addressToBytes32(context.account.address);
	return {
		version: 1,
		// The same domain on both sides: out of Gateway, onto the chain it was on.
		sourceDomain: network.cctpDomain,
		destinationDomain: network.cctpDomain,
		sourceContract: addressToBytes32(network.gatewayWallet),
		destinationContract: addressToBytes32(network.gatewayMinter),
		sourceToken: addressToBytes32(network.usdc),
		destinationToken: addressToBytes32(network.usdc),
		sourceDepositor: owner,
		destinationRecipient: owner,
		sourceSigner: owner,
		destinationCaller: addressToBytes32(ZERO_ADDRESS),
		value: amount.units,
		// Without a reference, unlike any other request, so that Gateway can tell two apart.
		salt: reference === '' ? bytesToHex(randomBytes(32)) : memoIdOf(reference),
		hookData: '0x',
	};
}

const explorerLink = (network: Network, hash: string | null) =>
	hash === null ? null : `${network.explorerUrl}/tx/${hash}`;

/** Waits for the mint of a spec hash. False when it does not show, or cannot be read. */
async function isMinted(context: WithdrawContext, hash: string): Promise<boolean> {
	const { client, network, sleep } = context;
	for (let poll = 0; poll < STATE_POLLS; poll += 1) {
		const read = await attempt(() =>
			client.call(network.gatewayMinter, encodeIsTransferSpecHashUsed(hash)),
		);
		// One word of 32 bytes. Anything else is not an answer from the Minter.
		if (read.ok && read.value.length === 66 && BigInt(read.value) !== BigInt(0)) return true;
		await sleep(STATE_POLL_MS);
	}
	return false;
}

/** The transaction that minted a spec hash, or null when it is not found. */
async function findMint(context: WithdrawContext, hash: string): Promise<string | null> {
	const { client, network, sleep } = context;
	const searched = await attempt(async () => {
		const latest = await client.getBlock();
		return readLogs(
			client,
			{
				fromBlock: await windowStart(client, latest, MINT_SEARCH_SECONDS),
				toBlock: latest.number,
				address: network.gatewayMinter,
				topics: [EVENTS.attestationUsed.topic, null, null, hash],
			},
			{ sleep },
		);
	});
	if (!searched.ok) return null;
	const found = searched.value.filter((log) => log.removed !== true).pop();
	return found === undefined ? null : found.transactionHash.toLowerCase();
}

/** Describes the withdrawal Gateway already holds under this reference. It signs nothing. */
async function earlierWithdrawal(
	context: WithdrawContext,
	withdrawal: Withdrawal,
	hash: string,
): Promise<WithdrawResult> {
	const minted = await isMinted(context, hash);
	const transactionHash = minted ? await findMint(context, hash) : null;
	let note: string | undefined;
	if (!minted) {
		note =
			'Gateway already has a withdrawal of this amount with this reference, and its mint is not on Arc yet. Nothing new was signed. If it failed, use another reference.';
	} else if (transactionHash === null) {
		note = 'It was minted, but the transaction was not found in the last 24 hours.';
	}
	return {
		status: minted ? 'already withdrawn' : 'unknown',
		transactionHash,
		transferId: null,
		quotedFee: null,
		fee: null,
		amount: formatAmount(withdrawal.amount),
		recipient: context.account.address,
		explorerLink: explorerLink(context.network, transactionHash),
		...(note === undefined ? {} : { note }),
	};
}

async function isTaken(context: WithdrawContext, hash: string): Promise<boolean> {
	const asked = await attempt(() => context.gateway.knowsTransferSpec(hash));
	if (!asked.ok) {
		throw new GatewayError(
			`Could not check whether this reference was already used: ${(asked.error as Error).message}. Nothing was withdrawn.`,
		);
	}
	return asked.value;
}

/**
 * Submits the signed intent. When there is no answer it sends the same one once more: Gateway
 * cannot pay one intent twice. Returns null when it cannot be known whether Gateway took it.
 */
async function submit(
	context: WithdrawContext,
	intent: BurnIntent,
	signature: string,
): Promise<string | null> {
	const first = await attempt(() => context.gateway.transfer(intent, signature));
	if (first.ok) return first.value;
	if ((first.error as GatewayError).refused) throw first.error;
	await context.sleep(RESEND_DELAY_MS);
	const second = await attempt(() => context.gateway.transfer(intent, signature));
	// A refusal now does not say the first one was not taken.
	return second.ok ? second.value : null;
}

/** Waits for Circle's mint. Returns the last state seen. */
async function follow(context: WithdrawContext, transferId: string) {
	let state: TransferState | undefined;
	for (let poll = 0; poll < STATE_POLLS; poll += 1) {
		await context.sleep(STATE_POLL_MS);
		const read = await attempt(() => context.gateway.transferState(transferId));
		if (!read.ok) continue;
		state = read.value;
		if (state.status !== 'pending') break;
	}
	return state;
}

export async function withdraw(
	context: WithdrawContext,
	withdrawal: Withdrawal,
): Promise<WithdrawResult> {
	const { gateway, account, network, receivingAddress } = context;
	if (!sameAddress(account.address, receivingAddress)) {
		throw new GatewayError(
			`The private key is for ${account.address}, not for the receiving address ${receivingAddress}. Only the receiving address's key can withdraw its Gateway balance.`,
			true,
		);
	}

	const { amount, maxFee, reference } = withdrawal;
	const spec = specFor(context, withdrawal);
	const hash = transferSpecHash(spec);
	// Before the balance check: after an earlier withdrawal the balance may no longer cover one.
	if (reference !== '' && (await isTaken(context, hash))) {
		return earlierWithdrawal(context, withdrawal, hash);
	}

	const estimate = await gateway.estimate(spec);
	const asked = `${formatAmount(amount)} USDC`;
	const quoted = `${formatAmount(estimate.fee)} USDC`;
	if (compareAmounts(amount, estimate.fee) < 0) {
		throw new GatewayError(
			`The fee is ${quoted}, more than the ${asked} to withdraw. Nothing was withdrawn.`,
			true,
		);
	}
	if (compareAmounts(estimate.fee, maxFee) > 0) {
		throw new GatewayError(
			`Circle quotes a fee of ${quoted}, above the maximum fee of ${formatAmount(maxFee)} USDC. Nothing was withdrawn.`,
			true,
		);
	}
	// Gateway asks for the amount and the quoted fee, not the maximum.
	const balance = await gateway.balance(account.address, network.cctpDomain);
	if (compareAmounts(balance, addAmounts(amount, estimate.fee)) < 0) {
		throw new GatewayError(
			`The Gateway balance is ${formatAmount(balance)} USDC. Withdrawing ${asked} needs that plus the fee of ${quoted}. Nothing was withdrawn.`,
			true,
		);
	}

	const intent: BurnIntent = {
		maxBlockHeight: estimate.maxBlockHeight,
		maxFee: maxFee.units,
		spec,
	};
	const sent = await attempt(() => submit(context, intent, signBurnIntent(intent, account)));
	if (!sent.ok) {
		// Another run got there between the check above and this request.
		if (reference !== '' && ALREADY_USED.test((sent.error as Error).message)) {
			return earlierWithdrawal(context, withdrawal, hash);
		}
		throw sent.error;
	}
	const transferId = sent.value;
	const state = transferId === null ? undefined : await follow(context, transferId);

	if (state?.status === 'failed' || state?.status === 'expired') {
		const why = state.failureReason === undefined ? '' : `: ${state.failureReason}`;
		throw new GatewayError(
			`Gateway transfer ${transferId} ${state.status}${why}. Nothing arrived. Gateway returns the amount to the balance once the attestation expires.`,
		);
	}
	const done = state?.status === 'confirmed' || state?.status === 'finalized';
	const transactionHash = state?.transactionHash ?? null;
	return {
		status: done ? 'sent' : 'unknown',
		transactionHash,
		transferId,
		quotedFee: formatAmount(estimate.fee),
		fee: formatAmount(state?.fee ?? estimate.fee),
		amount: formatAmount(amount),
		recipient: account.address,
		explorerLink: explorerLink(network, transactionHash),
	};
}
