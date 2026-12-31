import { NodeConnectionTypes, NodeOperationError } from 'n8n-workflow';
import type {
	IDataObject,
	IHookFunctions,
	INodeType,
	INodeTypeDescription,
	IWebhookFunctions,
	IWebhookResponseData,
} from 'n8n-workflow';

import { parseAddress, toChecksumAddress } from '../../core/address';
import { arcConnection, httpTransport } from '../../core/connection';
import { formatAmount } from '../../core/money';
import { attempt } from '../../core/rpc';
import { calledUrl } from '../called-url';
import { createGatewayClient } from '../gateway-client';
import { takePayment } from '../take-payment';
import type { PaymentOutcome } from '../take-payment';
import {
	encodeHeader,
	parsePrice,
	paymentRequired,
	paymentRequirements,
	readPayment,
} from '../x402';
import type { PaymentRequirements, Resource } from '../x402';

/** Seconds a payer waits before retrying a payment that could not be checked. */
const RETRY_AFTER_SECONDS = 5;

/** For a signature that may have been charged before the price changed. */
const MAY_BE_CHARGED =
	'If this signature was already charged, do not sign a new payment; contact the seller.';

/** The settings a payment is judged by. Nothing here comes from the payer. */
async function readSettings(context: IHookFunctions | IWebhookFunctions) {
	const credential = await context.getCredentials('arcAccountApi');
	const { network } = arcConnection(credential);
	const price = parsePrice(context.getNodeParameter('price'));
	const payTo = parseAddress(credential.receivingAddress, 'receiving address');
	return { network, price, requirements: paymentRequirements(network, price, payTo) };
}

/** Writes the reply. The node answers every request itself, except a paid one in wait mode. */
function reply(
	context: IWebhookFunctions,
	status: number,
	body: IDataObject,
	headers: Record<string, string> = {},
): IWebhookResponseData {
	const response = context.getResponseObject();
	for (const [name, value] of Object.entries(headers)) response.setHeader(name, value);
	response.status(status).json(body);
	return { noWebhookResponse: true };
}

function askForPayment(
	context: IWebhookFunctions,
	requirements: PaymentRequirements,
	resource: Resource,
	reason?: string,
	advice?: string,
): IWebhookResponseData {
	// The advice goes into "error": Circle's buyer client shows the payer nothing else.
	const error = advice === undefined ? reason : `${reason}. ${advice}`;
	const body = paymentRequired(requirements, resource, error);
	const headers: Record<string, string> = { 'PAYMENT-REQUIRED': encodeHeader(body) };
	if (reason !== undefined) {
		headers['PAYMENT-RESPONSE'] = encodeHeader({
			success: false,
			errorReason: reason,
			transaction: '',
			network: requirements.network,
		});
	}
	return reply(context, 402, body as unknown as IDataObject, headers);
}

/** Every outcome but "paid", none of which runs the workflow. */
function turnAway(
	context: IWebhookFunctions,
	outcome: Exclude<PaymentOutcome, { kind: 'paid' }>,
	payment: { from: string; nonce: string },
): IWebhookResponseData {
	const { from, nonce } = payment;
	switch (outcome.kind) {
		case 'used':
			return reply(context, 409, {
				error: 'This payment signature was already used. The workflow was not run.',
				transferId: outcome.transferId,
				status: outcome.status,
			});
		case 'in progress':
			return reply(
				context,
				409,
				{
					error:
						'This payment signature is being processed by another request. Do not sign a new payment.',
				},
				{ 'Retry-After': String(RETRY_AFTER_SECONDS) },
			);
		case 'try again':
			context.logger.warn(
				`Arc Pay-to-Run could not take a payment from ${from} (nonce ${nonce}) just now: ${outcome.problem}`,
			);
			return reply(
				context,
				503,
				{
					error:
						'The payment could not be checked or taken just now. Retry with the same payment signature, and do not sign a new one.',
				},
				{ 'Retry-After': String(RETRY_AFTER_SECONDS) },
			);
		default:
			// "unclear": takePayment returns "refused" to the caller, which asks for payment again.
			context.logger.warn(
				`Arc Pay-to-Run could not tell whether a payment from ${from} (nonce ${nonce}) was charged: ${(outcome as { problem: string }).problem}`,
			);
			return reply(context, 502, {
				error:
					'Circle did not give a clear answer, so the workflow was not run. Do not sign a new payment: this one may have been charged. Contact the seller and quote the nonce.',
				nonce,
			});
	}
}

