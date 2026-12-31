import { NodeOperationError } from 'n8n-workflow';
import type {
	IDataObject,
	IHookFunctions,
	IHttpRequestOptions,
	IWebhookFunctions,
} from 'n8n-workflow';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { NETWORKS } from '../../core/network';
import { FakeNanopayments, payer } from '../testing/fake-nanopayments';
import type { FakeTransfer, PaymentChanges } from '../testing/fake-nanopayments';
import type { PaymentRequirements, Resource } from '../x402';
import { ArcPayToRun } from './ArcPayToRun.node';

const testnet = NETWORKS.testnet;
const SELLER = '0x3Ea511d054CeEBC85794977E9Ad63B63BE877C20';
const NOW = 1_800_000_000;
const SEVEN_DAYS = 604_800;
const MAY_BE_CHARGED =
	'If this signature was already charged, do not sign a new payment; contact the seller.';
const BUYER = payer(`0x${'46'.repeat(32)}`);
const OTHER_BUYER = payer(`0x${'47'.repeat(32)}`);

beforeEach(() => {
	vi.useFakeTimers({ toFake: ['Date'] });
	vi.setSystemTime(NOW * 1000);
});
afterEach(() => vi.useRealTimers());

const decode = (header: string) => JSON.parse(Buffer.from(header, 'base64').toString('utf8'));

interface Workflow {
	/** The webhook ID n8n gave this node. */
	id?: string;
	parameters?: IDataObject;
	credential?: IDataObject;
	/** The node as loaded by this process, or by another one. */
	node?: ArcPayToRun;
}

interface Request {
	signature?: string;
	/** Path and query, as n8n received them. */
	path?: string;
	body?: IDataObject;
}

/** One Arc Pay-to-Run node in a stand-in for n8n. */
function workflow(gateway: FakeNanopayments, options: Workflow = {}) {
	const id = options.id ?? 'abc';
	const parameters: IDataObject = {
		price: '0.01',
		description: 'One report',
		replyMode: 'receipt',
		...options.parameters,
	};
	const logger = { warn: vi.fn(), error: vi.fn() };
	const shared = {
		getNodeParameter: (name: string) => parameters[name],
		getCredentials: async () => ({
			network: 'testnet',
			receivingAddress: SELLER,
			...options.credential,
		}),
		getNode: () => ({ name: 'Arc Pay-to-Run', type: 'arcPayToRun', typeVersion: 1 }),
		getNodeWebhookUrl: () => `https://n8n.example/webhook/${id}/pay`,
	};
	const node = options.node ?? new ArcPayToRun();

	async function call(request: Request = {}) {
		const written: {
			status?: number;
			json?: IDataObject;
			headers: Record<string, string>;
		} = { headers: {} };
		const response = {
			setHeader: (name: string, value: string) => {
				written.headers[name] = value;
			},
			status(status: number) {
				written.status = status;
				return this;
			},
			json: (body: IDataObject) => {
				written.json = JSON.parse(JSON.stringify(body));
			},
		};
		const context = {
			...shared,
			logger,
			getResponseObject: () => response,
			getRequestObject: () => ({
				originalUrl: request.path ?? `/webhook/${id}/pay`,
				headers: request.signature ? { 'payment-signature': request.signature } : {},
			}),
			getBodyData: () => request.body ?? {},
			helpers: {
				returnJsonArray: (items: IDataObject[]) => items.map((json) => ({ json })),
				httpRequest: async ({ method, url, body }: IHttpRequestOptions) => {
					const answer = await gateway.transport({
						method: method as 'GET' | 'POST',
						url,
						body: body === undefined ? undefined : JSON.parse(JSON.stringify(body)),
					});
					return { statusCode: answer.status, body: answer.body };
				},
			},
		};
		const result = await node.webhook.call(context as unknown as IWebhookFunctions);
		return {
			...written,
			result,
			/** What the workflow is started with, or undefined when it is not started. */
			run: result.workflowData?.[0].map((item) => item.json)[0],
		};
	}

	/** Asks without paying, as a payer does first. */
	async function ask(path?: string) {
		const answer = await call({ path });
		const body = decode(answer.headers['PAYMENT-REQUIRED']) as {
			resource: Resource;
			accepts: PaymentRequirements[];
		};
		return { requirements: body.accepts[0], resource: body.resource };
	}

	/** A signed payment for what this workflow asks. */
	async function sign(changes: PaymentChanges = {}, buyer = BUYER) {
		const { requirements, resource } = await ask();
		return await buyer.sign(requirements, resource, changes);
	}

	return {
		node,
		call,
		ask,
		sign,
		logger,
		hook: { ...shared } as unknown as IHookFunctions,
	};
}

