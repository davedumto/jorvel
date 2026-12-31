/**
 * Circle Gateway's HTTP API: balances, fee estimates and transfers. None of it needs an API key.
 * API reference: https://developers.circle.com/openapi/gateway.yaml
 * It does no I/O of its own and imports nothing from n8n: the caller injects the request function.
 */
import { sameAddress } from '../core/address';
import { parseAmount } from '../core/money';
import type { Amount } from '../core/money';
import { attempt } from '../core/rpc';
import type { BurnIntent, TransferSpec } from './burn-intent';
import type { PaymentPayload, PaymentRequirements } from './x402';

export interface HttpRequest {
	readonly method: 'GET' | 'POST';
	readonly url: string;
	readonly body?: unknown;
}

export interface HttpResponse {
	readonly status: number;
	/** Parsed JSON body. */
	readonly body: unknown;
}

/** It must resolve on every HTTP status, and throw on a timeout or a broken connection. */
export type HttpTransport = (request: HttpRequest) => Promise<HttpResponse>;

export class GatewayError extends Error {
	constructor(
		message: string,
		/** True when Gateway certainly did not act on the request: it answered with a 4xx. */
		readonly refused: boolean = false,
		/** The HTTP status, when Gateway answered. */
		readonly status?: number,
	) {
		super(message);
		this.name = 'GatewayError';
	}
}

export interface Estimate {
	/** The last block of the source chain at which the signed intent is valid. */
	readonly maxBlockHeight: bigint;
	/** The most Gateway may take, in base units. */
	readonly maxFee: bigint;
	/** What Gateway expects to take. */
	readonly fee: Amount;
}

export interface TransferState {
	readonly status: 'pending' | 'confirmed' | 'finalized' | 'failed' | 'expired';
	/** The mint on the destination chain. */
	readonly transactionHash?: string;
	readonly failureReason?: string;
	readonly fee?: Amount;
}

/** A Nanopayments transfer: one signed authorization that Gateway has taken. */
export interface PaymentTransfer {
	readonly id: string;
	/** received, batched, confirmed, completed or failed. */
	readonly status: string;
	readonly from: string;
	readonly to: string;
	/** Base units. */
	readonly amount: bigint;
	readonly nonce: string;
	/** CAIP-2 network the payer signed for. */
	readonly network: string;
}

export type Settlement =
	| { readonly success: true; readonly transferId: string }
	| { readonly success: false; readonly reason: string };

export interface GatewayClient {
	/** The transfers Gateway holds for this payer and nonce. A nonce alone is not unique. */
	findPayments(from: string, nonce: string): Promise<PaymentTransfer[]>;
	/** Charges a signed authorization. Gateway never charges one twice. */
	settle(paymentPayload: PaymentPayload, requirements: PaymentRequirements): Promise<Settlement>;
	/** The USDC available to withdraw, on one domain. */
	balance(depositor: string, domain: number): Promise<Amount>;
	/** With Circle submitting the mint, so that the owner needs no gas. */
	estimate(spec: TransferSpec): Promise<Estimate>;
	/** Returns the transfer ID. */
	transfer(intent: BurnIntent, signature: string): Promise<string>;
	transferState(transferId: string): Promise<TransferState>;
	/** Whether Gateway has taken a transfer with this spec hash, minted or not. */
	knowsTransferSpec(transferSpecHash: string): Promise<boolean>;
}

const STATES = ['pending', 'confirmed', 'finalized', 'failed', 'expired'] as const;
const FORWARD = 'enableForwarder=true';

function object(value: unknown, what: string): Record<string, unknown> {
	if (typeof value !== 'object' || value === null || Array.isArray(value)) {
		throw new GatewayError(`Gateway's answer has no ${what}.`);
	}
	return value as Record<string, unknown>;
}

function first(value: unknown, what: string): Record<string, unknown> {
	if (!Array.isArray(value)) throw new GatewayError(`Gateway's answer has no ${what}.`);
	return object(value[0], what);
}

function text(value: unknown, what: string): string {
	if (typeof value !== 'string' || value === '') {
		throw new GatewayError(`Gateway's answer has no ${what}.`);
	}
	return value;
}

function units(value: unknown, what: string): bigint {
	const digits = text(value, what);
	if (!/^\d+$/.test(digits))
		throw new GatewayError(`Gateway's ${what} is not a number: ${digits}.`);
	return BigInt(digits);
}

/** JSON has no bigint, so the amounts go as decimal strings. */
function withStrings(intent: { [key: string]: unknown }): Record<string, unknown> {
	return Object.fromEntries(
		Object.entries(intent).map(([key, value]) => {
			if (typeof value === 'bigint') return [key, value.toString()];
			if (typeof value === 'object' && value !== null) {
				return [key, withStrings(value as { [key: string]: unknown })];
			}
			return [key, value];
		}),
	);
}