async function handleRequest(context: IWebhookFunctions): Promise<IWebhookResponseData> {
	const { network, price, requirements } = await readSettings(context);
	const request = context.getRequestObject();
	const resource: Resource = {
		url: calledUrl(context.getNodeWebhookUrl('default') as string, request.originalUrl),
		description: context.getNodeParameter('description') as string,
		mimeType: 'application/json',
	};

	const header = request.headers['payment-signature'];
	if (typeof header !== 'string' || header === '') {
		return askForPayment(context, requirements, resource);
	}
	const payment = readPayment(header);
	// What cannot be read cannot have been charged, so the payer may sign again.
	if ('problem' in payment) {
		return askForPayment(context, requirements, resource, payment.problem);
	}
	const { authorization } = payment.signed;

	const gateway = createGatewayClient(
		network.gatewayApiUrl,
		httpTransport(async (options) => await context.helpers.httpRequest(options)),
	);
	const outcome = await takePayment(
		{ gateway, requirements, resource, now: Date.now() / 1000 },
		payment,
	);
	if (outcome.kind === 'refused') {
		const advice = outcome.mayBeCharged ? MAY_BE_CHARGED : undefined;
		return askForPayment(context, requirements, resource, outcome.reason, advice);
	}
	if (outcome.kind !== 'paid') return turnAway(context, outcome, authorization);

	const paid = {
		payer: toChecksumAddress(authorization.from),
		amount: formatAmount(price),
		network: requirements.network,
		transferId: outcome.transferId,
	};
	const receipt = encodeHeader({
		success: true,
		transaction: paid.transferId,
		network: paid.network,
		payer: paid.payer,
	});
	const workflowData = [
		context.helpers.returnJsonArray([{ ...paid, body: context.getBodyData() }]),
	];

	if (context.getNodeParameter('replyMode') === 'wait') {
		// n8n replies with the workflow's result, and keeps the header set here.
		context.getResponseObject().setHeader('PAYMENT-RESPONSE', receipt);
		return { workflowData };
	}
	return {
		...reply(context, 200, { success: true, ...paid }, { 'PAYMENT-RESPONSE': receipt }),
		workflowData,
	};
}

export class ArcPayToRun implements INodeType {
	description: INodeTypeDescription = {
		displayName: 'Arc Pay-to-Run',
		name: 'arcPayToRun',
		icon: {
			light: 'file:../../../icons/jorvel.svg',
			dark: 'file:../../../icons/jorvel.dark.svg',
		},
		group: ['trigger'],
		version: 1,
		subtitle: '={{ $parameter["price"] + " USDC" }}',
		description: 'Charge USDC on Arc before a workflow runs',
		defaults: {
			name: 'Arc Pay-to-Run',
		},
		inputs: [],
		outputs: [NodeConnectionTypes.Main],
		credentials: [{ name: 'arcAccountApi', required: true }],
		// "lastNode" is what wait mode needs. In receipt mode the node replies before n8n would.
		webhooks: [{ name: 'default', httpMethod: 'POST', responseMode: 'lastNode', path: 'pay' }],
		properties: [
			{
				displayName:
					'Payers send a POST request to the webhook URL, pay with an x402 client, and must have a Circle Gateway balance',
				name: 'payerNotice',
				type: 'notice',
				default: '',
			},
			{
				displayName: 'Price (USDC)',
				name: 'price',
				type: 'string',
				default: '',
				required: true,
				placeholder: '0.01',
				description: 'What one run costs. At least 0.000001.',
			},
			{
				displayName: 'Description',
				name: 'description',
				type: 'string',
				default: '',
				required: true,
				placeholder: 'One weather report',
				description: 'What the payer is buying, shown to them when they are asked to pay',
			},
			{
				displayName: 'Reply Mode',
				name: 'replyMode',
				type: 'options',
				options: [
					{
						name: 'Receipt',
						value: 'receipt',
						description: 'Reply at once with the transfer ID, then run the workflow',
					},
					{
						name: 'Wait',
						value: 'wait',
						description:
							"Reply with the workflow's result. n8n Cloud closes the request after 100 seconds.",
					},
				],
				default: 'receipt',
				required: true,
			},
		],
	};

	// Payers call the webhook directly, so there is nothing to register or remove elsewhere.
	webhookMethods = {
		default: {
			// Runs when the workflow is activated or tested: refuse settings that could not charge.
			async checkExists(this: IHookFunctions): Promise<boolean> {
				const settings = await attempt(() => readSettings(this));
				if (!settings.ok) {
					throw new NodeOperationError(this.getNode(), (settings.error as Error).message);
				}
				return true;
			},
			async create(this: IHookFunctions): Promise<boolean> {
				return true;
			},
			async delete(this: IHookFunctions): Promise<boolean> {
				return true;
			},
		},
	};

	async webhook(this: IWebhookFunctions): Promise<IWebhookResponseData> {
		// n8n starts the workflow when this method throws, so it must never throw.
		const handled = await attempt(() => handleRequest(this));
		if (handled.ok) return handled.value;
		this.logger.error(`Arc Pay-to-Run failed: ${(handled.error as Error).message}`);
		return reply(this, 500, {
			error:
				'The payment could not be handled and the workflow was not run. Do not sign a new payment.',
		});
	}
}