function setup(options: Workflow = {}) {
	const gateway = new FakeNanopayments();
	return { gateway, ...workflow(gateway, options) };
}

/** A transfer Circle holds for this signature. */
function record(signature: string, changes: Partial<FakeTransfer> = {}): FakeTransfer {
	const { authorization } = decode(signature).payload;
	return {
		id: 'earlier-transfer',
		status: 'received',
		fromAddress: authorization.from.toLowerCase(),
		toAddress: authorization.to.toLowerCase(),
		amount: authorization.value,
		nonce: authorization.nonce,
		sendingNetwork: testnet.networkId,
		...changes,
	};
}

const settles = (gateway: FakeNanopayments) =>
	gateway.requests.filter((request) => request.endsWith('/settle')).length;

describe('a request without a payment', () => {
	it('is asked to pay, and starts no run', async () => {
		const { gateway, call } = setup();
		const answer = await call();

		expect(answer.status).toBe(402);
		expect(answer.run).toBeUndefined();
		expect(answer.result).toEqual({ noWebhookResponse: true });
		expect(gateway.requests).toEqual([]);
		expect(decode(answer.headers['PAYMENT-REQUIRED'])).toEqual(answer.json);
		expect(answer.headers['PAYMENT-RESPONSE']).toBeUndefined();
		expect(answer.json).toEqual({
			x402Version: 2,
			resource: {
				url: 'https://n8n.example/webhook/abc/pay',
				description: 'One report',
				mimeType: 'application/json',
			},
			accepts: [
				{
					scheme: 'exact',
					network: testnet.networkId,
					asset: testnet.usdc,
					amount: '10000',
					payTo: SELLER,
					maxTimeoutSeconds: SEVEN_DAYS + 100,
					extra: {
						name: 'GatewayWalletBatched',
						version: '1',
						verifyingContract: testnet.gatewayWallet,
					},
				},
			],
		});
	});

	it('asks for the mainnet with a mainnet credential', async () => {
		const { ask } = setup({ credential: { network: 'mainnet' } });
		const { requirements } = await ask();
		expect(requirements.network).toBe('eip155:5042');
		expect(requirements.extra.verifyingContract).toBe(NETWORKS.mainnet.gatewayWallet);
	});

	it.each([
		['the production URL', '/webhook/abc/pay', 'https://n8n.example/webhook/abc/pay'],
		['the test URL', '/webhook-test/abc/pay', 'https://n8n.example/webhook-test/abc/pay'],
		[
			'a URL with a query',
			'/webhook/abc/pay?city=Lagos',
			'https://n8n.example/webhook/abc/pay?city=Lagos',
		],
	])('names %s as the resource', async (_name, path, url) => {
		const { ask } = setup();
		expect((await ask(path)).resource.url).toBe(url);
	});
});

