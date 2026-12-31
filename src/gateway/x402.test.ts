import { describe, expect, it } from 'vitest';

import { NETWORKS } from '../core/network';
import {
	encodeHeader,
	lifetimeProblem,
	MIN_VALIDITY_SECONDS,
	parsePrice,
	paymentProblem,
	paymentRequired,
	paymentRequirements,
	readPayment,
} from './x402';
import type { ReadPayment } from './x402';
import { payer } from './testing/fake-nanopayments';
import type { PaymentChanges } from './testing/fake-nanopayments';

const SELLER = '0x3Ea511d054CeEBC85794977E9Ad63B63BE877C20';
const requirements = paymentRequirements(NETWORKS.testnet, parsePrice('0.01'), SELLER);
const authorization = {
	from: `0x${'11'.repeat(20)}`,
	to: SELLER.toLowerCase(),
	value: '10000',
	validAfter: '0',
	validBefore: String(1000 + MIN_VALIDITY_SECONDS),
	nonce: `0x${'ab'.repeat(32)}`,
};
const accepted = { network: requirements.network, asset: requirements.asset };
const PAYMENT = { x402Version: 2, accepted, payload: { authorization, signature: '0x1234' } };

describe('the price', () => {
	it.each([
		['0.000001', BigInt(1)],
		[' 0.01 ', BigInt(10000)],
		['12', BigInt(12_000_000)],
		[0.5, BigInt(500000)],
	])('reads %j', (value, units) => {
		expect(parsePrice(value).units).toBe(units);
	});

	it.each(['0', '0.0', '0.0000001', '-1', '1e-6', '', 'free', undefined, null])(
		'refuses %j',
		(value) => {
			expect(() => parsePrice(value)).toThrow();
		},
	);
});

describe('the headers', () => {
	it('encodes text that is not ASCII', () => {
		const body = paymentRequired(requirements, {
			url: 'https://a.example/pay',
			description: 'Ìròyìn ojú ọjọ́ ✓',
			mimeType: 'application/json',
		});
		expect(JSON.parse(Buffer.from(encodeHeader(body), 'base64').toString('utf8'))).toEqual(body);
	});
});

describe('reading a payment', () => {
	it('keeps the authorization and the signature, and what to check them against', () => {
		const header = encodeHeader({
			...PAYMENT,
			accepted: { ...accepted, amount: '1' },
			resource: { url: 'https://elsewhere.example' },
			payload: { ...PAYMENT.payload, authorization: { ...authorization, extra: 'x' } },
		});
		expect(readPayment(header)).toEqual({
			signed: { authorization, signature: '0x1234' },
			network: requirements.network,
			asset: requirements.asset,
		});
	});

	const withField = (field: string, value: unknown) => ({
		...PAYMENT,
		payload: { ...PAYMENT.payload, authorization: { ...authorization, [field]: value } },
	});

	it.each<[string, unknown, string]>([
		['null', null, 'not base64-encoded JSON'],
		['a string', 'hello', 'not base64-encoded JSON'],
		['version 1', { ...PAYMENT, x402Version: 1 }, 'version 2'],
		['no payload', { x402Version: 2 }, 'no authorization'],
		['no accepted option', { ...PAYMENT, accepted: undefined }, 'which network and asset'],
		['no network', { ...PAYMENT, accepted: { asset: requirements.asset } }, 'which network'],
		[
			'an asset that is not text',
			{ ...PAYMENT, accepted: { ...accepted, asset: 1 } },
			'which network and asset',
		],
		[
			'a null authorization',
			{ x402Version: 2, payload: { authorization: null } },
			'no authorization',
		],
		['a short from', withField('from', '0x12'), '"from"'],
		['no to', withField('to', undefined), '"to"'],
		['a number as value', withField('value', 10000), '"value"'],
		['a negative validAfter', withField('validAfter', '-1'), '"validAfter"'],
		['a decimal validBefore', withField('validBefore', '1.5'), '"validBefore"'],
		['a short nonce', withField('nonce', '0xab'), '"nonce"'],
		['no signature', { x402Version: 2, payload: { authorization } }, 'no signature'],
		[
			'a signature that is not hex',
			{ x402Version: 2, payload: { authorization, signature: '0xzz' } },
			'no signature',
		],
	])('refuses %s', (_name, value, problem) => {
		expect(readPayment(encodeHeader(value))).toEqual({
			problem: expect.stringContaining(problem),
		});
	});

	it('refuses a header that is not base64 JSON', () => {
		expect(readPayment('%%%')).toEqual({ problem: expect.stringContaining('base64') });
	});
});

describe('what a signed payment can pay for', () => {
	const buyer = payer(`0x${'47'.repeat(32)}`);
	const resource = {
		url: 'https://a.example/pay',
		description: 'One report',
		mimeType: 'application/json' as const,
	};
	/** As the node reads it, signed by viem. */
	const read = async (changes: PaymentChanges = {}) =>
		readPayment(await buyer.sign(requirements, resource, changes)) as ReadPayment;

	it('passes what was signed for these requirements', async () => {
		expect(paymentProblem(await read(), requirements)).toBeUndefined();
	});

	it('passes addresses written in another case', async () => {
		const lower = await read({ accepted: { asset: requirements.asset.toLowerCase() } });
		expect(paymentProblem(lower, { ...requirements, payTo: SELLER.toLowerCase() })).toBeUndefined();
	});

	it.each<[string, PaymentChanges]>([
		['address_mismatch', { to: `0x${'22'.repeat(20)}` }],
		['amount_mismatch', { value: '10001' }],
		['amount_mismatch', { value: '9999' }],
		['unsupported_network', { accepted: { network: 'eip155:1' } }],
		['unsupported_asset', { accepted: { asset: `0x${'33'.repeat(20)}` } }],
	])('reports %s', async (problem, changes) => {
		expect(paymentProblem(await read(changes), requirements)).toBe(problem);
	});

	it.each(['from', 'validAfter', 'validBefore', 'nonce'] as const)(
		'reports a signature that no longer covers %s',
		async (field) => {
			const { signed, ...rest } = await read();
			const value = signed.authorization[field];
			const changed =
				field === 'from' || field === 'nonce'
					? `${value.slice(0, -1)}${value.endsWith('1') ? '2' : '1'}`
					: `${value}0`;
			const authorization = { ...signed.authorization, [field]: changed };
			const altered = { ...rest, signed: { ...signed, authorization } };

			expect(paymentProblem(altered, requirements)).toBe('invalid_signature');
		},
	);

	// The reply to amount_mismatch speaks of a signature that may have been charged.
	it('reports amount_mismatch only for a correctly signed payment', async () => {
		const { signed, ...rest } = await read({ value: '9999' });
		const signature = `0x${'00'.repeat(65)}`;
		const altered = { ...rest, signed: { ...signed, signature } };

		expect(paymentProblem(altered, requirements)).toBe('invalid_signature');
	});

	it.each(['value', 'validAfter', 'validBefore'] as const)(
		'refuses a %s past the largest uint256',
		async (field) => {
			const { signed, ...rest } = await read();
			const authorization = { ...signed.authorization, [field]: '9'.repeat(78) };
			const altered = { ...rest, signed: { ...signed, authorization } };

			expect(paymentProblem(altered, requirements)).toBe('invalid_payload');
		},
	);
});

describe('how long an authorization lasts', () => {
	it('is enough at exactly 7 days', () => {
		expect(lifetimeProblem(authorization, 1000.9)).toBeUndefined();
	});

	it('is too short a second under', () => {
		expect(lifetimeProblem(authorization, 1001)).toBe('authorization_validity_too_short');
	});
});
