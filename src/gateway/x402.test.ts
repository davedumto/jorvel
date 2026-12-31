import { describe, expect, it } from 'vitest';

import { NETWORKS } from '../core/network';
import {
	encodeHeader,
	MIN_VALIDITY_SECONDS,
	parsePrice,
	paymentRequired,
	paymentRequirements,
	readPayment,
	requirementsProblem,
} from './x402';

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
const PAYMENT = { x402Version: 2, payload: { authorization, signature: '0x1234' } };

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
	it('keeps only the authorization and the signature', () => {
		const header = encodeHeader({
			...PAYMENT,
			accepted: { amount: '1' },
			resource: { url: 'https://elsewhere.example' },
			payload: { ...PAYMENT.payload, authorization: { ...authorization, extra: 'x' } },
		});
		expect(readPayment(header)).toEqual({ authorization, signature: '0x1234' });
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

describe('what an authorization can pay for', () => {
	it('pays when recipient, amount and lifetime match', () => {
		expect(requirementsProblem(authorization, requirements, 1000.9)).toBeUndefined();
	});

	it.each([
		['address_mismatch', { to: `0x${'22'.repeat(20)}` }, 1000],
		['amount_mismatch', { value: '10001' }, 1000],
		['amount_mismatch', { value: '9999' }, 1000],
		['authorization_validity_too_short', {}, 1001],
	])('reports %s', (problem, change, now) => {
		expect(requirementsProblem({ ...authorization, ...change }, requirements, now)).toBe(problem);
	});
});
