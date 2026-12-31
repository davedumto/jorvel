import { describe, expect, it } from 'vitest';
import type { Decimals } from './money';
import {
	addAmounts,
	amountFromUnits,
	compareAmounts,
	formatAmount,
	MoneyError,
	parseAmount,
	toSixDecimals,
} from './money';

const units = (text: string, decimals: Decimals) => parseAmount(text, decimals).units;

describe('parseAmount', () => {
	it.each([
		['5', 6, '5000000'],
		['5.004217', 6, '5004217'],
		['0', 6, '0'],
		['0.000001', 6, '1'],
		['007.10', 6, '7100000'],
		['0.000000000000000001', 18, '1'],
		['123456789012345678.123456789012345678', 18, '123456789012345678123456789012345678'],
	] as const)('reads %s at %i decimals', (text, decimals, expected) => {
		expect(units(text, decimals).toString()).toBe(expected);
	});

	it.each([
		[5, /must be a string, not a number/],
		[BigInt(5), /not a bigint/],
		[undefined, /not a undefined/],
		[null, /must be a string/],
		['', /empty/],
		['-1', /negative/],
		['-0', /negative/],
		['1e6', /Exponent/],
		['1.5E-3', /Exponent/],
		['+1', /Not a decimal number/],
		[' 1', /Not a decimal number/],
		['1 ', /Not a decimal number/],
		['1,5', /Not a decimal number/],
		['.5', /Not a decimal number/],
		['1.', /Not a decimal number/],
		['1.2.3', /Not a decimal number/],
		['0x10', /Not a decimal number/],
		['Infinity', /Not a decimal number/],
		['NaN', /Not a decimal number/],
		['1.0000000', /at most 6/],
		['0.0000001', /at most 6/],
	])('rejects %s', (input, message) => {
		expect(() => parseAmount(input, 6)).toThrow(MoneyError);
		expect(() => parseAmount(input, 6)).toThrow(message);
	});

	it('rejects 19 places at 18 decimals', () => {
		expect(() => parseAmount('0.0000000000000000001', 18)).toThrow(/at most 18/);
	});

	it('rejects an amount larger than a token can hold', () => {
		expect(() => parseAmount('9'.repeat(80), 6)).toThrow(/too large/);
	});

	it('rejects other decimals', () => {
		expect(() => parseAmount('1', 8 as Decimals)).toThrow(/Unsupported decimals: 8/);
	});
});

describe('amountFromUnits', () => {
	it('rejects negative and non-bigint units', () => {
		expect(() => amountFromUnits(BigInt(-1), 6)).toThrow(/negative/);
		expect(() => amountFromUnits(1 as unknown as bigint, 6)).toThrow(/must be a bigint/);
	});
});

describe('formatAmount', () => {
	it.each([
		['0', 6, '0'],
		['1', 6, '0.000001'],
		['5000000', 6, '5'],
		['5004217', 6, '5.004217'],
		['7100000', 6, '7.1'],
		['100000000', 6, '100'],
		['1', 18, '0.000000000000000001'],
		['1000000000000000000', 18, '1'],
	] as const)('writes %s units at %i decimals as %s', (raw, decimals, expected) => {
		expect(formatAmount({ units: BigInt(raw), decimals })).toBe(expected);
	});

	it('round-trips through parseAmount', () => {
		for (const text of ['0', '1', '0.5', '5.004217', '1000000.000001']) {
			expect(formatAmount(parseAmount(text, 6))).toBe(text);
		}
	});

	it('refuses an invalid amount', () => {
		expect(() => formatAmount({ units: BigInt(-1), decimals: 6 })).toThrow(/negative/);
	});
});

describe('toSixDecimals', () => {
	it('rounds down and keeps the exact value', () => {
		const exact = parseAmount('1.234567999999999999', 18);
		const result = toSixDecimals(exact);
		expect(formatAmount(result.sixDecimals)).toBe('1.234567');
		expect(result.exact).toBe(exact);
	});

	it('gives zero for dust while the exact value stays', () => {
		const result = toSixDecimals(parseAmount('0.000000999999999999', 18));
		expect(result.sixDecimals.units).toBe(BigInt(0));
		expect(result.exact.units).toBe(BigInt('999999999999'));
	});

	it('refuses a 6-decimal amount', () => {
		expect(() => toSixDecimals(parseAmount('1', 6))).toThrow(/Expected an 18-decimal/);
	});
});

describe('compareAmounts', () => {
	it.each([
		['1', 6, '1', 18, 0],
		['1', 6, '1.000000000000000001', 18, -1],
		['1.000000000000000001', 18, '1', 6, 1],
		['0', 6, '0', 6, 0],
		['2', 6, '10', 6, -1],
	] as const)('compares %s (%i) with %s (%i)', (a, aDecimals, b, bDecimals, expected) => {
		expect(compareAmounts(parseAmount(a, aDecimals), parseAmount(b, bDecimals))).toBe(expected);
	});
});

describe('addAmounts', () => {
	it.each([
		['0.1', 6, '0.2', 6, '0.3', 6],
		['1', 6, '0.000000000000000001', 18, '1.000000000000000001', 18],
		['0.000000000000000001', 18, '1', 6, '1.000000000000000001', 18],
		['1', 18, '2', 18, '3', 18],
	] as const)('adds %s (%i) and %s (%i)', (a, aDecimals, b, bDecimals, sum, decimals) => {
		const result = addAmounts(parseAmount(a, aDecimals), parseAmount(b, bDecimals));
		expect(formatAmount(result)).toBe(sum);
		expect(result.decimals).toBe(decimals);
	});

	it('refuses a sum larger than a token can hold', () => {
		const max = amountFromUnits((BigInt(1) << BigInt(256)) - BigInt(1), 6);
		expect(() => addAmounts(max, max)).toThrow(/too large/);
	});
});
