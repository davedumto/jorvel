import { decodeFunctionData, keccak256, parseAbi, parseTransaction, toHex } from 'viem';
import { describe, expect, it } from 'vitest';
import { NETWORKS, ZERO_ADDRESS } from './network';
import { createRpcClient, RpcTimeoutError } from './rpc';
import type { RpcTransport } from './rpc';
import {
	DEFAULT_LOOKBACK_HOURS,
	memoIdOf,
	MIN_MAX_FEE_PER_GAS,
	prepareTransfer,
	SendError,
	startRun,
} from './send';
import type { SendContext, Transfer, TransferInput } from './send';
import { accountFromKey } from './signer';
import { FakeChain } from './testing/fake-chain';

const network = NETWORKS.testnet;
const account = accountFromKey('46'.repeat(32));
const ME = account.address;
const RECIPIENT = '0x1111111111111111111111111111111111111111';
const OTHER = '0x2222222222222222222222222222222222222222';
const GWEI = BigInt(1_000_000_000);
const USDC = (amount: number) => BigInt(Math.round(amount * 1_000_000));

function setup(options: { head?: number; usdc?: number; eurc?: number } = {}) {
	const chain = new FakeChain({ head: BigInt(options.head ?? 500_000) });
	chain.fund(ME, { usdc: USDC(options.usdc ?? 100), eurc: USDC(options.eurc ?? 50) });
	const context: SendContext = {
		client: createRpcClient({ transport: chain.transport, sleep: chain.sleep }),
		account,
		network,
		sleep: chain.sleep,
		lookbackSeconds: DEFAULT_LOOKBACK_HOURS * 3600,
	};
	return { chain, context };
}

const pay = (input: Partial<TransferInput> = {}) =>
	prepareTransfer({ token: 'USDC', recipient: RECIPIENT, amount: '5', ...input });

/** One run of one payment. */
async function sendOnce(context: SendContext, transfer: Transfer = pay()) {
	return (await startRun(context, [transfer])).send(transfer);
}

const asked = (chain: FakeChain, method: string) =>
	chain.requests.filter((request) => request.method === method);
const signed = (chain: FakeChain) => [...new Set(chain.broadcasts)];
const transactionOf = (raw: string) => parseTransaction(raw as `0x02${string}`);
/** The same sender, reaching its chain through another transport. */
const through = (context: SendContext, chain: FakeChain, transport: RpcTransport): SendContext => ({
	...context,
	client: createRpcClient({ transport, sleep: chain.sleep }),
});
/** Another program's transaction takes the wallet's nonce just before each of the next ones. */
function rivals(chain: FakeChain, times: number): RpcTransport {
	let left = times;
	return async (request) => {
		if (request.method === 'eth_sendRawTransaction' && left > 0) {
			left -= 1;
			chain.useNonce(ME);
		}
		return await chain.transport(request);
	};
}
/**
 * The provider passes the first transaction on to two backends: one takes it, and the answer comes
 * from the other, which says the nonce is used. Only then is a missing receipt looked into.
 */
function resentByProvider(chain: FakeChain): RpcTransport {
	return async (request) => {
		const first = request.method === 'eth_sendRawTransaction' && chain.broadcasts.length === 0;
		const answer = await chain.transport(request);
		if (!first) return answer;
		const error = { code: -32003, message: 'nonce too low' };
		return { status: 200, body: { jsonrpc: '2.0', id: request.id, error } };
	};
}
/** Raises the price so that a second transaction may replace a waiting one. */
const raisePrice = (chain: FakeChain) => {
	chain.gasPrice = BigInt(40) * GWEI;
};

