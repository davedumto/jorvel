/**
 * Tests the example workflows' own code and wiring. It is dev tooling, kept here because running
 * a Code node's script needs `new Function`, which n8n's rules forbid in package code.
 */
import { readFileSync } from 'node:fs';
import { afterEach, describe, expect, it, vi } from 'vitest';

const read = (name) => JSON.parse(readFileSync(new URL(`../examples/${name}`, import.meta.url)));
const orderWorkflow = read('order.json');
const paymentWorkflow = read('payment.json');

/** Runs a Code node's script as n8n would, with the named nodes' output and the input items. */
function runCode(workflow, name, nodes, input) {
	const node = workflow.nodes.find((candidate) => candidate.name === name);
	const { jsCode } = node.parameters;
	const items = (rows) => ({
		all: () => rows.map((json) => ({ json })),
		first: () => ({ json: rows[0] }),
	});
	const script = new Function('$', '$input', jsCode);
	return script((node) => items([nodes[node]]), items(input))[0].json;
}

const later = new Date(Date.now() + 3_600_000).toISOString();
const order = (orderId, amount, more = {}) => ({
	orderId,
	amount,
	token: 'USDC',
	status: 'open',
	expiresAt: later,
	email: 'buyer@example.com',
	product: 'Starter pack',
	...more,
});

afterEach(() => {
	vi.restoreAllMocks();
});

describe('order example: the amount asked for', () => {
	const take = (product, open = []) =>
		runCode(
			orderWorkflow,
			'New order',
			{
				'Order form': { Product: product, Email: 'buyer@example.com' },
				'Shop settings': { expiryMinutes: 60 },
			},
			open,
		);
	/** Makes the script add this many millionths. */
	const extra = (...millionths) => {
		const random = vi.spyOn(Math, 'random');
		for (const value of millionths) random.mockReturnValueOnce((value - 0.5) / 9999);
	};

	it.each([
		['Starter pack', 1, '0.100001'],
		['Starter pack', 9999, '0.109999'],
		['Starter pack', 100, '0.1001'],
		['Team pack', 4217, '12.004217'],
	])('prices %s plus %i millionths at %s', (product, millionths, amount) => {
		extra(millionths);
		expect(take(product)).toMatchObject({ amount, token: 'USDC', status: 'open' });
	});

	it('does not give two open orders the same amount', () => {
		extra(5, 6);
		expect(take('Starter pack', [order('a', '0.100005')]).amount).toBe('0.100006');
	});

	it('refuses a product with no price', () => {
		expect(() => take('Nothing')).toThrow('No price for Nothing');
	});
});

describe('payment example: which order a payment is for', () => {
	const match = (payment, open) =>
		runCode(
			paymentWorkflow,
			'Match order',
			{ 'Arc Payment Trigger': { token: 'USDC', paymentKey: 'k', ...payment } },
			open,
		);
	const open = [order('ord-1', '0.100001'), order('ord-2', '0.100002')];

	it('matches the exact amount', () => {
		expect(match({ amount: '0.100002' }, open)).toMatchObject({ matched: true, orderId: 'ord-2' });
	});

	it.each(['0.100001', '0.5'])('matches by memo when %s covers the price', (amount) => {
		expect(match({ amount, memoText: 'ord-1' }, open)).toMatchObject({ orderId: 'ord-1' });
	});

	it('does not match by memo when the payment is short', () => {
		expect(match({ amount: '0.1', memoText: 'ord-1' }, open)).toMatchObject({ matched: false });
	});

	it.each([
		['another token', order('x', '1', { token: 'EURC' })],
		['an expired order', order('x', '1', { expiresAt: '2000-01-01T00:00:00Z' })],
		['a paid order', order('x', '1', { status: 'paid' })],
	])('does not match %s', (_, candidate) => {
		expect(match({ amount: '1', memoText: 'x' }, [candidate])).toMatchObject({ matched: false });
	});
});

describe('payment example: two payments cannot both deliver one order', () => {
	const { connections } = paymentWorkflow;
	const after = (name) => connections[name].main.map((output) => output.map((link) => link.node));

	it('marks the order paid only while it is open', () => {
		const mark = paymentWorkflow.nodes.find((node) => node.name === 'Mark paid');
		const { filters, matchType } = mark.parameters;
		expect(matchType).toBe('allConditions');
		expect(filters.conditions).toContainEqual(
			expect.objectContaining({ keyName: 'status', keyValue: 'open' }),
		);
		// Without this, a run that changed no row would end without reaching the alert.
		expect(mark).toMatchObject({ alwaysOutputData: true });
	});

	it('delivers only after the order was claimed', () => {
		expect(after('Order found?')).toEqual([['Mark paid'], ['Alert: no matching order']]);
		expect(after('Mark paid')).toEqual([['Claimed?']]);
		expect(after('Claimed?')).toEqual([['Deliver product'], ['Alert: order already paid']]);
		const intoDelivery = Object.keys(connections).filter((name) =>
			after(name).flat().includes('Deliver product'),
		);
		expect(intoDelivery).toEqual(['Claimed?']);
	});
});
