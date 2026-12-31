/**
 * Takes one Pay-to-Run payment. Circle is the record of what was paid: nothing is saved here.
 * The workflow runs only on the outcome "paid". No I/O of its own, and nothing from n8n.
 */
import { sameAddress } from '../core/address';
import { attempt } from '../core/rpc';
import type { GatewayClient, GatewayError, PaymentTransfer } from './gateway-client';
import { requirementsProblem, X402_VERSION } from './x402';
import type { PaymentPayload, PaymentRequirements, Resource, SignedPayment } from './x402';

/** The statuses in which the payer's funds are committed. Any other value is not evidence. */
const PAID_STATUSES = ['received', 'batched', 'confirmed', 'completed'];

export type PaymentOutcome =
	/** Charged now, by this request: run the workflow. */
	| { readonly kind: 'paid'; readonly transferId: string }
	/** Circle already had the signature before this request could charge it. */
	| { readonly kind: 'used'; readonly transferId: string; readonly status: string }
	/** Not charged, and Circle has no record of the signature. The payer may sign again. */
	| { readonly kind: 'refused'; readonly reason: string }
	/** Another request is working on this signature right now. Nothing was done here. */
	| { readonly kind: 'in progress' }
	/** The lookup before settle failed, so nothing was sent to be charged. */
	| { readonly kind: 'not checked'; readonly problem: string }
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

/**
 * The signatures this process is working on. Circle cannot tell two requests with one signature
 * apart, so a request whose settle got no answer could take the other's charge for its own. Both
 * would run the workflow. Requests in other n8n processes are not seen here.
 */
const inProgress = new Set<string>();

export async function takePayment(
	context: PaymentContext,
	payment: SignedPayment,
): Promise<PaymentOutcome> {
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
	if (!before.ok) return { kind: 'not checked', problem: reasonOf(before.error) };
	if (before.value.length > 0) return used(before.value[0]);

	// After the lookup, so that an old signature that was used is not asked for again.
	const problem = requirementsProblem(authorization, requirements, context.now);
	if (problem !== undefined) return { kind: 'refused', reason: problem };

	const first = await settle();
	if (first.ok) {
		if (first.value.success) return { kind: 'paid', transferId: first.value.transferId };
		const refused = first.value.reason;
		const after = await lookUp();
		if (!after.ok) {
			return {
				kind: 'unclear',
				problem: `Gateway refused it (${refused}), and the lookup failed: ${reasonOf(after.error)}`,
			};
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
	let secondAnswer: string;
	if (second.ok) {
		if (second.value.success) return { kind: 'paid', transferId: second.value.transferId };
		secondAnswer = `Settle gave no answer, then ${second.value.reason}.`;
	} else {
		secondAnswer = reasonOf(second.error);
	}
	const after = await lookUp();
	if (!after.ok) return { kind: 'unclear', problem: reasonOf(after.error) };
	// This request's own settle may be what Circle recorded: run only on an exact, paid match. A
	// record cannot be its own if Gateway refused to act on each try that got an error.
	const sentIt = mayHaveActed(first.error) || (!second.ok && mayHaveActed(second.error));
	const own = after.value.find(
		(transfer) =>
			sentIt &&
			sameAddress(transfer.to, requirements.payTo) &&
			transfer.amount === BigInt(requirements.amount) &&
			PAID_STATUSES.includes(transfer.status),
	);
	if (own !== undefined) return { kind: 'paid', transferId: own.id };
	if (after.value.length > 0) return used(after.value[0]);
	return { kind: 'unclear', problem: secondAnswer };
}