describe('a paid request', () => {
	it('in receipt mode replies with the transfer ID and runs the workflow', async () => {
		const { gateway, call, sign } = setup();
		const answer = await call({ signature: await sign(), body: { city: 'Lagos' } });

		const paid = {
			payer: BUYER.address,
			amount: '0.01',
			network: testnet.networkId,
			transferId: gateway.transfers[0].id,
		};
		expect(answer.status).toBe(200);
		expect(answer.json).toEqual({ success: true, ...paid });
		expect(decode(answer.headers['PAYMENT-RESPONSE'])).toEqual({
			success: true,
			transaction: paid.transferId,
			network: paid.network,
			payer: paid.payer,
		});
		expect(answer.result.noWebhookResponse).toBe(true);
		expect(answer.run).toEqual({ ...paid, body: { city: 'Lagos' } });
	});

	it('in wait mode leaves the reply to n8n, with the payment header on it', async () => {
		const { gateway, call, sign } = setup({ parameters: { replyMode: 'wait' } });
		const answer = await call({ signature: await sign() });

		expect(answer.status).toBeUndefined();
		expect(answer.json).toBeUndefined();
		expect(answer.result.noWebhookResponse).toBeUndefined();
		expect(answer.run?.transferId).toBe(gateway.transfers[0].id);
		expect(decode(answer.headers['PAYMENT-RESPONSE']).transaction).toBe(gateway.transfers[0].id);
	});

	it('takes a price given as a number', async () => {
		const { call, sign } = setup({ parameters: { price: 0.000001 } });
		expect((await call({ signature: await sign() })).run?.amount).toBe('0.000001');
	});

	it('looks the payer and the nonce up, then settles once', async () => {
		const { gateway, call, sign } = setup();
		await call({ signature: await sign() });
		expect(gateway.requests).toEqual(['GET /v1/x402/transfers', 'POST /v1/x402/settle']);
	});

	it('runs for two payers who chose the same nonce', async () => {
		const { gateway, call, sign } = setup();
		const nonce = `0x${'aa'.repeat(32)}`;
		await call({ signature: await sign({ nonce }) });
		const answer = await call({ signature: await sign({ nonce }, OTHER_BUYER) });

		expect(answer.run?.payer).toBe(OTHER_BUYER.address);
		expect(gateway.transfers).toHaveLength(2);
	});

	it('ignores a record of the same nonce on another network', async () => {
		const { gateway, call, sign } = setup();
		const signature = await sign();
		gateway.lookups = [
			{ body: { transfers: [record(signature, { sendingNetwork: 'eip155:84532' })] } },
		];
		expect((await call({ signature })).run).toBeDefined();
	});

	it('ignores records that are not this signature, should Gateway send them', async () => {
		const { gateway, call, sign } = setup();
		const signature = await sign();
		gateway.lookups = [
			{ body: { transfers: [record(signature, { nonce: `0x${'bb'.repeat(32)}` })] } },
		];
		expect((await call({ signature })).run).toBeDefined();
	});
});

