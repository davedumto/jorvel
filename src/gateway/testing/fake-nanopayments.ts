/**
 * A scripted Circle Gateway Nanopayments API for tests, which fails on demand, and the payer that
 * talks to it. It checks signatures with viem, not with this package's own code.
 */
import { recoverTypedDataAddress } from 'viem';
import { privateKeyToAccount } from 'viem/accounts';
import type { HttpRequest, HttpTransport } from '../gateway-client';
import type { PaymentPayload, PaymentRequirements, Resource } from '../x402';

/** What happens to the next settle request. */
export type SettleBehaviour =
	| 'accept'
	/** No answer, and nothing charged. */
	| 'lost'
	/** Charged, but no answer. */
	| 'accept-without-answer'
	/** Gateway says it could not tell what happened. */
	| 'unexpected'
	/** Answered as a success, but with no transfer ID. */
	| 'success-without-id'
	| { readonly reject: string }
	| { readonly status: number; readonly message: string };

/** What happens to the next lookup. */
export type LookupBehaviour =
	| 'answer'
	| 'lost'
	| { readonly status: number; readonly message: string }
	| { readonly body: unknown };

export interface FakeTransfer {
	id: string;
	status: string;
	fromAddress: string;
	toAddress: string;
	amount: string;
	nonce: string;
	sendingNetwork: string;
}

const TYPES = {
	TransferWithAuthorization: [
		{ name: 'from', type: 'address' },
		{ name: 'to', type: 'address' },
		{ name: 'value', type: 'uint256' },
		{ name: 'validAfter', type: 'uint256' },
		{ name: 'validBefore', type: 'uint256' },
		{ name: 'nonce', type: 'bytes32' },
	],
} as const;

const SEVEN_DAYS = 7 * 24 * 60 * 60;

function typedData(
	requirements: PaymentRequirements,
	authorization: PaymentPayload['payload']['authorization'],
) {
	return {
		domain: {
			name: requirements.extra.name,
			version: requirements.extra.version,
			chainId: Number(requirements.network.split(':')[1]),
			verifyingContract: requirements.extra.verifyingContract as `0x${string}`,
		},
		types: TYPES,
		primaryType: 'TransferWithAuthorization' as const,
		message: {
			from: authorization.from as `0x${string}`,
			to: authorization.to as `0x${string}`,
			value: BigInt(authorization.value),
			validAfter: BigInt(authorization.validAfter),
			validBefore: BigInt(authorization.validBefore),
			nonce: authorization.nonce as `0x${string}`,
		},
	};
}

export class FakeNanopayments {
	readonly transfers: FakeTransfer[] = [];
	/** Behaviours for the next requests, in order. Once empty, settle accepts and lookup answers. */
	settles: SettleBehaviour[] = [];
	lookups: LookupBehaviour[] = [];
	/** The bodies of the settle requests. */
	readonly settled: Array<{
		paymentPayload: PaymentPayload;
		paymentRequirements: PaymentRequirements;
	}> = [];
	readonly requests: string[] = [];
	/** The payer's Gateway balance, in base units. */
	balance = BigInt(1_000_000_000);

	constructor(private readonly now: () => number = () => Date.now() / 1000) {}

	readonly transport: HttpTransport = async (request: HttpRequest) => {
		const url = new URL(request.url);
		this.requests.push(`${request.method} ${url.pathname}`);
		if (url.pathname === '/v1/x402/transfers') return this.lookUp(url.searchParams);
		if (url.pathname === '/v1/x402/settle') return await this.settle(request.body as never);
		return { status: 404, body: { message: 'Not found' } };
	};

	private lookUp(query: URLSearchParams) {
		const behaviour = this.lookups.shift() ?? 'answer';
		if (behaviour === 'lost') throw new Error('socket hang up');
		if (behaviour !== 'answer') {
			if ('body' in behaviour) return { status: 200, body: behaviour.body };
			return { status: behaviour.status, body: { message: behaviour.message } };
		}
		const same = (a: string, b: string | null) => a.toLowerCase() === b?.toLowerCase();
		return {
			status: 200,
			body: {
				transfers: this.transfers.filter(
					(transfer) =>
						same(transfer.fromAddress, query.get('from')) &&
						same(transfer.nonce, query.get('nonce')),
				),
			},
		};
	}