describe('a payment', () => {
	it('sends USDC through the ERC-20 interface and reports what happened', async () => {
		const { chain, context } = setup();
		const result = await sendOnce(context);

		const transaction = transactionOf(chain.broadcasts[0]);
		expect(transaction).toMatchObject({ chainId: network.chainId, to: network.usdc, nonce: 0 });
		expect(transaction.value ?? BigInt(0)).toBe(BigInt(0));
		const call = decodeFunctionData({
			abi: parseAbi(['function transfer(address,uint256)']),
			data: transaction.data as `0x${string}`,
		});
		expect(call.args).toEqual([RECIPIENT, USDC(5)]);

		expect(result).toEqual({
			status: 'sent',
			transactionHash: keccak256(chain.broadcasts[0] as `0x${string}`),
			blockNumber: 500_001,
			// 50,000 gas at 20 + 5 Gwei.
			fee: '0.00125',
			explorerLink: `${network.explorerUrl}/tx/${result.transactionHash}`,
			token: 'USDC',
			amount: '5',
			recipient: RECIPIENT,
		});
		expect(chain.held(RECIPIENT).usdc).toBe(USDC(5));
	});

	it('sends EURC through its contract', async () => {
		const { chain, context } = setup();
		const result = await sendOnce(context, pay({ token: 'EURC', amount: '1.5' }));

		expect(transactionOf(chain.broadcasts[0]).to).toBe(network.eurc.toLowerCase());
		expect(result).toMatchObject({ status: 'sent', token: 'EURC', amount: '1.5' });
		expect(chain.held(RECIPIENT).eurc).toBe(USDC(1.5));
		expect(chain.held(ME).eurc).toBe(USDC(48.5));
	});

	it('sends a memo through the Memo contract, with a zero memo ID and no search', async () => {
		const { chain, context } = setup();
		await sendOnce(context, pay({ memo: 'invoice 7 é' }));

		const transaction = transactionOf(chain.broadcasts[0]);
		expect(transaction.to).toBe(network.memo.toLowerCase());
		const call = decodeFunctionData({
			abi: parseAbi(['function memo(address,bytes,bytes32,bytes)']),
			data: transaction.data as `0x${string}`,
		});
		expect(call.args[0]).toBe(network.usdc);
		expect(call.args[2]).toBe(`0x${'0'.repeat(64)}`);
		expect(call.args[3]).toBe(toHex('invoice 7 é'));
		expect(asked(chain, 'eth_getLogs')).toHaveLength(0);
	});

	it('writes the hash of the reference as the memo ID, never the reference itself', async () => {
		const { chain, context } = setup();
		await sendOnce(context, pay({ reference: '  order-1234  ' }));

		expect(chain.payments()[0].memoId).toBe(memoIdOf('order-1234'));
		expect(memoIdOf('order-1234')).toBe(keccak256(toHex('order-1234')));
		expect(chain.broadcasts[0]).not.toContain(toHex('order-1234').slice(2));
	});

	it('pays several one after another, each confirmed before the next', async () => {
		const { chain, context } = setup();
		const transfers = [pay(), pay({ recipient: OTHER, amount: '2' }), pay({ token: 'EURC' })];
		const run = await startRun(context, transfers);
		for (const transfer of transfers) await run.send(transfer);

		expect(chain.broadcasts.map((raw) => transactionOf(raw).nonce ?? 0)).toEqual([0, 1, 2]);
		const methods = chain.requests
			.map((request) => request.method)
			.filter((method) => /sendRaw|TransactionReceipt/.test(method));
		expect(methods).toEqual(
			Array(3).fill(['eth_sendRawTransaction', 'eth_getTransactionReceipt']).flat(),
		);
	});

	it('does not reuse a nonce when the RPC is slow to count the last payment', async () => {
		const { chain, context } = setup();
		const run = await startRun(context, [pay(), pay()]);
		await run.send(pay());
		chain.failNext('stale', { method: 'eth_getTransactionCount' });
		await run.send(pay());

		expect(chain.broadcasts.map((raw) => transactionOf(raw).nonce ?? 0)).toEqual([0, 1]);
		expect(chain.payments()).toHaveLength(2);
	});
});

