/**
 * The x402 version 2 messages of Circle Gateway Nanopayments: what the 402 asks for, what the
 * payer sends back and what the replies carry. No I/O, and nothing from n8n.
 * https://developers.circle.com/gateway/nanopayments
 */
import { sameAddress } from '../core/address';
import { hexToBytes, uintWord } from '../core/bytes';
import { addressWord, hashText, structHash, typedDataDigest } from '../core/eip712';
import { parseAmount } from '../core/money';
import type { Amount } from '../core/money';
import type { Network } from '../core/network';
import { recoverAddress } from '../core/signer';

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

/** The only two things taken from the payer that go on to Gateway. */
export interface SignedPayment {
	readonly authorization: Authorization;
	readonly signature: string;
}

/** A payment as it arrived. The network and the asset are only checked, never passed on. */
export interface ReadPayment {
	readonly signed: SignedPayment;
	readonly network: string;
	readonly asset: string;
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
 * Reads a PAYMENT-SIGNATURE header. Only the authorization and its signature are kept to be sent
 * on: the payer's own idea of the resource and the price is dropped.
 */
export function readPayment(header: string): ReadPayment | { readonly problem: string } {
	const decoded = decodeHeader(header) as
		| {
				x402Version?: unknown;
				accepted?: { network?: unknown; asset?: unknown };
				payload?: { authorization?: unknown; signature?: unknown };
		  }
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
	const network = decoded.accepted?.network;
	const asset = decoded.accepted?.asset;
	if (typeof network !== 'string' || typeof asset !== 'string') {
		return { problem: 'The payment does not say which network and asset it accepted.' };
	}
	return {
		signed: { authorization: authorization as unknown as Authorization, signature },
		network,
		asset,
	};
}

const DOMAIN_TYPE =
	'EIP712Domain(string name,string version,uint256 chainId,address verifyingContract)';
const AUTHORIZATION_TYPE =
	'TransferWithAuthorization(address from,address to,uint256 value,uint256 validAfter,uint256 validBefore,bytes32 nonce)';
/** One past the largest number a uint256 holds. */
const UINT256_END = BigInt(`0x1${'0'.repeat(64)}`);

/** What the payer's key signs: an EIP-3009 authorization, in the domain the 402 named. */
function authorizationDigest(
	authorization: Authorization,
	{ network, extra }: PaymentRequirements,
): Uint8Array {
	const domain = structHash(
		DOMAIN_TYPE,
		hashText(extra.name),
		hashText(extra.version),
		uintWord(BigInt(network.slice(network.indexOf(':') + 1))),
		addressWord(extra.verifyingContract),
	);
	const message = structHash(
		AUTHORIZATION_TYPE,
		addressWord(authorization.from),
		addressWord(authorization.to),
		uintWord(BigInt(authorization.value)),
		uintWord(BigInt(authorization.validAfter)),
		uintWord(BigInt(authorization.validBefore)),
		hexToBytes(authorization.nonce),
	);
	return typedDataDigest(domain, message);
}

/**
 * Why this payment cannot be one for these requirements, as one of Gateway's own reason codes, or
 * undefined when it can. Everything here is decided without asking anyone, so that a request that
 * was never signed for this price costs no call to Circle.
 */
export function paymentProblem(
	{ signed, network, asset }: ReadPayment,
	requirements: PaymentRequirements,
): string | undefined {
	const { authorization, signature } = signed;
	if (network !== requirements.network) return 'unsupported_network';
	if (!sameAddress(asset, requirements.asset)) return 'unsupported_asset';
	if (!sameAddress(authorization.to, requirements.payTo)) return 'address_mismatch';
	const { value, validAfter, validBefore } = authorization;
	if ([value, validAfter, validBefore].some((number) => BigInt(number) >= UINT256_END)) {
		return 'invalid_payload';
	}
	const signer = recoverAddress(authorizationDigest(authorization, requirements), signature);
	if (signer === undefined || !sameAddress(signer, authorization.from)) return 'invalid_signature';
	// Last, so that this reason means a correctly signed payment at another price: one that may
	// have been charged before the price changed.
	if (BigInt(value) !== BigInt(requirements.amount)) return 'amount_mismatch';
	return undefined;
}

/**
 * Whether the authorization lasts long enough to be charged. Apart from the other checks, because
 * one that was used already must be called used, however old it has grown. `now` is in seconds.
 */
export function lifetimeProblem(authorization: Authorization, now: number): string | undefined {
	if (BigInt(authorization.validBefore) < BigInt(Math.floor(now) + MIN_VALIDITY_SECONDS)) {
		return 'authorization_validity_too_short';
	}
	return undefined;
}