export function createGatewayClient(baseUrl: string, transport: HttpTransport): GatewayClient {
	async function request(method: HttpRequest['method'], path: string, body?: unknown) {
		const sent = await attempt(() => transport({ method, url: `${baseUrl}${path}`, body }));
		if (!sent.ok) {
			throw new GatewayError(`Gateway did not answer: ${(sent.error as Error).message}`);
		}
		const { status, body: answer } = sent.value;
		if (status < 200 || status >= 300) {
			const message = (answer as { message?: unknown } | null | undefined)?.message;
			throw new GatewayError(
				`Gateway answered HTTP ${status}${typeof message === 'string' ? `: ${message}` : ''}`,
				status >= 400 && status < 500,
				status,
			);
		}
		return answer;
	}

	return {
		async findPayments(from, nonce) {
			const query = `from=${encodeURIComponent(from)}&nonce=${encodeURIComponent(nonce)}`;
			const answer = object(await request('GET', `/v1/x402/transfers?${query}`), 'transfers');
			if (!Array.isArray(answer.transfers)) {
				throw new GatewayError("Gateway's answer has no transfers.");
			}
			return answer.transfers
				.map((entry) => {
					const transfer = object(entry, 'transfer');
					return {
						id: text(transfer.id, 'transfer id'),
						status: text(transfer.status, 'transfer status'),
						from: text(transfer.fromAddress, 'fromAddress'),
						to: text(transfer.toAddress, 'toAddress'),
						amount: units(transfer.amount, 'amount'),
						nonce: text(transfer.nonce, 'nonce'),
						network: text(transfer.sendingNetwork, 'sendingNetwork'),
					};
				})
				.filter(
					// Never trust the query alone: an ignored filter would match someone else's payment.
					(transfer) =>
						sameAddress(transfer.from, from) &&
						// Hex, which Gateway writes in either case.
						transfer.nonce.toLowerCase() === nonce.toLowerCase(),
				);
		},

		async settle(paymentPayload, requirements) {
			const sent = await attempt(() =>
				request('POST', '/v1/x402/settle', {
					paymentPayload,
					paymentRequirements: requirements,
				}),
			);
			if (!sent.ok) {
				const error = sent.error as GatewayError;
				// A body Gateway will not read is a rejection too. Anything else is no answer.
				if (error.status === 400) return { success: false, reason: error.message };
				throw error;
			}
			const answer = object(sent.value, 'settlement');
			if (answer.success === true) {
				return { success: true, transferId: text(answer.transaction, 'transaction') };
			}
			if (answer.success !== false) throw new GatewayError("Gateway's answer has no success.");
			const reason = text(answer.errorReason, 'errorReason');
			// Gateway could not say what happened, which is not a refusal.
			if (reason === 'unexpected_error') throw new GatewayError(`Gateway answered ${reason}.`);
			return { success: false, reason };
		},

		async knowsTransferSpec(transferSpecHash) {
			const found = await attempt(() => request('GET', `/v1/transferSpec/${transferSpecHash}`));
			if (found.ok) {
				object(found.value, 'transfer spec');
				return true;
			}
			if ((found.error as GatewayError).status === 404) return false;
			throw found.error;
		},

		async balance(depositor, domain) {
			const answer = object(
				await request('POST', '/v1/balances', {
					token: 'USDC',
					sources: [{ domain, depositor }],
				}),
				'balances',
			);
			const entry = first(answer.balances, 'balance');
			return parseAmount(entry.balance, 6);
		},

		async estimate(spec) {
			const answer = object(
				await request('POST', `/v1/estimate?${FORWARD}`, [
					{ spec: withStrings(spec as unknown as { [key: string]: unknown }) },
				]),
				'estimate',
			);
			const intent = object(first(answer.body, 'burn intent').burnIntent, 'burn intent');
			const fees = object(answer.fees, 'fees');
			return {
				maxBlockHeight: units(intent.maxBlockHeight, 'maxBlockHeight'),
				maxFee: units(intent.maxFee, 'maxFee'),
				fee: parseAmount(fees.total, 6),
			};
		},

		async transfer(intent, signature) {
			const answer = object(
				await request('POST', `/v1/transfer?${FORWARD}`, [
					{
						burnIntent: withStrings(intent as unknown as { [key: string]: unknown }),
						signature,
					},
				]),
				'transfer',
			);
			return text(answer.transferId, 'transferId');
		},

		async transferState(transferId) {
			const answer = object(
				await request('GET', `/v1/transfer/${encodeURIComponent(transferId)}`),
				'transfer',
			);
			const status = STATES.find((state) => state === answer.status);
			if (status === undefined) {
				throw new GatewayError(`Unknown transfer status: ${JSON.stringify(answer.status)}.`);
			}
			const details = answer.forwardingDetails as { failureReason?: unknown } | undefined;
			const total = (answer.fees as { total?: unknown } | undefined)?.total;
			return {
				status,
				...(typeof answer.transactionHash === 'string'
					? { transactionHash: answer.transactionHash }
					: {}),
				...(typeof details?.failureReason === 'string'
					? { failureReason: details.failureReason }
					: {}),
				...(typeof total === 'string' ? { fee: parseAmount(total, 6) } : {}),
			};
		},
	};
}
