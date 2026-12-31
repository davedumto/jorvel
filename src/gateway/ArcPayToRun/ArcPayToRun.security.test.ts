/** Findings of the security review: each test states the safe behaviour. */
import type { IDataObject, IHttpRequestOptions, IWebhookFunctions } from 'n8n-workflow';
import { describe, expect, it, vi } from 'vitest';

import { NETWORKS } from '../../core/network';
import type { HttpTransport } from '../gateway-client';
import { FakeNanopayments, payer } from '../testing/fake-nanopayments';
import type { PaymentChanges } from '../testing/fake-nanopayments';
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

	/** What the node asks for, and what it is. */
	async function ask() {
		const asked = decode((await call()).headers['PAYMENT-REQUIRED']) as {
			resource: Resource;
			accepts: PaymentRequirements[];
		};
		return { requirements: asked.accepts[0], resource: asked.resource };
	}

	async function sign(changes: PaymentChanges = {}) {
		const { requirements, resource } = await ask();
		return await BUYER.sign(requirements, resource, changes);
	}

	return { call, logger, ask, sign };
}

/** The same header with one part of its JSON changed. */
function altered(signature: string, change: (payment: ReturnType<typeof decode>) => void) {
	const payment = decode(signature);
	change(payment);
	return Buffer.from(JSON.stringify(payment)).toString('base64');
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

/** An Arc chain other than the one the node is set to. */
const anotherChain = NETWORKS.testnet.chainId === 5042 ? 5042002 : 5042;

/** One wrong thing each. `sign` is the node's own payer. */
const BOGUS: Array<[string, string, (node: ReturnType<typeof workflow>) => Promise<string>]> = [
	['another recipient', 'address_mismatch', (node) => node.sign({ to: `0x${'22'.repeat(20)}` })],
	['a lower price', 'amount_mismatch', (node) => node.sign({ value: '1' })],
	['a higher price', 'amount_mismatch', (node) => node.sign({ value: '10001' })],
	[
		'another token',
		'unsupported_asset',
		(node) => node.sign({ accepted: { asset: `0x${'33'.repeat(20)}` } }),
	],
	[
		'another network named',
		'unsupported_network',
		(node) => node.sign({ accepted: { network: 'eip155:1' } }),
	],
	[
		'a signature for another network',
		'invalid_signature',
		async (node) => {
			const { requirements, resource } = await node.ask();
			const header = await BUYER.sign(
				{ ...requirements, network: `eip155:${anotherChain}` },
				resource,
			);
			return altered(header, (payment) => (payment.accepted.network = requirements.network));
		},
	],
	[
		'another contract in the signed domain',
		'invalid_signature',
		async (node) => {
			const { requirements, resource } = await node.ask();
			const extra = { ...requirements.extra, verifyingContract: `0x${'44'.repeat(20)}` };
			return await BUYER.sign({ ...requirements, extra }, resource);
		},
	],
	[
		'someone else named as the payer',
		'invalid_signature',
		async (node) =>
			altered(await node.sign(), (payment) => {
				payment.payload.authorization.from = `0x${'55'.repeat(20)}`;
			}),
	],
	[
		'a value changed after signing',
		'invalid_signature',
		async (node) =>
			altered(await node.sign(), (payment) => {
				payment.payload.authorization.validBefore += '0';
			}),
	],
	[
		'a signature of zeros',
		'invalid_signature',
		async (node) =>
			altered(await node.sign(), (payment) => {
				payment.payload.signature = `0x${'00'.repeat(65)}`;
			}),
	],
	[
		'a signature that is too short',
		'invalid_signature',
		async (node) => altered(await node.sign(), (payment) => (payment.payload.signature = '0x1234')),
	],
	[
		'a number past 256 bits',
		'invalid_payload',
		async (node) =>
			altered(await node.sign(), (payment) => {
				payment.payload.authorization.validAfter = '9'.repeat(78);
			}),
	],
];

describe('a payment is checked before Circle hears of it', () => {
	it.each(BOGUS)('turns away %s with 402 and no call', async (_, reason, make) => {
		const circle = new FakeNanopayments();
		const node = workflow(() => circle.transport);

		const answer = await node.call(await make(node));

		expect(answer.status).toBe(402);
		expect(answer.ran).toBe(false);
		expect(decode(answer.headers['PAYMENT-RESPONSE']).errorReason).toBe(reason);
		expect(circle.requests).toEqual([]);
	});

	it.each([
		['text that is no payment', 'not a payment'],
		['no accepted option', Buffer.from('{"x402Version":2,"payload":{}}').toString('base64')],
	])('turns away %s with 402 and no call', async (_, header) => {
		const circle = new FakeNanopayments();
		const node = workflow(() => circle.transport);

		const answer = await node.call(header);

		expect(answer.status).toBe(402);
		expect(circle.requests).toEqual([]);
	});

	it('makes no call for a burst of bogus requests, and still takes a good one', async () => {
		const circle = new FakeNanopayments();
		const node = workflow(() => circle.transport);
		const headers: string[] = [];
		for (let round = 0; round < 10; round += 1) {
			for (const [, , make] of BOGUS) headers.push(await make(node));
		}

		const answers = await Promise.all(headers.map((header) => node.call(header)));

		expect(answers).toHaveLength(10 * BOGUS.length);
		expect(answers.filter((answer) => answer.status !== 402 || answer.ran)).toEqual([]);
		expect(circle.requests).toEqual([]);

		await expect(node.call(await node.sign())).resolves.toMatchObject({ status: 200, ran: true });
		expect(circle.transfers).toHaveLength(1);
	});

	it('does not let an unsigned request hold back the payer whose nonce it names', async () => {
		const circle = new FakeNanopayments();
		const node = workflow(() => circle.transport);
		const signature = await node.sign();
		const forged = altered(signature, (payment) => {
			payment.payload.signature = `0x${'11'.repeat(65)}`;
		});

		const [first, second] = await Promise.all([node.call(forged), node.call(signature)]);

		expect(first.status).toBe(402);
		expect(second).toMatchObject({ status: 200, ran: true });
	});
});

describe('SR-5: Circle rate-limits', () => {
	const limited = { status: 429, message: 'Too Many Requests' };

	it('both settle requests: the payer is told to retry, and can', async () => {
		const circle = new FakeNanopayments();
		const node = workflow(() => circle.transport);
		const signature = await node.sign();
		circle.settles = [limited, limited];

		const answer = await node.call(signature);

		expect(answer.status).toBe(503);
		expect(answer.headers['Retry-After']).toBe('5');
		expect(circle.transfers).toHaveLength(0);
		await expect(node.call(signature)).resolves.toMatchObject({ status: 200, ran: true });
	});

	it('the first settle, then Circle refuses: the payer is asked again, with the reason', async () => {
		const circle = new FakeNanopayments();
		const node = workflow(() => circle.transport);
		circle.settles = [limited, { reject: 'insufficient_balance' }];

		const answer = await node.call(await node.sign());

		expect(answer.status).toBe(402);
		expect(decode(answer.headers['PAYMENT-RESPONSE']).errorReason).toBe('insufficient_balance');
	});

	it.each([
		['both settle requests and the lookup after them', [limited, limited]],
		['the lookup after a refusal', [{ reject: 'insufficient_balance' }]],
	])('%s: the payer is told to retry', async (_, settles) => {
		const circle = new FakeNanopayments();
		const node = workflow(() => circle.transport);
		circle.settles = [...settles];
		circle.lookups = ['answer', limited];

		const answer = await node.call(await node.sign());

		expect(answer.status).toBe(503);
		expect(answer.ran).toBe(false);
	});

	it('a rate limit, then a nonce called used with no record: no new signature', async () => {
		const circle = new FakeNanopayments();
		const node = workflow(() => circle.transport);
		circle.settles = [limited, { reject: 'nonce_already_used' }];

		const answer = await node.call(await node.sign());

		expect(answer.status).toBe(502);
		expect(answer.headers['PAYMENT-REQUIRED']).toBeUndefined();
	});

	it('a rate limit while another workflow takes the signature: it is called used', async () => {
		const circle = new FakeNanopayments();
		let transport: HttpTransport = circle.transport;
		const node = workflow(() => transport);
		const signature = await node.sign();
		const { authorization } = decode(signature).payload;
		circle.settles = [limited, limited];
		transport = async (request) => {
			const answer = await circle.transport(request);
			if (circle.settled.length === 2 && circle.transfers.length === 0) {
				circle.transfers.push({
					id: 'another-workflows',
					status: 'received',
					fromAddress: authorization.from,
					toAddress: authorization.to,
					amount: authorization.value,
					nonce: authorization.nonce,
					sendingNetwork: NETWORKS.testnet.networkId,
				});
			}
			return answer;
		};

		await expect(node.call(signature)).resolves.toMatchObject({ status: 409, ran: false });
	});

	it('the second settle after a lost one: that one may have charged', async () => {
		const circle = new FakeNanopayments();
		const node = workflow(() => circle.transport);
		circle.settles = ['lost', limited];

		await expect(node.call(await node.sign())).resolves.toMatchObject({ status: 502 });
	});
});

describe('M3: a private key typed into Receiving Address', () => {
	it('is not repeated in the log or the reply', async () => {
		const key = '46'.repeat(32);
		const circle = new FakeNanopayments();
		const node = workflow(() => circle.transport, { receivingAddress: `0x${key}` });

		const answer = await node.call();

		expect(answer.status).toBe(500);
		expect(node.logger.error).toHaveBeenCalledWith(expect.stringContaining('receiving address'));
		expect(JSON.stringify(node.logger.error.mock.calls)).not.toContain(key.slice(0, 12));
	});
});