describe('what a payment may be', () => {
	it.each([
		['another token', { token: 'DAI' }, 'Unknown token'],
		['a bad recipient', { recipient: '0x123' }, 'not an Arc address'],
		[
			'a mistyped checksum',
			{ recipient: '0x5aAeb6053F3E94C9b9A09f33669435E7Ef1BeAeD' },
			'mistyped',
		],
		['no amount', { amount: '' }, 'empty'],
		['an amount of zero', { amount: '0.000000' }, 'more than 0'],
		['a negative amount', { amount: '-1' }, 'negative'],
		['seven decimal places', { amount: '1.1234567' }, 'Too many decimal places'],
		['an amount that is a number', { amount: 5 }, 'must be a string'],
		['a memo over 1,024 bytes', { memo: 'é'.repeat(513) }, 'The memo is 1026 bytes'],
		['a memo that is not text', { memo: { a: 1 } }, 'memo must be text'],
		['a reference that is not text', { reference: ['a'] }, 'payment reference must be text'],
	])('refuses %s', (_name, input, message) => {
		expect(() => pay(input)).toThrow(message);
	});

	it('takes the edges that are allowed', () => {
		expect(pay({ amount: ' 0.000001 ' }).amount.units).toBe(BigInt(1));
		expect(pay({ memo: 'a'.repeat(1024) }).memo).toHaveLength(1024);
		expect(pay({ memo: null, reference: 42 })).toMatchObject({ memo: '', reference: '42' });
		expect(pay({ memo: undefined, reference: undefined })).toMatchObject({ reference: '' });
	});
});

describe('the failure table', () => {
	it('Send priced under Arc’s fee floor', async () => {
		const { chain, context } = setup();
		chain.gasPrice = BigInt(1) * GWEI;
		await sendOnce(context);

		const low = transactionOf(chain.broadcasts[0]);
		expect(low.maxFeePerGas).toBe(MIN_MAX_FEE_PER_GAS);
		expect(low.maxPriorityFeePerGas).toBe(BigInt(5) * GWEI);

		chain.gasPrice = BigInt(100) * GWEI;
		await sendOnce(context);
		expect(transactionOf(chain.broadcasts[1]).maxFeePerGas).toBe(BigInt(200) * GWEI);
	});

	it('never offers a priority fee above the maximum fee', async () => {
		const { chain, context } = setup();
		chain.priorityFee = BigInt(1000) * GWEI;
		await sendOnce(context);

		const transaction = transactionOf(chain.broadcasts[0]);
		expect(transaction.maxPriorityFeePerGas).toBe(transaction.maxFeePerGas);
	});

	describe('Send with too little balance', () => {
		// The most the fee can be here: 62,500 gas at 50 Gwei.
		const MOST_FEE = 0.003125;

		it.each([
			[
				'USDC: the amount alone is too much',
				{ usdc: 4 },
				{},
				'holds 4, and this payment needs 5 USDC',
			],
			[
				'USDC: the amount fits but the fee does not',
				{ usdc: 5.003 },
				{},
				`plus up to ${MOST_FEE} USDC`,
			],
			[
				'EURC: the EURC is short',
				{ eurc: 4 },
				{ token: 'EURC' },
				'Not enough EURC: the wallet holds 4',
			],
			[
				'EURC: no USDC for the fee',
				{ usdc: 0.003 },
				{ token: 'EURC' },
				`fee can be up to ${MOST_FEE}`,
			],
		])('%s', async (_name, funds, input, message) => {
			const { chain, context } = setup(funds);

			await expect(sendOnce(context, pay(input))).rejects.toThrow(message);
			expect(chain.broadcasts).toHaveLength(0);
		});

		it('sends when the balance is exactly the amount and the most the fee can be', async () => {
			const { context } = setup({ usdc: 5 + MOST_FEE });
			await expect(sendOnce(context)).resolves.toMatchObject({ status: 'sent' });
		});
	});

	it('Send to the zero address', () => {
		expect(() => pay({ recipient: ZERO_ADDRESS })).toThrow('zero address');
	});

	describe('Send to a blocklisted address', () => {
		it.each(['USDC', 'EURC'] as const)(
			'refuses a blocked %s recipient before signing',
			async (token) => {
				const { chain, context } = setup();
				chain.blocked[token].add(RECIPIENT);

				await expect(sendOnce(context, pay({ token }))).rejects.toThrow(
					`on the ${token} blocklist`,
				);
				expect(chain.broadcasts).toHaveLength(0);
			},
		);

		it('reports the revert, and the fee charged, if the block comes after the check', async () => {
			const { chain, context } = setup();
			chain.sends.push('revert');

			await expect(sendOnce(context)).rejects.toThrow(
				/reverted, so no USDC moved, but its fee of 0\.00125 USDC was charged: 0x[0-9a-f]{64}/,
			);
			expect(chain.payments()).toHaveLength(0);
		});

		it('does not send when the blocklist cannot be read', async () => {
			const { chain, context } = setup();
			chain.failNext('empty', { method: 'eth_call' });

			await expect(sendOnce(context)).rejects.toThrow('Could not read the USDC blocklist');
			expect(chain.broadcasts).toHaveLength(0);
		});
	});

	describe('Send from a blocklisted address', () => {
		it('reports the refusal and signs nothing when Arc refuses the estimate', async () => {
			const { chain, context } = setup();
			chain.blocked.USDC.add(ME.toLowerCase());

			await expect(sendOnce(context)).rejects.toThrow('Blocked address');
			expect(chain.broadcasts).toHaveLength(0);
		});

		it('reports the refusal when Arc refuses the submission', async () => {
			const { chain, context } = setup();
			chain.sends.push({ refuse: 'Blocked address' });

			await expect(sendOnce(context)).rejects.toThrow(
				'The network refused the payment: Blocked address. Nothing was sent.',
			);
		});

		it('reports unknown if the address is blocked after submission', async () => {
			const { chain, context } = setup();
			chain.sends.push('hold');
			chain.onSleep = () => chain.blocked.USDC.add(ME.toLowerCase());

			await expect(sendOnce(context)).resolves.toMatchObject({
				status: 'unknown',
				blockNumber: null,
				fee: null,
			});
		});
	});

	it('Send with no receipt in time', async () => {
		const { chain, context } = setup();
		chain.sends.push('hold');
		const result = await sendOnce(context);

		expect(result).toMatchObject({ status: 'unknown', transactionHash: chain.pending[0] });
		// The same bytes again, not a second signature.
		expect(chain.broadcasts.length).toBeGreaterThan(3);
		expect(signed(chain)).toHaveLength(1);
		expect(chain.sleeps.filter((delay) => delay === 1000)).toHaveLength(30);
	});

	it('Payment reference already sent', async () => {
		const { chain, context } = setup();
		const refund = pay({ reference: '0xabc:3', memo: 'refund' });
		const first = await sendOnce(context, refund);
		const second = await sendOnce(context, refund);

		expect(second).toEqual({ ...first, status: 'already sent' });
		expect(chain.broadcasts).toHaveLength(1);
		expect(chain.payments()).toHaveLength(1);
	});
});

