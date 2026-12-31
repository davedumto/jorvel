/** Findings of the security review: each test states the safe behaviour. */
import type { IDataObject, IHttpRequestOptions, IWebhookFunctions } from 'n8n-workflow';
import { describe, expect, it, vi } from 'vitest';

import type { HttpTransport } from '../gateway-client';
import { FakeNanopayments, payer } from '../testing/fake-nanopayments';
import type { PaymentRequirements, Resource } from '../x402';
import { ArcPayToRun } from './ArcPayToRun.node';

const SELLER = '0x3Ea511d054CeEBC85794977E9Ad63B63BE877C20';
const BUYER = payer(`0x${'47'.repeat(32)}`);

const decode = (header: string) => JSON.parse(Buffer.from(header, 'base64').toString('utf8'));

/** One Arc Pay-to-Run node in a stand-in for n8n, talking to Circle through `transport`. */
function workflow(transport: () => HttpTransport, credential: IDataObject = {}) {
	const logger = { warn: vi.fn(), error: vi.fn() };
	const parameters: IDataObject = {
		price: '0.01',
		description: 'One report',
		replyMode: 'receipt',
	};

	async function call(signature?: string) {
		const written: { status?: number; headers: Record<string, string> } = { headers: {} };
		const response = {
			setHeader: (name: string, value: string) => {
				written.headers[name] = value;
			},
			status(status: number) {
				written.status = status;
				return this;
			},
			json: () => {},
		};
		const context = {
			logger,
			getNodeParameter: (name: string) => parameters[name],
			getCredentials: async () => ({
				network: 'testnet',
				receivingAddress: SELLER,
				...credential,
			}),
			getNode: () => ({ name: 'Arc Pay-to-Run' }),
			getNodeWebhookUrl: () => 'https://n8n.example/webhook/abc/pay',
			getResponseObject: () => response,
			getRequestObject: () => ({
				originalUrl: '/webhook/abc/pay',
				headers: signature ? { 'payment-signature': signature } : {},
			}),
			getBodyData: () => ({}),
			helpers: {
				returnJsonArray: (items: IDataObject[]) => items.map((json) => ({ json })),
				httpRequest: async ({ method, url, body }: IHttpRequestOptions) => {
					const answer = await transport()({
						method: method as 'GET' | 'POST',
						url,
						body: body === undefined ? undefined : JSON.parse(JSON.stringify(body)),
					});
					return { statusCode: answer.status, body: answer.body };
				},
			},
		};
		const result = await new ArcPayToRun().webhook.call(context as unknown as IWebhookFunctions);
		return { ...written, ran: result.workflowData !== undefined };
	}

	return { call, logger };
}

describe('one payment signature sent twice at once', () => {
	it.each([
		['an HTTP 429, which says Circle did nothing', 'rate limited'],
		['no answer', 'timeout'],
	])('runs the workflow once when one request’s first settle gets %s', async (_, fault) => {
		const circle = new FakeNanopayments();
		let transport: HttpTransport = circle.transport;
		const { call } = workflow(() => transport);
		const asked = decode((await call()).headers['PAYMENT-REQUIRED']) as {
			resource: Resource;
			accepts: PaymentRequirements[];
		};
		const signature = await BUYER.sign(asked.accepts[0], asked.resource);

		let other: Awaited<ReturnType<typeof call>> | undefined;
		let intercepted = false;
		transport = async (request) => {
			if (!intercepted && request.url.endsWith('/settle')) {
				intercepted = true;
				// Both requests have passed the first lookup. The other one is charged now.
				other = await call(signature);
				if (fault === 'timeout') throw new Error('timeout of 15000ms exceeded');
				return { status: 429, body: { message: 'Too Many Requests' } };
			}
			return await circle.transport(request);
		};
		const one = await call(signature);

		expect(circle.transfers).toHaveLength(1);
		expect([one.ran, other?.ran].filter(Boolean)).toHaveLength(1);
	});
});