	private async settle(body: {
		paymentPayload: PaymentPayload;
		paymentRequirements: PaymentRequirements;
	}) {
		this.settled.push(body);
		const behaviour = this.settles.shift() ?? 'accept';
		if (behaviour === 'lost') throw new Error('timeout of 15000ms exceeded');
		if (behaviour === 'unexpected') {
			return { status: 200, body: { success: false, errorReason: 'unexpected_error' } };
		}
		if (behaviour === 'success-without-id') return { status: 200, body: { success: true } };
		if (typeof behaviour === 'object') {
			if ('reject' in behaviour) {
				return { status: 200, body: { success: false, errorReason: behaviour.reject } };
			}
			return { status: behaviour.status, body: { message: behaviour.message } };
		}

		const answer = await this.charge(body.paymentPayload, body.paymentRequirements);
		if (behaviour === 'accept-without-answer') throw new Error('timeout of 15000ms exceeded');
		return { status: 200, body: answer };
	}

	/** Gateway's own checks, in the reason codes of its API spec. */
	private async charge(payload: PaymentPayload, requirements: PaymentRequirements) {
		const { authorization, signature } = payload.payload;
		const reject = (errorReason: string) => ({ success: false, errorReason });
		if (payload.resource?.url === undefined) return reject('invalid_payload');
		const signer = await recoverTypedDataAddress({
			...typedData(requirements, authorization),
			signature: signature as `0x${string}`,
		});
		if (signer.toLowerCase() !== authorization.from.toLowerCase()) {
			return reject('invalid_signature');
		}
		if (authorization.to.toLowerCase() !== requirements.payTo.toLowerCase()) {
			return reject('address_mismatch');
		}
		if (authorization.value !== requirements.amount) return reject('amount_mismatch');
		if (Number(authorization.validBefore) < this.now() + SEVEN_DAYS - 5) {
			return reject('authorization_validity_too_short');
		}
		const used = this.transfers.some(
			(transfer) =>
				transfer.fromAddress.toLowerCase() === authorization.from.toLowerCase() &&
				transfer.nonce.toLowerCase() === authorization.nonce.toLowerCase(),
		);
		if (used) return reject('nonce_already_used');
		if (BigInt(authorization.value) > this.balance) return reject('insufficient_balance');
		this.balance -= BigInt(authorization.value);
		const id = `00000000-0000-4000-8000-${String(this.transfers.length + 1).padStart(12, '0')}`;
		this.transfers.push({
			id,
			status: 'received',
			fromAddress: authorization.from.toLowerCase(),
			toAddress: authorization.to.toLowerCase(),
			amount: authorization.value,
			nonce: authorization.nonce,
			sendingNetwork: requirements.network,
		});
		return { success: true, transaction: id, payer: authorization.from };
	}
}

export interface PaymentChanges {
	readonly to?: string;
	readonly value?: string;
	/** Seconds from now until the authorization expires. */
	readonly validFor?: number;
	/** 32 bytes of hex. Random by default. */
	readonly nonce?: string;
	/** What the payer says it is paying for. */
	readonly resource?: Resource;
	readonly accepted?: Partial<PaymentRequirements>;
}

let nonces = 0;

/** A payer, as Circle's buyer client behaves: it signs what the 402 asked for. */
export function payer(privateKey: `0x${string}`, now: () => number = () => Date.now() / 1000) {
	const account = privateKeyToAccount(privateKey);
	return {
		address: account.address,
		/** The PAYMENT-SIGNATURE header for these requirements. */
		async sign(
			requirements: PaymentRequirements,
			resource: Resource,
			changes: PaymentChanges = {},
		): Promise<string> {
			nonces += 1;
			const seconds = Math.floor(now());
			const authorization = {
				from: account.address,
				to: changes.to ?? requirements.payTo,
				value: changes.value ?? requirements.amount,
				validAfter: String(seconds - 600),
				validBefore: String(seconds + (changes.validFor ?? requirements.maxTimeoutSeconds)),
				nonce: changes.nonce ?? `0x${nonces.toString(16).padStart(64, '0')}`,
			};
			const signature = await account.signTypedData(typedData(requirements, authorization));
			return Buffer.from(
				JSON.stringify({
					x402Version: 2,
					payload: { authorization, signature },
					resource: changes.resource ?? resource,
					accepted: { ...requirements, ...changes.accepted },
				}),
			).toString('base64');
		},
	};
}