describe('never twice in one run', () => {
	it('sends the same bytes again when the first attempt is lost', async () => {
		const { chain, context } = setup();
		chain.sends.push('lost');
		const result = await sendOnce(context);

		expect(result.status).toBe('sent');
		expect(chain.broadcasts.length).toBeGreaterThan(1);
		expect(signed(chain)).toHaveLength(1);
		expect(chain.payments()).toHaveLength(1);
	});

	it('finds a payment that arrived although no answer came back', async () => {
		const { chain, context } = setup();
		chain.sends.push('mine-without-answer');

		await expect(sendOnce(context)).resolves.toMatchObject({ status: 'sent' });
		expect(signed(chain)).toHaveLength(1);
		expect(chain.payments()).toHaveLength(1);
	});

	it('takes "already known" as accepted, and waits for it', async () => {
		const { chain, context } = setup();
		chain.sends.push({ refuse: 'already known' });

		await expect(sendOnce(context)).resolves.toMatchObject({ status: 'sent' });
		expect(signed(chain)).toHaveLength(1);
	});

	it('calls it unknown when a refusal cannot be checked', async () => {
		const { chain, context } = setup();
		chain.sends.push({ refuse: 'something went wrong' });
		chain.failNext('internal-error', { method: 'eth_getTransactionByHash' });

		await expect(sendOnce(context)).resolves.toMatchObject({ status: 'unknown' });
		expect(signed(chain)).toHaveLength(1);
	});

	it('does not throw when the RPC fails while it waits', async () => {
		const { chain, context } = setup();
		chain.sends.push('hold');
		chain.onSleep = () => {
			chain.failNext('internal-error', { method: 'eth_getTransactionReceipt' });
			chain.failNext('internal-error', { method: 'eth_getTransactionCount' });
		};

		await expect(sendOnce(context)).resolves.toMatchObject({ status: 'unknown' });
	});

	it('calls it unknown when no submission gets an answer', async () => {
		const { chain, context } = setup();
		chain.failNext('timeout', { method: 'eth_sendRawTransaction', times: 1000 });

		await expect(sendOnce(context)).resolves.toMatchObject({ status: 'unknown' });
	});

	it('signs a referenced payment again when another transaction took its nonce', async () => {
		const { chain, context } = setup();
		const transfer = pay({ reference: 'order-1' });
		const result = await sendOnce(through(context, chain, rivals(chain, 1)), transfer);

		expect(result.status).toBe('sent');
		expect(signed(chain).map((raw) => transactionOf(raw).nonce ?? 0)).toEqual([0, 1]);
		expect(chain.payments()).toHaveLength(1);
	});

	it('gives up, having sent nothing, when the nonce keeps being taken', async () => {
		const { chain, context } = setup();
		const sender = through(context, chain, rivals(chain, 3));

		await expect(sendOnce(sender, pay({ reference: 'order-1' }))).rejects.toThrow(
			'took the nonce 3 times',
		);
		expect(signed(chain)).toHaveLength(3);
		expect(chain.payments()).toHaveLength(0);
	});

	it('never signs a payment without a reference again, having nothing to search for', async () => {
		const { chain, context } = setup();

		await expect(sendOnce(through(context, chain, rivals(chain, 1)))).resolves.toMatchObject({
			status: 'unknown',
		});
		expect(signed(chain)).toHaveLength(1);
	});

	it('does not sign again once the network has accepted the payment, whatever took its nonce', async () => {
		const { chain, context } = setup();
		chain.sends.push('hold');
		let taken = false;
		chain.onSleep = () => {
			if (!taken) chain.useNonce(ME);
			taken = true;
		};

		await expect(sendOnce(context)).resolves.toMatchObject({ status: 'unknown' });
		expect(signed(chain)).toHaveLength(1);
		expect(chain.payments()).toHaveLength(0);
	});

	it('calls it unknown when a try got no answer before the nonce was refused', async () => {
		const { chain, context } = setup();
		let sends = 0;
		const transport: RpcTransport = async (request) => {
			if (request.method !== 'eth_sendRawTransaction') return await chain.transport(request);
			sends += 1;
			if (sends === 1) {
				chain.sends.push('hold');
				await chain.transport(request);
				throw new RpcTimeoutError();
			}
			const error = { code: -32003, message: 'nonce too low' };
			return { status: 200, body: { jsonrpc: '2.0', id: request.id, error } };
		};

		await expect(sendOnce(through(context, chain, transport))).resolves.toMatchObject({
			status: 'unknown',
		});
		expect(signed(chain)).toHaveLength(1);
	});

	it('makes two payments that look alike two transactions', async () => {
		const first = setup();
		const second = setup();
		await sendOnce(first.context);
		await sendOnce(second.context);

		const [one, other] = [first, second].map(({ chain }) => chain.broadcasts[0]);
		expect(other).not.toBe(one);
		// The same transfer, followed by 16 bytes the contract does not read.
		const data = [one, other].map((raw) => transactionOf(raw).data as string);
		expect(data[0].slice(0, -32)).toBe(data[1].slice(0, -32));
		expect(data[0]).toHaveLength(2 + 2 * (4 + 32 + 32 + 16));
		expect(first.chain.held(RECIPIENT).usdc).toBe(USDC(5));
	});

	it('signs a referenced payment to the same bytes each time, so that it happens once', async () => {
		const first = setup();
		const second = setup();
		await sendOnce(first.context, pay({ reference: 'order-1' }));
		await sendOnce(second.context, pay({ reference: 'order-1' }));

		expect(second.chain.broadcasts[0]).toBe(first.chain.broadcasts[0]);
	});

	it('says nothing was sent when the endpoint stays behind the last payment', async () => {
		const { chain, context } = setup();
		const run = await startRun(context, [pay(), pay()]);
		await run.send(pay());
		chain.failNext('stale', { method: 'eth_getTransactionCount', times: 100 });

		await expect(run.send(pay())).rejects.toThrow('The RPC endpoint is behind');
		expect(signed(chain)).toHaveLength(1);
		expect(chain.payments()).toHaveLength(1);
	});

	it.each([
		['one read of the receipt', ['eth_getTransactionReceipt']],
		['the receipt', ['eth_getTransactionReceipt', 'eth_getTransactionReceipt']],
		[
			'the receipt and the transaction',
			// The first read of the transaction is the one made before the broadcast.
			[
				'eth_getTransactionReceipt',
				'eth_getTransactionReceipt',
				'eth_getTransactionByHash',
				'eth_getTransactionByHash',
			],
		],
	])('does not sign again when %s lags behind the count', async (_name, lagging) => {
		const { chain, context } = setup();
		for (const method of lagging) chain.failNext('missing', { method });

		const sender = through(context, chain, resentByProvider(chain));
		const transfer = pay({ reference: 'order-1' });
		await expect(sendOnce(sender, transfer)).resolves.toMatchObject({ status: 'sent' });
		expect(signed(chain)).toHaveLength(1);
		expect(chain.payments()).toHaveLength(1);
	});

	it('waits when it cannot tell whether its own transaction is in a block', async () => {
		const { chain, context } = setup();
		for (const method of ['eth_getTransactionReceipt', 'eth_getTransactionReceipt']) {
			chain.failNext('missing', { method });
		}
		// The first is the read made before the broadcast.
		chain.failNext('internal-error', { method: 'eth_getTransactionByHash', times: 2 });

		const sender = through(context, chain, resentByProvider(chain));
		const transfer = pay({ reference: 'order-1' });
		await expect(sendOnce(sender, transfer)).resolves.toMatchObject({ status: 'sent' });
		expect(signed(chain)).toHaveLength(1);
	});

	it('stops after an unconfirmed payment, so that two never compete for a nonce', async () => {
		const { chain, context } = setup();
		chain.sends.push('hold');
		const run = await startRun(context, [pay(), pay({ recipient: OTHER })]);
		const first = await run.send(pay());

		const second = run.send(pay({ recipient: OTHER }));
		await expect(second).rejects.toThrow(SendError);
		await expect(run.send(pay({ recipient: OTHER }))).rejects.toThrow(
			`Not sent: the earlier payment ${first.transactionHash} is not confirmed yet`,
		);
		expect(signed(chain)).toHaveLength(1);
	});

	it('keeps an unconfirmed payment unknown when the run repeats its reference', async () => {
		const { chain, context } = setup();
		chain.sends.push('hold');
		const transfer = pay({ reference: 'order-1' });
		const run = await startRun(context, [transfer, transfer]);
		const first = await run.send(transfer);

		await expect(run.send(transfer)).resolves.toEqual(first);
		expect(first.status).toBe('unknown');
	});

	it('pays a reference once when two items carry it', async () => {
		const { chain, context } = setup();
		const transfer = pay({ reference: 'order-1' });
		const run = await startRun(context, [transfer, transfer]);
		const first = await run.send(transfer);

		await expect(run.send(transfer)).resolves.toEqual({ ...first, status: 'already sent' });
		expect(chain.payments()).toHaveLength(1);
	});

	it('calls a payment unknown while another from the wallet holds its nonce', async () => {
		const { chain, context } = setup();
		chain.sends.push('hold');
		await sendOnce(context);

		await expect(sendOnce(context, pay({ recipient: OTHER }))).resolves.toMatchObject({
			status: 'unknown',
		});
		expect(chain.payments()).toHaveLength(0);
	});
});

