/**
 * Takes one Pay-to-Run payment. Circle is the record of what was paid: nothing is saved here.
 * The workflow runs only on the outcome "paid". A payment that was not signed for this price is
 * turned away before Circle hears of it. No I/O of its own, and nothing from n8n.
 */
import { sameAddress } from '../core/address';
import { attempt } from '../core/rpc';
import type { GatewayClient, GatewayError, PaymentTransfer } from './gateway-client';
import { lifetimeProblem, paymentProblem, X402_VERSION } from './x402';
import type {
	PaymentPayload,
	PaymentRequirements,
	ReadPayment,
	Resource,
	SignedPayment,
} from './x402';

/** The statuses in which the payer's funds are committed. Any other value is not evidence. */
const PAID_STATUSES = ['received', 'batched', 'confirmed', 'completed'];

export type PaymentOutcome =
	/** Charged now, by this request: run the workflow. */
	| { readonly kind: 'paid'; readonly transferId: string }
	/** Circle already had the signature before this request could charge it. */
	| { readonly kind: 'used'; readonly transferId: string; readonly status: string }
	/**
	 * Not charged by this request. The payer may sign again, unless "mayBeCharged": the payment is
	 * correctly signed for another price, and Circle was not asked whether it was taken at that one.
	 */
	| { readonly kind: 'refused'; readonly reason: string; readonly mayBeCharged?: true }
	/** Another request is working on this signature right now. Nothing was done here. */
	| { readonly kind: 'in progress' }
	/**
	 * Circle could not be asked, or would not act just now, and this request charged nothing. The
	 * same signature is safe to send again.
	 */
	| { readonly kind: 'try again'; readonly problem: string }
	/** It may have been charged. The payer must not sign another payment. */
	| { readonly kind: 'unclear'; readonly problem: string };

export interface PaymentContext {
	readonly gateway: GatewayClient;
	/** Built from the node's settings alone. */
	readonly requirements: PaymentRequirements;
	readonly resource: Resource;
	/** Seconds since 1970. */
	readonly now: number;
}

function reasonOf(error: unknown): string {
	return (error as Error).message;
}

/** Whether Gateway may have acted on a request that got this error. A 4xx says it did not. */
function mayHaveActed(error: unknown): boolean {
	return (error as GatewayError).refused !== true;
}

const TOO_MANY_REQUESTS = 429;

/**
 * The signatures this process is working on. Circle cannot tell two requests with one signature
 * apart, so a request whose settle got no answer could take the other's charge for its own. Both
 * would run the workflow. Requests in other n8n processes are not seen here.
 */
const inProgress = new Set<string>();

export async function takePayment(
	context: PaymentContext,
	read: ReadPayment,
): Promise<PaymentOutcome> {
	// Before the signature is marked as taken: a forged request must not hold up its payer.
	const wrong = paymentProblem(read, context.requirements);
	if (wrong === 'amount_mismatch') return { kind: 'refused', reason: wrong, mayBeCharged: true };
	if (wrong !== undefined) return { kind: 'refused', reason: wrong };

	const payment = read.signed;
	const { from, nonce } = payment.authorization;
	const signature = `${context.requirements.network} ${from} ${nonce}`.toLowerCase();
	if (inProgress.has(signature)) return { kind: 'in progress' };
	inProgress.add(signature);
	try {
		return await takeAlone(context, payment);
	} finally {
		inProgress.delete(signature);
	}
}

async function takeAlone(context: PaymentContext, payment: SignedPayment): Promise<PaymentOutcome> {
	const { gateway, requirements, resource } = context;
	const { authorization } = payment;
	const payload: PaymentPayload = {
		x402Version: X402_VERSION,
		resource,
		accepted: requirements,
		payload: payment,
	};

	const lookUp = () =>
		attempt(async () => {
			const found = await gateway.findPayments(authorization.from, authorization.nonce);
			// The same nonce signed for another chain is another authorization.
			return found.filter((transfer) => transfer.network === requirements.network);
		});
	const settle = () => attempt(() => gateway.settle(payload, requirements));
	const used = ({ id, status }: PaymentTransfer): PaymentOutcome => ({
		kind: 'used',
		transferId: id,
		status,
	});

	// An earlier request may have used this signature. It never runs the workflow again.
	const before = await lookUp();
	if (!before.ok) return { kind: 'try again', problem: reasonOf(before.error) };
	if (before.value.length > 0) return used(before.value[0]);

	// After the lookup, so that an old signature that was used is not asked for again.
	const expiring = lifetimeProblem(authorization, context.now);
	if (expiring !== undefined) return { kind: 'refused', reason: expiring };

	const first = await settle();
	if (first.ok) {
		if (first.value.success) return { kind: 'paid', transferId: first.value.transferId };
		const refused = first.value.reason;
		const after = await lookUp();
		if (!after.ok) {
			const problem = `Gateway refused it (${refused}), and the lookup failed: ${reasonOf(after.error)}`;
			const limited = (after.error as GatewayError).status === TOO_MANY_REQUESTS;
			return { kind: limited ? 'try again' : 'unclear', problem };
		}
		if (after.value.length > 0) return used(after.value[0]);
		// A nonce called used, with no record of it: asking for a new signature could charge twice.
		if (refused === 'nonce_already_used') {
			return { kind: 'unclear', problem: 'Gateway says the nonce was used but shows no record.' };
		}
		return { kind: 'refused', reason: refused };
	}

	// No clear answer. Send the same signature again: Gateway never charges one twice.
	const second = await settle();
	// Exactly one of the two is set: why Gateway refused it, or why it gave no clear answer.
	let refusal: string | undefined;
	let failure: unknown;
	if (!second.ok) failure = second.error;
	else if (second.value.success) return { kind: 'paid', transferId: second.value.transferId };
	else refusal = second.value.reason;
	// Whether either request may have been taken. A 4xx, such as a rate limit, says it was not.
	const sentIt = mayHaveActed(first.error) || (refusal === undefined && mayHaveActed(failure));
	const after = await lookUp();
	if (!after.ok) {
		return { kind: sentIt ? 'unclear' : 'try again', problem: reasonOf(after.error) };
	}
	// This request's own settle may be what Circle recorded: run only on an exact, paid match.
	const own = after.value.find(
		(transfer) =>
			sentIt &&
			sameAddress(transfer.to, requirements.payTo) &&
			transfer.amount === BigInt(requirements.amount) &&
			PAID_STATUSES.includes(transfer.status),
	);
	if (own !== undefined) return { kind: 'paid', transferId: own.id };
	if (after.value.length > 0) return used(after.value[0]);
	if (refusal === undefined) {
		return { kind: sentIt ? 'unclear' : 'try again', problem: reasonOf(failure) };
	}
	if (!sentIt && refusal !== 'nonce_already_used') return { kind: 'refused', reason: refusal };
	return { kind: 'unclear', problem: `Settle gave no answer, then ${refusal}.` };
}
