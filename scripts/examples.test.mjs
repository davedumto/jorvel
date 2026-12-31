/**
 * Tests the example workflows' own code and wiring. It is dev tooling, kept here because running
 * a Code node's script needs `new Function`, which n8n's rules forbid in package code.
 */
import { readFileSync } from 'node:fs';
import { afterEach, describe, expect, it, vi } from 'vitest';

const read = (name) => JSON.parse(readFileSync(new URL(`../examples/${name}`, import.meta.url)));
const orderWorkflow = read('order.json');
const paymentWorkflow = read('payment.json');

const nodeNamed = (workflow, name) => workflow.nodes.find((candidate) => candidate.name === name);
const connectedTo = (workflow, name) =>
	workflow.connections[name].main.map((output) => output.map((link) => link.node));

/** Runs a Code node's script as n8n would, with the named nodes' output and the input items. */
function runCode(workflow, name, nodes, input) {
	const { jsCode } = nodeNamed(workflow, name).parameters;
	const items = (rows) => ({
		all: () => rows.map((json) => ({ json })),
		first: () => ({ json: rows[0] }),
	});
	const script = new Function('$', '$input', jsCode);
	return script((node) => items([nodes[node]]), items(input))[0]?.json;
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

const SHOP = '0x3Ea511d054CeEBC85794977E9Ad63B63BE877C20';
const REFUND_FIELD = 'Refund address (optional: your own wallet, not an exchange)';
const takeOrder = (product, open = [], form = {}) =>
	runCode(
		orderWorkflow,
		'New order',
		{
			'Order form': { Product: product, Email: 'buyer@example.com', ...form },
			'Shop settings': { expiryMinutes: 60, shopAddress: SHOP },
		},
		open,
	);

describe('order example: the amount asked for', () => {
	const take = takeOrder;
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

describe('order example: the refund address', () => {
	const WALLET = '0xAbC0000000000000000000000000000000000001';
	const given = (address) => takeOrder('Starter pack', [], { [REFUND_FIELD]: address });

	it('is asked for on the form, and not required', () => {
		const { values } = nodeNamed(orderWorkflow, 'Order form').parameters.formFields;
		const field = values.find((candidate) => candidate.fieldLabel === REFUND_FIELD);
		expect(field).toBeDefined();
		expect(field.requiredField).toBeFalsy();
	});

	// As typed for Arc Send to check its capital letters; lowercase to match a sender.
	it.each([WALLET, ` ${WALLET}\n`])('keeps %j as typed, and in lowercase', (typed) => {
		expect(given(typed)).toMatchObject({
			refundAddress: WALLET,
			refundWallet: WALLET.toLowerCase(),
		});
	});

	it.each([
		['left out', undefined],
		['blank', '  '],
		['not an address', 'my exchange account'],
		['one character short', WALLET.slice(0, -1)],
		['the zero address', `0x${'0'.repeat(40)}`],
		['the shop itself', SHOP.toLowerCase()],
	])('keeps none when it is %s', (_, typed) => {
		expect(given(typed)).toMatchObject({ refundAddress: '', refundWallet: '' });
	});

	it('tells the buyer whether one was saved', () => {
		const message = nodeNamed(orderWorkflow, 'Show payment details').parameters.completionMessage;
		expect(message).toContain("$('New order').first().json.refundAddress");
		expect(message).toContain('No refund address was saved');
	});

	it('lists every column the workflows write in the setup note', () => {
		const { content } = nodeNamed(orderWorkflow, 'Setup').parameters;
		const written = Object.keys(given(WALLET));
		for (const column of written) expect(content).toContain(column);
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
	const after = (name) => connectedTo(paymentWorkflow, name);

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
		expect(after('Order found?')[0]).toEqual(['Mark paid']);
		expect(after('Mark paid')).toEqual([['Claimed?']]);
		expect(after('Claimed?')[0]).toEqual(['Deliver product']);
		const intoDelivery = Object.keys(connections).filter((name) =>
			after(name).flat().includes('Deliver product'),
		);
		expect(intoDelivery).toEqual(['Claimed?']);
	});
});

describe('payment example: a payment that bought nothing', () => {
	const EXCHANGE = `0x${'ee'.repeat(20)}`;
	const WALLET = '0xAbC0000000000000000000000000000000000001';
	const received = (payment = {}) => ({
		token: 'USDC',
		paymentKey: '0xabc:1',
		amount: '5.0000000000000000001',
		amount6: '5',
		sender: EXCHANGE,
		recipient: SHOP.toLowerCase(),
		explorerLink: 'https://explorer.example/tx/0xabc',
		...payment,
	});
	/** `paidFor` is the order it matched but could not claim. */
	const plan = (payment, rows, paidFor = '') =>
		runCode(
			paymentWorkflow,
			'Plan refund',
			{ 'Arc Payment Trigger': received(payment), 'Match order': { orderId: paidFor } },
			rows,
		);
	const withWallet = (orderId, more = {}) =>
		order(orderId, '1', {
			refundAddress: WALLET,
			refundWallet: WALLET.toLowerCase(),
			...more,
		});

	it.each(['open', 'paid'])('goes to the address of the %s order its memo names', (status) => {
		expect(plan({ memoText: 'a' }, [withWallet('a', { status })])).toMatchObject({
			refund: true,
			refundTo: WALLET,
			amount: '5',
			token: 'USDC',
			paymentKey: '0xabc:1',
			orderId: 'a',
		});
	});

	it('goes back to a sender who gave that wallet on the form', () => {
		const sender = WALLET.toLowerCase();
		expect(plan({ sender }, [withWallet('a')])).toMatchObject({ refund: true, refundTo: sender });
	});

	it('goes back to such a sender when the memo names an order with no address', () => {
		const sender = WALLET.toLowerCase();
		const rows = [order('b', '2'), withWallet('a')];
		expect(plan({ sender, memoText: 'b' }, rows)).toMatchObject({
			refundTo: sender,
			orderId: 'b',
		});
	});

	it('goes where the memo says, before the wallet the sender gave', () => {
		const sender = `0x${'11'.repeat(20)}`;
		const rows = [
			withWallet('mine', { refundAddress: sender, refundWallet: sender }),
			withWallet('a'),
		];
		expect(plan({ sender, memoText: 'a' }, rows)).toMatchObject({ refundTo: WALLET });
	});

	// The order has an address, but nothing ties this payment to it.
	it.each([
		['no memo and another sender', {}, [withWallet('a')]],
		['a memo that names no order', { memoText: 'z' }, [withWallet('a')]],
		['no order at all', {}, [{}]],
	])('is not refunded with %s', (_, payment, rows) => {
		const planned = plan(payment, rows);
		expect(planned).toMatchObject({ refund: false, refundTo: '' });
		expect(planned.todo).toContain('ask the buyer for a refund address');
		expect(planned.todo).toContain('may be an exchange');
	});

	it('asks the buyer of the order the memo names, when it has no address', () => {
		const planned = plan({ memoText: 'b' }, [order('b', '2')]);
		expect(planned).toMatchObject({ refund: false, orderId: 'b' });
		expect(planned.todo).toContain('ask buyer@example.com for a refund address');
		expect(planned.what).toBe(
			'Payment of 5.0000000000000000001 USDC matches no open order (https://explorer.example/tx/0xabc)',
		);
	});

	it('says so when the order was already paid', () => {
		const planned = plan({}, [order('a', '5', { status: 'paid', paymentKey: 'other' })], 'a');
		expect(planned).toMatchObject({ refund: false, orderId: 'a', email: 'buyer@example.com' });
		expect(planned.what).toContain('is for order a, which is already paid');
	});

	// Two runs of one payment: the one that lost the claim must not refund what bought the order.
	it.each(['paid', 'refund tried', 'not refunded'])(
		'does nothing when another run recorded it as %s',
		(status) => {
			const rows = [withWallet('a', { status, paymentKey: '0xabc:1' })];
			expect(plan({ memoText: 'a' }, rows, 'a')).toBeUndefined();
		},
	);

	it.each([
		['the address is the watched one', { memoText: 'a' }, SHOP],
		['the watched address paid itself', { memoText: 'a', sender: SHOP.toLowerCase() }, WALLET],
	])('is not refunded when %s', (_, payment, refundAddress) => {
		const rows = [withWallet('a', { refundAddress })];
		expect(plan(payment, rows)).toMatchObject({ refund: false });
	});

	it.each([
		['0', false],
		['0.009999', false],
		['0.01', true],
	])('refunds %s: %s', (amount6, refund) => {
		const planned = plan({ memoText: 'a', amount6 }, [withWallet('a')]);
		expect(planned).toMatchObject({ refund });
		if (!refund) expect(planned.todo).toContain('too small to refund by itself');
	});
});

describe('payment example: how a refund is sent', () => {
	const after = (name) => connectedTo(paymentWorkflow, name);
	const parametersOf = (name) => nodeNamed(paymentWorkflow, name).parameters;
	const into = (target) =>
		Object.keys(paymentWorkflow.connections).filter((name) => after(name).flat().includes(target));

	it('looks at it only after it bought nothing', () => {
		expect(after('Order found?')).toEqual([['Mark paid'], ['Refund lookup']]);
		expect(after('Claimed?')).toEqual([['Deliver product'], ['Refund lookup']]);
		expect(into('Refund lookup')).toEqual(['Order found?', 'Claimed?']);
	});

	it('looks up the order by memo, by wallet and by what it matched, and the payment itself', () => {
		const lookup = nodeNamed(paymentWorkflow, 'Refund lookup');
		expect(lookup).toMatchObject({ alwaysOutputData: true });
		expect(lookup.parameters).toMatchObject({ matchType: 'anyCondition', returnAll: true });
		expect(
			lookup.parameters.filters.conditions.map(({ keyName, keyValue }) => [keyName, keyValue]),
		).toEqual([
			['orderId', "={{ $('Arc Payment Trigger').first().json.memoText || '-' }}"],
			['orderId', "={{ $('Match order').first().json.orderId || '-' }}"],
			['refundWallet', "={{ $('Arc Payment Trigger').first().json.sender }}"],
			['paymentKey', "={{ $('Arc Payment Trigger').first().json.paymentKey }}"],
		]);
	});

	// Recorded first, so that a replay never sends a second refund.
	it('records the payment before it sends anything', () => {
		expect(after('Refund lookup')).toEqual([['Plan refund']]);
		expect(after('Plan refund')).toEqual([['Record payment']]);
		expect(after('Record payment')).toEqual([['Refund?']]);
		expect(after('Refund?')).toEqual([['Send refund'], ['Alert: not refunded']]);
		expect(after('Send refund')).toEqual([['Alert: refund']]);
		expect(into('Send refund')).toEqual(['Refund?']);
		expect(parametersOf('Record payment')).toMatchObject({
			operation: 'insert',
			columns: { value: { paymentKey: '={{ $json.paymentKey }}', orderId: '' } },
		});
		expect(parametersOf('Refund?').conditions.conditions[0]).toMatchObject({
			leftValue: "={{ $('Plan refund').first().json.refund }}",
		});
	});

	it('sends what was planned, once per payment', () => {
		const planned = (field) => `={{ $('Plan refund').first().json.${field} }}`;
		expect(nodeNamed(paymentWorkflow, 'Send refund')).toMatchObject({
			type: 'n8n-nodes-jorvel.arcSend',
			// A failed refund must still reach its alert.
			onError: 'continueRegularOutput',
			parameters: {
				operation: 'send',
				recipient: planned('refundTo'),
				token: planned('token'),
				amount: planned('amount'),
				additionalFields: { paymentReference: planned('paymentKey') },
			},
		});
	});

	/** An n8n expression field: text with {{ }} parts, each plain JavaScript. */
	const fill = (value, json, planned) =>
		value.slice(1).replace(/\{\{(.*?)\}\}/g, (_, code) =>
			new Function('$json', '$', `return (${code});`)(json, () => ({
				first: () => ({ json: planned }),
			})),
		);
	const alertOf = (name, json, planned) =>
		fill(parametersOf(name).assignments.assignments[0].value, json, planned);
	const planned = { what: 'Payment of 5 USDC', todo: 'Refund it to 0xabc.' };
	const sent = { recipient: '0xAbc', explorerLink: 'https://explorer.example/tx/0x1' };

	it.each([
		[{ ...sent, status: 'sent' }, 'Refunded to 0xAbc: https://explorer.example/tx/0x1'],
		[{ ...sent, status: 'already sent' }, 'Refunded to 0xAbc'],
		[{ ...sent, status: 'unknown' }, 'not confirmed. Check https://explorer.example/tx/0x1'],
		[{ error: 'No private key.' }, 'was not sent. Refund it to 0xabc. No private key.'],
		// What n8n passes on when the node itself fails: its input, the recorded row.
		[{ status: 'refund tried' }, 'was not sent. Refund it to 0xabc. Open this run to see why.'],
	])('reports %j', (result, text) => {
		const alert = alertOf('Alert: refund', result, planned);
		expect(alert).toContain('Payment of 5 USDC. ');
		expect(alert).toContain(text);
		expect(alert).not.toContain('undefined');
	});

	it('says what to do about one it did not refund', () => {
		expect(alertOf('Alert: not refunded', {}, planned)).toBe(
			'Payment of 5 USDC. Refund it to 0xabc.',
		);
	});
});