describe('what the payer cannot change', () => {
	it('the resource: Gateway is told the URL this workflow was called on', async () => {
		const { gateway, call, sign } = setup();
		const elsewhere: Resource = {
			url: 'https://elsewhere.example/free',
			description: 'Something else',
			mimeType: 'application/json',
		};
		const signature = await sign({ resource: elsewhere, accepted: { amount: '1' } });
		const answer = await call({ signature, path: '/webhook-test/abc/pay' });

		expect(answer.run).toBeDefined();
		const [{ paymentPayload, paymentRequirements }] = gateway.settled;
		expect(paymentPayload.resource.url).toBe('https://n8n.example/webhook-test/abc/pay');
		expect(paymentPayload.accepted).toEqual(paymentRequirements);
		expect(paymentRequirements.amount).toBe('10000');
		expect(paymentRequirements.payTo).toBe(SELLER);
	});

	const LOOKUP = ['GET /v1/x402/transfers'];

	it.each<[string, PaymentChanges, string, string[]]>([
		['a lower price', { value: '1', accepted: { amount: '1' } }, 'amount_mismatch', []],
		['another recipient', { to: OTHER_BUYER.address }, 'address_mismatch', []],
		// Looked up first: a signature that was used must be called used, however old.
		['an expiring authorization', { validFor: 3600 }, 'authorization_validity_too_short', LOOKUP],
		[
			'one second short of 7 days',
			{ validFor: SEVEN_DAYS - 1 },
			'authorization_validity_too_short',
			LOOKUP,
		],
	])('%s is refused without asking Gateway to charge it', async (_name, changes, reason, asked) => {
		const { gateway, call, sign } = setup();
		const answer = await call({ signature: await sign(changes) });

		expect(answer.status).toBe(402);
		expect(answer.run).toBeUndefined();
		expect(gateway.requests).toEqual(asked);
		expect(decode(answer.headers['PAYMENT-REQUIRED'])).toMatchObject({
			error: reason === 'amount_mismatch' ? `amount_mismatch. ${MAY_BE_CHARGED}` : reason,
		});
		expect(decode(answer.headers['PAYMENT-RESPONSE'])).toEqual({
			success: false,
			errorReason: reason,
			transaction: '',
			network: testnet.networkId,
		});
	});

	describe('after the price changed', () => {
		/** Paid at 0.01, then the same signature sent to the workflow that now asks 0.02. */
		async function sentAgain() {
			const gateway = new FakeNanopayments();
			const before = workflow(gateway);
			const signature = await before.sign();
			expect((await before.call({ signature })).run).toBeDefined();
			const asked = gateway.requests.length;
			const after = workflow(gateway, { parameters: { price: '0.02' } });
			const answer = await after.call({ signature });
			return { gateway, answer, asked };
		}

		it('tells the payer of a charged signature not to sign again', async () => {
			const { gateway, answer, asked } = await sentAgain();
			const error = `amount_mismatch. ${MAY_BE_CHARGED}`;

			expect(answer.status).toBe(402);
			expect(answer.run).toBeUndefined();
			// Circle's buyer client shows the body's "error" and nothing else.
			expect(answer.json).toMatchObject({ error });
			expect(decode(answer.headers['PAYMENT-REQUIRED'])).toEqual(answer.json);
			expect(decode(answer.headers['PAYMENT-RESPONSE'])).toMatchObject({
				errorReason: 'amount_mismatch',
			});
			expect(gateway.requests).toHaveLength(asked);
		});

		it.each<[string, PaymentChanges]>([
			['another recipient too', { value: '1', to: OTHER_BUYER.address }],
			['another network too', { value: '1', accepted: { network: 'eip155:1' } }],
		])('says nothing of it for a payment with %s', async (_name, changes) => {
			const { call, sign } = setup();
			const answer = await call({ signature: await sign(changes) });

			expect(answer.status).toBe(402);
			expect(JSON.stringify(answer.json)).not.toContain('already charged');
		});

		it('says nothing of it for a wrong amount signed by someone else', async () => {
			const { call, sign } = setup();
			const forged = decode(await sign({ value: '1' }, OTHER_BUYER));
			forged.payload.authorization.from = BUYER.address;
			const answer = await call({
				signature: Buffer.from(JSON.stringify(forged)).toString('base64'),
			});

			expect(answer.json).toMatchObject({ error: 'invalid_signature' });
		});

		// Circle's own amount_mismatch comes after it was asked and showed no record.
		it('says nothing of it when Circle gives that reason', async () => {
			const { gateway, call, sign } = setup();
			gateway.settles = [{ reject: 'amount_mismatch' }];
			const answer = await call({ signature: await sign() });

			expect(answer.json).toMatchObject({ error: 'amount_mismatch' });
		});
	});

	it('takes an authorization that lasts exactly 7 days', async () => {
		const { call, sign } = setup();
		const answer = await call({ signature: await sign({ validFor: SEVEN_DAYS }) });
		expect(answer.run).toBeDefined();
	});

	it('the payer: a signature from another key is refused before Gateway hears of it', async () => {
		const { gateway, call, sign } = setup();
		const forged = decode(await sign({}, OTHER_BUYER));
		forged.payload.authorization.from = BUYER.address;
		const answer = await call({
			signature: Buffer.from(JSON.stringify(forged)).toString('base64'),
		});

		expect(answer.status).toBe(402);
		expect(answer.json?.error).toBe('invalid_signature');
		expect(answer.run).toBeUndefined();
		expect(gateway.requests).toEqual([]);
	});

	it('a header that cannot be read is asked to pay again, having charged nothing', async () => {
		const { gateway, call } = setup();
		const answer = await call({ signature: 'not a payment' });

		expect(answer.status).toBe(402);
		expect(answer.json?.error).toContain('base64');
		expect(answer.headers['PAYMENT-REQUIRED']).toBeDefined();
		expect(answer.run).toBeUndefined();
		expect(gateway.requests).toEqual([]);
	});
});

