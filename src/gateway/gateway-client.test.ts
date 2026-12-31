import { describe, expect, it } from 'vitest';
import { formatAmount } from '../core/money';
import { createGatewayClient, GatewayError } from './gateway-client';
import type { HttpRequest, HttpResponse } from './gateway-client';

const URL_BASE = 'https://gateway.example';
const DEPOSITOR = '0x1111111111111111111111111111111111111111';

/** A client whose every request gets one answer. */
function client(answer: HttpResponse | Error) {
	const requests: HttpRequest[] = [];
	const gateway = createGatewayClient(URL_BASE, async (request) => {
		requests.push(request);
		if (answer instanceof Error) throw answer;
		return answer;
	});
	return { gateway, requests };
}
const ok = (body: unknown) => client({ status: 200, body });

const SPEC = {
	version: 1,
	sourceDomain: 26,
	destinationDomain: 26,
	sourceContract: '0x01',
	destinationContract: '0x02',
	sourceToken: '0x03',
	destinationToken: '0x04',
	sourceDepositor: '0x05',
	destinationRecipient: '0x06',
	sourceSigner: '0x07',
	destinationCaller: '0x08',
	value: BigInt(500000),
	salt: '0x09',
	hookData: '0x',
};

describe('the Gateway client', () => {
	it('reads a balance', async () => {
		const { gateway, requests } = ok({ balances: [{ balance: '1.250000' }] });

		expect(formatAmount(await gateway.balance(DEPOSITOR, 26))).toBe('1.25');
		expect(requests).toEqual([
			{
				method: 'POST',
				url: `${URL_BASE}/v1/balances`,
				body: { token: 'USDC', sources: [{ domain: 26, depositor: DEPOSITOR }] },
			},
		]);
	});

	it('asks for an estimate with the mint forwarded, and amounts as strings', async () => {
		const { gateway, requests } = ok({
			body: [{ burnIntent: { maxBlockHeight: '900', maxFee: '25193' } }],
			fees: { total: '0.025193' },
		});
		const estimate = await gateway.estimate(SPEC);

		expect(estimate).toEqual({
			maxBlockHeight: BigInt(900),
			maxFee: BigInt(25193),
			fee: { units: BigInt(25193), decimals: 6 },
		});
		expect(requests[0].url).toBe(`${URL_BASE}/v1/estimate?enableForwarder=true`);
		expect(requests[0].body).toEqual([{ spec: { ...SPEC, value: '500000' } }]);
		expect(() => JSON.stringify(requests[0].body)).not.toThrow();
	});

	it('submits a signed intent and returns the transfer ID', async () => {
		const { gateway, requests } = client({ status: 201, body: { transferId: 'abc' } });
		const intent = { maxBlockHeight: BigInt(900), maxFee: BigInt(25193), spec: SPEC };

		await expect(gateway.transfer(intent, '0xsig')).resolves.toBe('abc');
		expect(requests[0].url).toBe(`${URL_BASE}/v1/transfer?enableForwarder=true`);
		expect(requests[0].body).toEqual([
			{
				burnIntent: {
					maxBlockHeight: '900',
					maxFee: '25193',
					spec: { ...SPEC, value: '500000' },
				},
				signature: '0xsig',
			},
		]);
	});

	it('reads a transfer’s state', async () => {
		const full = ok({
			status: 'failed',
			transactionHash: '0xabc',
			forwardingDetails: { forwardingEnabled: true, failureReason: 'out of gas' },
			fees: { total: '0.02' },
		});
		await expect(full.gateway.transferState('a/b')).resolves.toEqual({
			status: 'failed',
			transactionHash: '0xabc',
			failureReason: 'out of gas',
			fee: { units: BigInt(20000), decimals: 6 },
		});
		expect(full.requests[0]).toMatchObject({ method: 'GET', url: `${URL_BASE}/v1/transfer/a%2Fb` });

		const bare = ok({ status: 'pending' });
		await expect(bare.gateway.transferState('x')).resolves.toEqual({ status: 'pending' });
	});

	it.each([
		[
			'a 400 with a reason',
			{ status: 400, body: { message: 'Invalid signature' } },
			'HTTP 400: Invalid signature',
			true,
		],
		['a 429', { status: 429, body: 'slow down' }, 'HTTP 429', true],
		['a 500', { status: 500, body: null }, 'HTTP 500', false],
		['a redirect', { status: 302, body: undefined }, 'HTTP 302', false],
	])('reports %s, and whether Gateway can have acted', async (_name, answer, message, refused) => {
		const read = client(answer).gateway.transferState('x');

		await expect(read).rejects.toThrow(message);
		await expect(client(answer).gateway.transferState('x')).rejects.toMatchObject({ refused });
	});

	it('reports a request with no answer as one Gateway may have taken', async () => {
		const { gateway } = client(new Error('socket hang up'));

		await expect(gateway.transferState('x')).rejects.toThrow(
			'Gateway did not answer: socket hang up',
		);
		await expect(gateway.transferState('x')).rejects.toMatchObject({ refused: false });
	});

	it.each([
		['balance', 'text', 'no balances'],
		['balance', { balances: 'none' }, 'no balance'],
		['balance', { balances: [] }, 'no balance'],
		['estimate', { body: [{}], fees: {} }, 'no burn intent'],
		['estimate', { body: [{ burnIntent: {} }] }, 'no fees'],
		['estimate', { body: [{ burnIntent: { maxFee: '1' } }], fees: {} }, 'no maxBlockHeight'],
		[
			'estimate',
			{ body: [{ burnIntent: { maxBlockHeight: '1', maxFee: '0.5' } }], fees: {} },
			'maxFee is not a number',
		],
		['transfer', { transferId: '' }, 'no transferId'],
		['transferState', { status: 'lost' }, 'Unknown transfer status: "lost"'],
		['transferState', [], 'no transfer'],
	])('refuses a malformed %s answer', async (operation, body, message) => {
		const { gateway } = ok(body);
		const calls: Record<string, () => Promise<unknown>> = {
			balance: () => gateway.balance(DEPOSITOR, 26),
			estimate: () => gateway.estimate(SPEC),
			transfer: () =>
				gateway.transfer({ maxBlockHeight: BigInt(1), maxFee: BigInt(1), spec: SPEC }, '0x'),
			transferState: () => gateway.transferState('x'),
		};

		await expect(calls[operation]()).rejects.toThrow(message);
		await expect(calls[operation]()).rejects.toThrow(GatewayError);
	});
});

