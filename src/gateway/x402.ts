/**
 * The x402 version 2 messages of Circle Gateway Nanopayments: what the 402 asks for, what the
 * payer sends back and what the replies carry. No I/O, and nothing from n8n.
 * https://developers.circle.com/gateway/nanopayments
 */
import { sameAddress } from '../core/address';
import { parseAmount } from '../core/money';
import type { Amount } from '../core/money';
import type { Network } from '../core/network';

export const X402_VERSION = 2;
/** Marks a payment option as one that Gateway settles. */
export const GATEWAY_SCHEME_NAME = 'GatewayWalletBatched';
/** Gateway refuses an authorization that expires sooner than this: its `minValiditySeconds`. */
export const MIN_VALIDITY_SECONDS = 7 * 24 * 60 * 60;
/** How long the payer is asked to sign for. Circle's seller SDK asks for the same. */
export const MAX_TIMEOUT_SECONDS = MIN_VALIDITY_SECONDS + 100;

export interface PaymentRequirements {
	readonly scheme: 'exact';
	/** CAIP-2, such as eip155:5042002. */
	readonly network: string;
	readonly asset: string;
	/** Base units, as a decimal string. */
	readonly amount: string;
	readonly payTo: string;
	readonly maxTimeoutSeconds: number;
	readonly extra: {
		readonly name: string;
		readonly version: '1';
		readonly verifyingContract: string;
	};
}

/** What the payment is for. */
export interface Resource {
	readonly url: string;
	readonly description: string;
	readonly mimeType: 'application/json';
}

/** An EIP-3009 TransferWithAuthorization, as the payer signed it. */
export interface Authorization {
	readonly from: string;
	readonly to: string;
	readonly value: string;
	readonly validAfter: string;
	readonly validBefore: string;
	readonly nonce: string;
}

/** The only two things taken from the payer. */
export interface SignedPayment {
	readonly authorization: Authorization;
	readonly signature: string;
}

export interface PaymentPayload {
	readonly x402Version: number;
	readonly resource: Resource;
	readonly accepted: PaymentRequirements;
	readonly payload: SignedPayment;
}

/** A price in USDC, at least one base unit: 0.000001. */
export function parsePrice(value: unknown): Amount {
	const price = parseAmount(String(value ?? '').trim(), 6);
	if (price.units === BigInt(0)) throw new Error('The price must be at least 0.000001 USDC.');
	return price;
}

export function paymentRequirements(
	network: Network,
	price: Amount,
	payTo: string,
): PaymentRequirements {
	return {
		scheme: 'exact',
		network: network.networkId,
		asset: network.usdc,
		amount: price.units.toString(),
		payTo,
		maxTimeoutSeconds: MAX_TIMEOUT_SECONDS,
		extra: {
			name: GATEWAY_SCHEME_NAME,
			version: '1',
			verifyingContract: network.gatewayWallet,
		},
	};
}

/** The body of a 402, and what its PAYMENT-REQUIRED header encodes. */
export function paymentRequired(
	requirements: PaymentRequirements,
	resource: Resource,
	error?: string,
) {
	return {
		x402Version: X402_VERSION,
		...(error === undefined ? {} : { error }),
		resource,
		accepts: [requirements],
	};
}

export function encodeHeader(value: unknown): string {
	return Buffer.from(JSON.stringify(value), 'utf8').toString('base64');
}

function decodeHeader(header: string): unknown {
	try {
		return JSON.parse(Buffer.from(header, 'base64').toString('utf8'));
	} catch {
		return undefined;
	}
}

const FIELDS: ReadonlyArray<readonly [keyof Authorization, RegExp]> = [
	['from', /^0x[0-9a-fA-F]{40}$/],
	['to', /^0x[0-9a-fA-F]{40}$/],
	['value', /^\d{1,78}$/],
	['validAfter', /^\d{1,78}$/],
	['validBefore', /^\d{1,78}$/],
	['nonce', /^0x[0-9a-fA-F]{64}$/],
];
const SIGNATURE = /^0x([0-9a-fA-F]{2})+$/;

/**
 * Reads a PAYMENT-SIGNATURE header. Everything but the authorization and its signature is dropped,
 * the payer's own idea of the price and the recipient included.
 */
export function readPayment(header: string): SignedPayment | { readonly problem: string } {
	const decoded = decodeHeader(header) as
		| { x402Version?: unknown; payload?: { authorization?: unknown; signature?: unknown } }
		| null
		| undefined;
	if (typeof decoded !== 'object' || decoded === null) {
		return { problem: 'The PAYMENT-SIGNATURE header is not base64-encoded JSON.' };
	}
	if (decoded.x402Version !== X402_VERSION) {
		return { problem: `The payment must use x402 version ${X402_VERSION}.` };
	}
	const given = decoded.payload?.authorization as Record<string, unknown> | null | undefined;
	const signature = decoded.payload?.signature;
	if (typeof given !== 'object' || given === null) {
		return { problem: 'The payment has no authorization.' };
	}
	const authorization: Record<string, string> = {};
	for (const [field, format] of FIELDS) {
		const value = given[field];
		if (typeof value !== 'string' || !format.test(value)) {
			return { problem: `The authorization's "${field}" is missing or malformed.` };
		}
		authorization[field] = value;
	}
	if (typeof signature !== 'string' || !SIGNATURE.test(signature)) {
		return { problem: 'The payment has no signature.' };
	}
	return { authorization: authorization as unknown as Authorization, signature };
}

/**
 * Why this authorization cannot pay for these requirements, as one of Gateway's own reason codes,
 * or undefined when it can. `now` is in seconds.
 */
export function requirementsProblem(
	authorization: Authorization,
	requirements: PaymentRequirements,
	now: number,
): string | undefined {
	if (!sameAddress(authorization.to, requirements.payTo)) return 'address_mismatch';
	if (BigInt(authorization.value) !== BigInt(requirements.amount)) return 'amount_mismatch';
	if (BigInt(authorization.validBefore) < BigInt(Math.floor(now) + MIN_VALIDITY_SECONDS)) {
		return 'authorization_validity_too_short';
	}
	return undefined;
}