describe('a signature presented again', () => {
	it('to the same workflow does not run it', async () => {
		const { gateway, call, sign } = setup();
		const signature = await sign();
		await call({ signature });
		const again = await call({ signature });

		expect(again.status).toBe(409);
		expect(again.json).toEqual({
			error: 'This payment signature was already used. The workflow was not run.',
			transferId: gateway.transfers[0].id,
			status: 'received',
		});
		expect(again.headers['PAYMENT-REQUIRED']).toBeUndefined();
		expect(again.run).toBeUndefined();
		expect(settles(gateway)).toBe(1);
	});

	it('to another workflow of the same owner and price does not run it', async () => {
		const gateway = new FakeNanopayments();
		const first = workflow(gateway, { id: 'first' });
		const second = workflow(gateway, { id: 'second' });
		const signature = await first.sign();

		expect((await first.call({ signature })).run).toBeDefined();
		const replay = await second.call({ signature });
		expect(replay.status).toBe(409);
		expect(replay.run).toBeUndefined();
		expect(gateway.transfers).toHaveLength(1);
	});

	it('after it has aged under 7 days is still called used, not asked for again', async () => {
		const { call, sign } = setup();
		const signature = await sign();
		await call({ signature });
		vi.setSystemTime((NOW + 3600) * 1000);

		expect((await call({ signature })).status).toBe(409);
	});

	it('twice at the same instant runs once', async () => {
		const { gateway, call, sign } = setup();
		const signature = await sign();
		const answers = await Promise.all([call({ signature }), call({ signature })]);

		expect(answers.map((answer) => answer.status).sort()).toEqual([200, 409]);
		expect(answers.filter((answer) => answer.run !== undefined)).toHaveLength(1);
		expect(gateway.transfers).toHaveLength(1);
	});
});

