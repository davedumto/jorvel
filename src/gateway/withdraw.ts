/**
 * Withdraws the owner's Gateway balance to their own address on Arc. The owner signs a burn intent,
 * and Circle submits the mint: https://developers.circle.com/gateway/howtos/forwarding-service
 * The fee comes out of the Gateway balance on top of the amount.
 */
import { randomBytes } from 'node:crypto';

import { sameAddress } from '../core/address';
import { bytesToHex } from '../core/bytes';
import {
	addAmounts,
	amountFromUnits,
	compareAmounts,
	formatAmount,
	parseAmount,
} from '../core/money';
import type { Amount } from '../core/money';
import { ZERO_ADDRESS } from '../core/network';
import type { Network } from '../core/network';
import { attempt } from '../core/rpc';
import type { Sleep } from '../core/rpc';
import type { Account } from '../core/signer';
import { addressToBytes32, signBurnIntent } from './burn-intent';
import type { BurnIntent, TransferSpec } from './burn-intent';
import { GatewayError } from './gateway-client';
import type { GatewayClient, TransferState } from './gateway-client';

const RESEND_DELAY_MS = 2000;
const STATE_POLL_MS = 2000;
const STATE_POLLS = 30;

export interface WithdrawContext {
	readonly gateway: GatewayClient;
	readonly account: Account;
	readonly network: Network;
	/** The address whose earnings these are. */
	readonly receivingAddress: string;
	readonly sleep: Sleep;
}

export interface WithdrawResult {
	readonly status: 'sent' | 'unknown';
	/** The mint on Arc, once Circle has submitted it. */
	readonly transactionHash: string | null;
	/** Null when the request got no usable answer. */
	readonly transferId: string | null;
	/** USDC taken from the Gateway balance on top of the amount. */
	readonly fee: string;
	readonly amount: string;
	readonly recipient: string;
	readonly explorerLink: string | null;
}

export function prepareWithdrawal(amount: unknown): Amount {
	const parsed = parseAmount(typeof amount === 'string' ? amount.trim() : amount, 6);
	if (parsed.units === BigInt(0)) throw new GatewayError('The amount must be more than 0.', true);
	return parsed;
}

function specFor(context: WithdrawContext, amount: Amount): TransferSpec {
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
		// Makes this request unlike any other, so that Gateway can tell a repeat from a second one.
		salt: bytesToHex(randomBytes(32)),
		hookData: '0x',
	};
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

export async function withdraw(context: WithdrawContext, amount: Amount): Promise<WithdrawResult> {
	const { gateway, account, network, receivingAddress } = context;
	if (!sameAddress(account.address, receivingAddress)) {
		throw new GatewayError(
			`The private key is for ${account.address}, not for the receiving address ${receivingAddress}. Only the receiving address's key can withdraw its Gateway balance.`,
			true,
		);
	}

	const spec = specFor(context, amount);
	const estimate = await gateway.estimate(spec);
	const asked = `${formatAmount(amount)} USDC`;
	if (compareAmounts(amount, estimate.fee) < 0) {
		throw new GatewayError(
			`The fee is ${formatAmount(estimate.fee)} USDC, more than the ${asked} to withdraw. Nothing was withdrawn.`,
			true,
		);
	}
	const balance = await gateway.balance(account.address, network.cctpDomain);
	const maxFee = amountFromUnits(estimate.maxFee, 6);
	if (compareAmounts(balance, addAmounts(amount, maxFee)) < 0) {
		throw new GatewayError(
			`The Gateway balance is ${formatAmount(balance)} USDC. Withdrawing ${asked} needs that plus a fee of up to ${formatAmount(maxFee)} USDC. Nothing was withdrawn.`,
			true,
		);
	}

	const intent: BurnIntent = {
		maxBlockHeight: estimate.maxBlockHeight,
		maxFee: estimate.maxFee,
		spec,
	};
	const transferId = await submit(context, intent, signBurnIntent(intent, account));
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
		fee: formatAmount(state?.fee ?? estimate.fee),
		amount: formatAmount(amount),
		recipient: account.address,
		explorerLink: transactionHash === null ? null : `${network.explorerUrl}/tx/${transactionHash}`,
	};
}
