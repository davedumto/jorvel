/** Exact amounts: a bigint count of base units plus the number of decimals. Never floating point. */
export type Decimals = 6 | 18;

export interface Amount {
	readonly units: bigint;
	readonly decimals: Decimals;
}

export class MoneyError extends Error {
	constructor(message: string) {
		super(message);
		this.name = 'MoneyError';
	}
}

const ZERO = BigInt(0);
const MAX_UINT256 = (BigInt(1) << BigInt(256)) - BigInt(1);

function scale(places: number): bigint {
	return BigInt(`1${'0'.repeat(places)}`);
}

function assertDecimals(decimals: number): void {
	if (decimals !== 6 && decimals !== 18) {
		throw new MoneyError(`Unsupported decimals: ${decimals}. Use 6 or 18.`);
	}
}

export function amountFromUnits(units: bigint, decimals: Decimals): Amount {
	assertDecimals(decimals);
	if (typeof units !== 'bigint') throw new MoneyError('Base units must be a bigint.');
	if (units < ZERO) throw new MoneyError('An amount cannot be negative.');
	if (units > MAX_UINT256) throw new MoneyError('The amount is too large for a token balance.');
	return { units, decimals };
}

/** Parses a plain decimal string, such as "5.004217". */
export function parseAmount(text: unknown, decimals: Decimals): Amount {
	assertDecimals(decimals);
	if (typeof text !== 'string') {
		throw new MoneyError(`An amount must be a string, not a ${typeof text}.`);
	}
	if (text === '') throw new MoneyError('The amount is empty.');
	if (text.startsWith('-')) throw new MoneyError(`An amount cannot be negative: "${text}".`);
	if (/^[\d.]+[eE][+-]?\d+$/.test(text)) {
		throw new MoneyError(`Exponent notation is not allowed: "${text}".`);
	}
	const match = /^(\d+)(?:\.(\d+))?$/.exec(text);
	if (match === null) {
		throw new MoneyError(`Not a decimal number: "${text}". Write it like 5 or 5.004217.`);
	}
	const [, whole, fraction = ''] = match;
	if (fraction.length > decimals) {
		throw new MoneyError(`Too many decimal places in "${text}": at most ${decimals}.`);
	}
	return amountFromUnits(BigInt(whole + fraction.padEnd(decimals, '0')), decimals);
}

/** The one standard form: no sign, no exponent, no leading or trailing zeros that carry no value. */
export function formatAmount(amount: Amount): string {
	const { units, decimals } = amountFromUnits(amount.units, amount.decimals);
	const digits = units.toString().padStart(decimals + 1, '0');
	const whole = digits.slice(0, -decimals);
	const fraction = digits.slice(-decimals).replace(/0+$/, '');
	return fraction === '' ? whole : `${whole}.${fraction}`;
}

/**
 * Converts an 18-decimal amount to 6 decimals, rounding down, and keeps the exact value beside it.
 * Use the exact value for any decision about money.
 */
export function toSixDecimals(exact: Amount): { sixDecimals: Amount; exact: Amount } {
	if (exact.decimals !== 18) {
		throw new MoneyError(`Expected an 18-decimal amount, got ${exact.decimals} decimals.`);
	}
	return { sixDecimals: amountFromUnits(exact.units / scale(12), 6), exact };
}

function unitsAt18(amount: Amount): bigint {
	return amount.units * scale(18 - amount.decimals);
}

export function compareAmounts(a: Amount, b: Amount): -1 | 0 | 1 {
	const difference = unitsAt18(a) - unitsAt18(b);
	if (difference === ZERO) return 0;
	return difference < ZERO ? -1 : 1;
}

/** Adds two amounts exactly. The result has the larger number of decimals. */
export function addAmounts(a: Amount, b: Amount): Amount {
	const decimals: Decimals = a.decimals === 18 || b.decimals === 18 ? 18 : 6;
	const sum = unitsAt18(a) + unitsAt18(b);
	return amountFromUnits(sum / scale(18 - decimals), decimals);
}