// Each block is named after its row in the design's failure table.
describe('the failure table: Pay-to-Run', () => {
	describe('Gateway rejects a payment for any reason', () => {
		it('asks again with the reason when Circle has no record of it', async () => {
			const { gateway, call, sign } = setup();
			gateway.balance = BigInt(0);
			const answer = await call({ signature: await sign() });

			expect(answer.status).toBe(402);
			expect(answer.json?.error).toBe('insufficient_balance');
			expect(decode(answer.headers['PAYMENT-RESPONSE']).errorReason).toBe('insufficient_balance');
			expect(answer.run).toBeUndefined();
			expect(gateway.requests).toEqual([
				'GET /v1/x402/transfers',
				'POST /v1/x402/settle',
				'GET /v1/x402/transfers',
			]);
		});

		it('takes an HTTP 400 as a rejection', async () => {
			const { gateway, call, sign } = setup();
			gateway.settles = [{ status: 400, message: 'Invalid request' }];
			const answer = await call({ signature: await sign() });

			expect(answer.status).toBe(402);
			expect(answer.json?.error).toBe('Gateway answered HTTP 400: Invalid request');
			expect(settles(gateway)).toBe(1);
		});

		it('says used when Circle has a record of the signature', async () => {
			const { gateway, call, sign } = setup();
			const signature = await sign();
			gateway.lookups = ['answer', { body: { transfers: [record(signature)] } }];
			gateway.settles = [{ reject: 'insufficient_balance' }];
			const answer = await call({ signature });

			expect(answer.status).toBe(409);
			expect(answer.json?.transferId).toBe('earlier-transfer');
			expect(answer.run).toBeUndefined();
		});

		it.each([
			['the lookup then fails', { reject: 'insufficient_balance' }, ['answer', 'lost'] as const],
			['a nonce is called used with no record of it', { reject: 'nonce_already_used' }, []],
		])('never asks for a new signature when %s', async (_name, settle, lookups) => {
			const { gateway, call, sign, logger } = setup();
			gateway.settles = [settle];
			gateway.lookups = [...lookups];
			const answer = await call({ signature: await sign() });

			expect(answer.status).toBe(502);
			expect(answer.headers['PAYMENT-REQUIRED']).toBeUndefined();
			expect(answer.run).toBeUndefined();
			expect(logger.warn).toHaveBeenCalledOnce();
		});
	});

	describe('Gateway settle times out or errors', () => {
		it.each([
			['no answer', 'lost'],
			['HTTP 500', { status: 500, message: 'boom' }],
			['HTTP 429', { status: 429, message: 'slow down' }],
			['unexpected_error', 'unexpected'],
			['a success with no transfer ID', 'success-without-id'],
		] as const)(
			'sends the same signature again after %s, and runs once',
			async (_name, behaviour) => {
				const { gateway, call, sign } = setup();
				gateway.settles = [behaviour];
				const answer = await call({ signature: await sign() });

				expect(answer.status).toBe(200);
				expect(answer.run?.transferId).toBe(gateway.transfers[0].id);
				expect(gateway.settled).toHaveLength(2);
				expect(gateway.settled[1]).toEqual(gateway.settled[0]);
				expect(gateway.transfers).toHaveLength(1);
			},
		);

		it.each([
			['is then told the nonce is used', []],
			['gets no answer again', ['lost'] as const],
		])('runs on its own lost charge when the resend %s', async (_name, resend) => {
			const { gateway, call, sign } = setup();
			gateway.settles = ['accept-without-answer', ...resend];
			const answer = await call({ signature: await sign() });

			expect(answer.run?.transferId).toBe(gateway.transfers[0].id);
			expect(gateway.transfers).toHaveLength(1);
		});

		it.each(['received', 'batched', 'confirmed', 'completed'])(
			'counts the status "%s" as paid',
			async (status) => {
				const { gateway, call, sign } = setup();
				const signature = await sign();
				gateway.settles = ['lost', 'lost'];
				gateway.lookups = ['answer', { body: { transfers: [record(signature, { status })] } }];
				expect((await call({ signature })).run?.transferId).toBe('earlier-transfer');
			},
		);

		it.each<[string, Partial<FakeTransfer>]>([
			['another amount', { amount: '1' }],
			['another recipient', { toAddress: OTHER_BUYER.address }],
		])('does not run on a record with %s', async (_name, changes) => {
			const { gateway, call, sign } = setup();
			const signature = await sign();
			gateway.settles = ['lost', 'lost'];
			gateway.lookups = ['answer', { body: { transfers: [record(signature, changes)] } }];
			const answer = await call({ signature });

			expect(answer.status).toBe(409);
			expect(answer.run).toBeUndefined();
		});

		it.each([
			['nothing is recorded', ['lost', 'lost'] as const, ['answer'] as const],
			[
				'the resend is rejected and nothing is recorded',
				['lost', { reject: 'insufficient_balance' }] as const,
				['answer'] as const,
			],
			['the lookup fails too', ['lost', 'lost'] as const, ['answer', 'lost'] as const],
		])(
			'says not to sign a new payment when it cannot tell: %s',
			async (_name, behaviour, lookups) => {
				const { gateway, call, sign, logger } = setup();
				gateway.settles = [...behaviour];
				gateway.lookups = [...lookups];
				const signature = await sign();
				const answer = await call({ signature });

				expect(answer.status).toBe(502);
				expect(answer.json?.error).toContain('Do not sign a new payment');
				expect(answer.json?.nonce).toBe(decode(signature).payload.authorization.nonce);
				expect(answer.headers['PAYMENT-REQUIRED']).toBeUndefined();
				expect(answer.run).toBeUndefined();
				expect(settles(gateway)).toBe(2);
				expect(logger.warn).toHaveBeenCalledOnce();
			},
		);
	});

	describe('The nonce lookup before settle fails', () => {
		it.each([
			['no answer', 'lost'],
			['HTTP 500', { status: 500, message: 'boom' }],
			['HTTP 429', { status: 429, message: 'slow down' }],
			['an answer with no transfers', { body: {} }],
			['a transfer it cannot read', { body: { transfers: [{ id: 'x' }] } }],
		] as const)(
			'does not settle after %s, and replies 503 with Retry-After',
			async (_name, behaviour) => {
				const { gateway, call, sign, logger } = setup();
				const signature = await sign();
				gateway.lookups = [behaviour];
				const answer = await call({ signature });

				expect(answer.status).toBe(503);
				expect(answer.headers['Retry-After']).toBe('5');
				expect(answer.json?.error).toContain('Retry with the same payment signature');
				expect(answer.run).toBeUndefined();
				expect(settles(gateway)).toBe(0);
				expect(logger.warn).toHaveBeenCalledOnce();

				// The retry the reply asks for.
				expect((await call({ signature })).run).toBeDefined();
			},
		);
	});

	describe('An already-used signature has a failed or unknown status', () => {
		it.each(['failed', 'something-new'])('does not run on "%s"', async (status) => {
			const { gateway, call, sign } = setup();
			const signature = await sign();
			gateway.transfers.push(record(signature, { status }));
			const answer = await call({ signature });

			expect(answer.status).toBe(409);
			expect(answer.json?.status).toBe(status);
			expect(answer.run).toBeUndefined();
			expect(settles(gateway)).toBe(0);
		});

		it.each(['failed', 'something-new'])(
			'does not run on "%s" after a settle with no answer',
			async (status) => {
				const { gateway, call, sign } = setup();
				const signature = await sign();
				gateway.settles = ['lost', 'lost'];
				gateway.lookups = ['answer', { body: { transfers: [record(signature, { status })] } }];
				const answer = await call({ signature });

				expect(answer.status).toBe(409);
				expect(answer.run).toBeUndefined();
			},
		);
	});

	describe('Workflow fails after payment', () => {
		it('has the transfer ID and the payer in the trigger output', async () => {
			const { gateway, call, sign } = setup({ parameters: { replyMode: 'wait' } });
			const { run } = await call({ signature: await sign() });
			expect(run).toMatchObject({
				payer: BUYER.address,
				transferId: gateway.transfers[0].id,
			});
		});
	});

	describe('Pay-to-Run workflow runs past 100 seconds on n8n Cloud', () => {
		it('in receipt mode has replied before the workflow starts', async () => {
			const { call, sign } = setup();
			const answer = await call({ signature: await sign() });
			// n8n starts the run only after the method returns, and the reply is already written.
			expect(answer.status).toBe(200);
			expect(answer.run).toBeDefined();
		});
	});

	describe('The same payment is presented twice', () => {
		it('finds it before settle and does not run', async () => {
			const { gateway, call, sign } = setup();
			const signature = await sign();
			await call({ signature });
			gateway.requests.length = 0;

			expect((await call({ signature })).status).toBe(409);
			expect(gateway.requests).toEqual(['GET /v1/x402/transfers']);
		});
	});

	describe('One signature is sent to two workflows at the same instant, with a timeout at that moment', () => {
		/** The node as a second n8n process would load it, sharing nothing in memory. */
		async function anotherProcess() {
			vi.resetModules();
			// It reads the same network values as this one.
			const { NETWORKS: reloaded } = await import('../../core/network');
			Object.assign(reloaded.testnet, testnet);
			const loaded = await import('./ArcPayToRun.node');
			return new loaded.ArcPayToRun();
		}

		it('runs once in one n8n process: the other request is told to wait', async () => {
			const gateway = new FakeNanopayments();
			const first = workflow(gateway, { id: 'first' });
			const second = workflow(gateway, { id: 'second' });
			const signature = await first.sign();
			gateway.settles = ['lost'];
			const answers = await Promise.all([first.call({ signature }), second.call({ signature })]);

			expect(answers.filter((answer) => answer.run !== undefined)).toHaveLength(1);
			const [turnedAway] = answers.filter((answer) => answer.run === undefined);
			expect(turnedAway.status).toBe(409);
			expect(turnedAway.headers['Retry-After']).toBeDefined();
			expect(turnedAway.json?.error).toContain('Do not sign a new payment');
			expect(gateway.transfers).toHaveLength(1);
		});

		it('can still give one extra run across two n8n processes (known limit)', async () => {
			const gateway = new FakeNanopayments();
			const first = workflow(gateway, { id: 'first' });
			const second = workflow(gateway, { id: 'second', node: await anotherProcess() });
			const signature = await first.sign();
			// Both look up before either charge; the second one's settle gets no answer.
			gateway.settles = ['accept', 'lost'];
			const answers = await Promise.all([first.call({ signature }), second.call({ signature })]);

			expect(answers.filter((answer) => answer.run !== undefined)).toHaveLength(2);
			expect(gateway.transfers).toHaveLength(1);
		});

		it('does not take another process’s charge for its own after a refused settle', async () => {
			const gateway = new FakeNanopayments();
			const first = workflow(gateway, { id: 'first' });
			const second = workflow(gateway, { id: 'second', node: await anotherProcess() });
			const signature = await first.sign();
			// Circle refuses the first request's settle outright, and takes the second's.
			gateway.settles = [{ status: 429, message: 'Too Many Requests' }, 'accept'];
			const answers = await Promise.all([first.call({ signature }), second.call({ signature })]);

			expect(answers.filter((answer) => answer.run !== undefined)).toHaveLength(1);
			expect(answers[0].status).toBe(409);
			expect(gateway.transfers).toHaveLength(1);
		});

		it('frees the signature when its request ends, however it ends', async () => {
			const gateway = new FakeNanopayments();
			const { call, sign } = workflow(gateway);
			const signature = await sign();
			gateway.lookups = ['lost'];

			expect((await call({ signature })).status).toBe(503);
			expect((await call({ signature })).run).toBeDefined();
		});
	});
});