describe('asking about a transfer spec', () => {
	const HASH = `0x${'ab'.repeat(32)}`;

	it('is true when Gateway returns it', async () => {
		const { gateway, requests } = ok({ version: 1 });

		await expect(gateway.knowsTransferSpec(HASH)).resolves.toBe(true);
		expect(requests).toEqual([
			{ method: 'GET', url: `${URL_BASE}/v1/transferSpec/${HASH}`, body: undefined },
		]);
	});

	it('is false on 404', async () => {
		const { gateway } = client({ status: 404, body: { message: 'not found' } });
		await expect(gateway.knowsTransferSpec(HASH)).resolves.toBe(false);
	});

	it.each([
		['a refusal', { status: 400, body: { message: 'Invalid hash' } }, 'HTTP 400: Invalid hash'],
		['a server error', { status: 503, body: undefined }, 'HTTP 503'],
		['an answer that is not a spec', { status: 200, body: 'ok' }, 'no transfer spec'],
		['no answer', new Error('timeout'), 'did not answer: timeout'],
	])('fails on %s', async (_name, answer, message) => {
		const { gateway } = client(answer);
		await expect(gateway.knowsTransferSpec(HASH)).rejects.toThrow(message);
	});
});

describe('the Nanopayments calls', () => {
	const NONCE = `0x${'cd'.repeat(32)}`;
	const TRANSFER = {
		id: 'transfer-1',
		status: 'received',
		fromAddress: DEPOSITOR,
		toAddress: `0x${'22'.repeat(20)}`,
		amount: '10000',
		nonce: NONCE,
		sendingNetwork: 'eip155:5042002',
	};
	const PAYLOAD = { x402Version: 2 } as never;
	const REQUIREMENTS = { scheme: 'exact' } as never;

	it('looks transfers up by payer and nonce', async () => {
		const { gateway, requests } = ok({ transfers: [TRANSFER] });

		await expect(gateway.findPayments(DEPOSITOR, NONCE)).resolves.toEqual([
			{
				id: 'transfer-1',
				status: 'received',
				from: DEPOSITOR,
				to: TRANSFER.toAddress,
				amount: BigInt(10000),
				nonce: NONCE,
				network: 'eip155:5042002',
			},
		]);
		expect(requests[0].url).toBe(`${URL_BASE}/v1/x402/transfers?from=${DEPOSITOR}&nonce=${NONCE}`);
	});

	it('matches payer and nonce in either case, and drops any other record', async () => {
		const { gateway } = ok({
			transfers: [
				{ ...TRANSFER, fromAddress: `0x${'33'.repeat(20)}` },
				{ ...TRANSFER, nonce: `0x${'ee'.repeat(32)}` },
				TRANSFER,
			],
		});
		const found = await gateway.findPayments(DEPOSITOR, NONCE.toUpperCase().replace('0X', '0x'));
		expect(found.map((transfer) => transfer.id)).toEqual(['transfer-1']);
	});

	it.each([
		['no list', {}, 'no transfers'],
		['an entry that is not a transfer', { transfers: [1] }, 'no transfer'],
		[
			'an amount that is not a number',
			{ transfers: [{ ...TRANSFER, amount: '1.5' }] },
			'not a number',
		],
		['a transfer with no status', { transfers: [{ ...TRANSFER, status: undefined }] }, 'status'],
	])('refuses a lookup answer with %s', async (_name, body, message) => {
		await expect(ok(body).gateway.findPayments(DEPOSITOR, NONCE)).rejects.toThrow(message);
	});

	it('posts the payload with the requirements, and returns the transfer ID', async () => {
		const { gateway, requests } = ok({ success: true, transaction: 'transfer-1' });

		await expect(gateway.settle(PAYLOAD, REQUIREMENTS)).resolves.toEqual({
			success: true,
			transferId: 'transfer-1',
		});
		expect(requests).toEqual([
			{
				method: 'POST',
				url: `${URL_BASE}/v1/x402/settle`,
				body: { paymentPayload: PAYLOAD, paymentRequirements: REQUIREMENTS },
			},
		]);
	});

	it('returns a rejection with its reason', async () => {
		const { gateway } = ok({ success: false, errorReason: 'insufficient_balance' });
		await expect(gateway.settle(PAYLOAD, REQUIREMENTS)).resolves.toEqual({
			success: false,
			reason: 'insufficient_balance',
		});
	});

	it.each([
		['unexpected_error', { success: false, errorReason: 'unexpected_error' }, 'unexpected_error'],
		['no success field', {}, 'no success'],
		['a success with no transfer ID', { success: true }, 'no transaction'],
		['a rejection with no reason', { success: false }, 'no errorReason'],
	])('does not take %s for a clear answer', async (_name, body, message) => {
		await expect(ok(body).gateway.settle(PAYLOAD, REQUIREMENTS)).rejects.toThrow(message);
	});
});

describe('settle answered with an HTTP status', () => {
	const settle = (status: number) =>
		client({ status, body: { message: 'Invalid request' } }).gateway.settle(
			{} as never,
			{} as never,
		);

	it('takes 400 as a rejection', async () => {
		await expect(settle(400)).resolves.toEqual({
			success: false,
			reason: 'Gateway answered HTTP 400: Invalid request',
		});
	});

	it.each([401, 429, 500, 503])('takes %i as no answer', async (status) => {
		await expect(settle(status)).rejects.toThrow(`HTTP ${status}`);
	});
});