describe('never twice across runs', () => {
	const refund = pay({ reference: 'refund-9' });

	/** A run that broadcast its payment and then ended, leaving it waiting for a block. */
	async function killedRun() {
		const setupResult = setup();
		setupResult.chain.sends.push('hold');
		await sendOnce(setupResult.context, refund);
		return { ...setupResult, waiting: setupResult.chain.pending[0] };
	}

	it('returns the killed run’s payment once it is in a block', async () => {
		const { chain, context, waiting } = await killedRun();
		chain.mine(waiting);

		await expect(sendOnce(context, refund)).resolves.toMatchObject({
			status: 'already sent',
			transactionHash: waiting,
		});
		expect(chain.payments()).toHaveLength(1);
	});

	it('pays once when the killed run’s payment is still waiting', async () => {
		const { chain, context, waiting } = await killedRun();
		// It reaches a block while the second run waits.
		chain.onSleep = () => chain.mine(waiting);

		await expect(sendOnce(context, refund)).resolves.toMatchObject({
			status: 'already sent',
			transactionHash: waiting,
		});
		expect(chain.payments()).toHaveLength(1);
	});

	it('pays once when the payment reaches a block between the search and the signing', async () => {
		const { chain, context, waiting } = await killedRun();
		const run = await startRun(context, [refund]);
		chain.mine(waiting);

		await expect(run.send(refund)).resolves.toMatchObject({
			status: 'already sent',
			transactionHash: waiting,
		});
		expect(signed(chain)).toHaveLength(1);
		expect(chain.payments()).toHaveLength(1);
	});

	it('pays once when the rerun replaces the waiting payment at a higher price', async () => {
		const { chain, context, waiting } = await killedRun();
		raisePrice(chain);

		const result = await sendOnce(context, refund);

		expect(result.status).toBe('sent');
		expect(result.transactionHash).not.toBe(waiting);
		expect(chain.pending).toEqual([]);
		expect(chain.payments()).toHaveLength(1);
	});

	it('searches once for all references, about 19 requests for 24 hours', async () => {
		const { chain, context } = setup({ head: 1_000_000 });
		await startRun(context, [refund, pay({ reference: 'refund-10' }), pay()]);

		const searches = asked(chain, 'eth_getLogs');
		expect(searches.length).toBeGreaterThanOrEqual(18);
		expect(searches.length).toBeLessThanOrEqual(19);
		expect(searches[0].params[0]).toMatchObject({
			address: network.memo,
			topics: [
				expect.any(String),
				`0x${ME.slice(2).toLowerCase().padStart(64, '0')}`,
				null,
				[memoIdOf('refund-9'), memoIdOf('refund-10')],
			],
		});
		// The window starts at least 24 hours back: 172,800 blocks at half a second each.
		expect(Number(chain.ranges()[0][0])).toBeLessThanOrEqual(1_000_000 - 172_800);
		expect(chain.ranges().slice(-1)[0]?.[1]).toBe(BigInt(1_000_000));
	});

	it('counts the nonce as of the block that it searched up to', async () => {
		const { chain, context } = setup();
		await sendOnce(context, refund);

		const [count] = asked(chain, 'eth_getTransactionCount');
		const searches = asked(chain, 'eth_getLogs');
		const search = searches[searches.length - 1].params[0] as { toBlock: string };
		expect(count.params[1]).toBe(search.toBlock);
		expect(count.params[1]).toMatch(/^0x[0-9a-f]+$/);
	});

	it('reads only the new blocks before it signs a referenced payment', async () => {
		const { chain, context } = setup({ head: 1_000_000 });
		const run = await startRun(context, [refund]);
		const before = asked(chain, 'eth_getLogs').length;
		chain.head += BigInt(3);
		await run.send(refund);

		expect(asked(chain, 'eth_getLogs')).toHaveLength(before + 1);
		expect(chain.ranges().slice(-1)[0]).toEqual([BigInt(1_000_000), BigInt(1_000_003)]);
	});

	it('covers the whole window when the chain was faster earlier', async () => {
		const { chain, context } = setup({ head: 1_000_000 });
		// The last 10,000 blocks took a second each, the ones before them a quarter.
		chain.timestampOf = (number) =>
			number <= 990_000 ? number / 4 : 990_000 / 4 + (number - 990_000);
		await startRun(context, [refund]);

		const from = Number(chain.ranges()[0][0]);
		expect(chain.timestampOf(1_000_000) - chain.timestampOf(from)).toBeGreaterThanOrEqual(86_400);
	});

	it('goes back to the first block when the window reaches past it', async () => {
		const { chain, context } = setup({ head: 20_000 });
		// A young chain: its first 10,000 blocks came in seconds, then they slowed to 5 seconds each.
		// The rate asks for fewer blocks than there are, and even the oldest are within the window.
		chain.timestampOf = (number) => (number <= 10_000 ? number / 1000 : 10 + (number - 10_000) * 5);
		await startRun(context, [refund]);
		expect(chain.ranges()[0][0]).toBe(BigInt(0));
	});

	it('does not count a log that was removed', async () => {
		const { chain, context } = setup();
		await sendOnce(context, refund);
		for (let index = 0; index < chain.logs.length; index += 1) {
			chain.logs[index] = { ...chain.logs[index], removed: true };
		}

		await expect(sendOnce(context, refund)).resolves.toMatchObject({ status: 'sent' });
	});

	it('searches from the first block on a chain younger than the window', async () => {
		const { chain, context } = setup({ head: 5 });
		await startRun(context, [refund]);
		expect(chain.ranges()).toEqual([[BigInt(0), BigInt(5)]]);

		const empty = setup({ head: 0 });
		await startRun(empty.context, [refund]);
		expect(empty.chain.ranges()).toEqual([[BigInt(0), BigInt(0)]]);
	});

	it('sends again once the earlier payment is older than the window', async () => {
		const { chain, context } = setup();
		await sendOnce(context, refund);
		chain.head += BigInt(200_000);

		await expect(sendOnce(context, refund)).resolves.toMatchObject({ status: 'sent' });
		expect(chain.payments()).toHaveLength(2);
	});

	it('fails, saying what was really sent, when the amount differs now', async () => {
		const { chain, context } = setup();
		await sendOnce(context, refund);

		await expect(
			sendOnce(context, pay({ reference: 'refund-9', amount: '7', recipient: OTHER })),
		).rejects.toThrow(`already used for another payment: 5 USDC to ${RECIPIENT}`);
		expect(chain.payments()).toHaveLength(1);
	});

	it('does not count another wallet’s use of the same reference', async () => {
		const { chain, context } = setup();
		const other = accountFromKey('47'.repeat(32));
		chain.fund(other.address, { usdc: USDC(20) });
		await sendOnce({ ...context, account: other }, refund);

		await expect(sendOnce(context, refund)).resolves.toMatchObject({ status: 'sent' });
	});

	it('takes the latest when a reference was used more than once', async () => {
		const { chain, context } = setup();
		await sendOnce(context, refund);
		chain.head += BigInt(200_000);
		const second = await sendOnce(context, refund);
		chain.head += BigInt(1);

		await expect(
			sendOnce({ ...context, lookbackSeconds: 7 * 86_400 }, refund),
		).resolves.toMatchObject({ transactionHash: second.transactionHash });
	});

	it('waits for a receipt that is slow to show', async () => {
		const { chain, context } = setup();
		await sendOnce(context, refund);
		chain.failNext('missing', { method: 'eth_getTransactionReceipt' });

		await expect(sendOnce(context, refund)).resolves.toMatchObject({ status: 'already sent' });
	});

	it('signs nothing when the earlier transaction cannot be read', async () => {
		const { chain, context } = setup();
		await sendOnce(context, refund);
		chain.failNext('missing', { method: 'eth_getTransactionReceipt', times: 4 });

		await expect(sendOnce(context, refund)).rejects.toThrow('could not be read. Nothing was sent.');
		expect(chain.broadcasts).toHaveLength(1);
	});

	it('signs nothing when the reference is on a transaction that moved no money', async () => {
		const { chain, context } = setup();
		const first = await sendOnce(context, refund);
		const logs = chain.receiptLogs(first.transactionHash);
		logs.splice(0, logs.length, ...logs.filter((log) => log.address === network.memo));

		await expect(sendOnce(context, refund)).rejects.toThrow('moved no USDC or EURC');
		expect(chain.broadcasts).toHaveLength(1);
	});

	it('signs nothing when the search fails', async () => {
		const { chain, context } = setup();
		chain.failNext('internal-error', { method: 'eth_getLogs' });

		await expect(startRun(context, [refund])).rejects.toThrow('internal error');
		expect(chain.broadcasts).toHaveLength(0);
	});
});