describe('settings', () => {
	it.each<[string, Workflow]>([
		['no price', { parameters: { price: '' } }],
		['a price of zero', { parameters: { price: '0' } }],
		['a price below 0.000001', { parameters: { price: '0.0000001' } }],
		['a price that is not a number', { parameters: { price: 'free' } }],
		['no receiving address', { credential: { receivingAddress: '' } }],
		['an unknown network', { credential: { network: 'devnet' } }],
	])('%s stops activation and charges nobody', async (_name, options) => {
		const { gateway, node, hook, call, logger } = setup(options);
		await expect(node.webhookMethods.default.checkExists.call(hook)).rejects.toThrow(
			NodeOperationError,
		);

		const answer = await call();
		expect(answer.status).toBe(500);
		expect(answer.run).toBeUndefined();
		expect(answer.result).toEqual({ noWebhookResponse: true });
		expect(gateway.requests).toEqual([]);
		expect(logger.error).toHaveBeenCalledOnce();
	});

	it('that can charge need nothing registered elsewhere', async () => {
		const { node, hook } = setup();
		const methods = node.webhookMethods.default;
		expect(await methods.checkExists.call(hook)).toBe(true);
		expect(await methods.create.call(hook)).toBe(true);
		expect(await methods.delete.call(hook)).toBe(true);
	});

	it('receipt mode is the default, and the node writes its own replies', () => {
		const { description } = new ArcPayToRun();
		expect(description.properties.find((entry) => entry.name === 'replyMode')?.default).toBe(
			'receipt',
		);
		expect(description.webhooks).toEqual([
			{ name: 'default', httpMethod: 'POST', responseMode: 'lastNode', path: 'pay' },
		]);
	});
});
