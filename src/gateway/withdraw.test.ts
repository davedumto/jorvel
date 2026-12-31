import { pad } from 'viem';
import { describe, expect, it } from 'vitest';
import { parseAmount } from '../core/money';
import { NETWORKS } from '../core/network';
import type { NetworkName } from '../core/network';
import { createRpcClient } from '../core/rpc';
import { memoIdOf } from '../core/send';
import { accountFromKey } from '../core/signer';
import { FakeChain } from '../core/testing/fake-chain';
import { createGatewayClient, GatewayError } from './gateway-client';
import { FakeGateway, MINT_HASH } from './testing/fake-gateway';
import { DEFAULT_MAX_FEE, prepareWithdrawal, withdraw } from './withdraw';
import type { WithdrawalInput, WithdrawContext } from './withdraw';

const account = accountFromKey('46'.repeat(32));
const OTHER = '0x2222222222222222222222222222222222222222';
/** The fake Gateway's quote. */
const QUOTE = '0.025193';

function setup(options: { balance?: number; network?: NetworkName } = {}) {
	const gateway = new FakeGateway();
	gateway.balances.set(account.address, BigInt(Math.round((options.balance ?? 10) * 1_000_000)));
	const network = NETWORKS[options.network ?? 'testnet'];
	const chain = new FakeChain({ head: BigInt(100) });
	gateway.onTaken = (hash, owner) => chain.mintWithdrawal(hash, owner, MINT_HASH);
	const sleeps: number[] = [];
	const sleep = async (milliseconds: number) => {
		sleeps.push(milliseconds);
	};
	const context: WithdrawContext = {
		gateway: createGatewayClient(network.gatewayApiUrl, gateway.transport),
		client: createRpcClient({ transport: chain.transport, sleep }),
		account,
		network,
		receivingAddress: account.address.toLowerCase(),
		sleep,
	};
	return { gateway, chain, context, sleeps, network };
}

const asked = (amount: string, more: Partial<WithdrawalInput> = {}) =>
	prepareWithdrawal({ amount, ...more });
const posted = (gateway: FakeGateway) => gateway.transferBodies().length;
const intents = (gateway: FakeGateway) => [...gateway.taken.values()];
const balance = (gateway: FakeGateway) => gateway.balances.get(account.address);
/** Says that an earlier request was taken, though its mint is not on the chain. */
const takenNotMinted = (gateway: FakeGateway) => {
	gateway.onTaken = undefined;
};

describe('withdrawing from Gateway', () => {
	it('signs the amount to the owner’s own address, and reports the quote and the fee', async () => {
		const { gateway, context, network } = setup();
		const result = await withdraw(context, asked('0.5'));

		expect(result).toEqual({
			status: 'sent',
			transactionHash: MINT_HASH,
			transferId: 'transfer-1',
			quotedFee: QUOTE,
			fee: QUOTE,
			amount: '0.5',
			recipient: account.address,
			explorerLink: `https://explorer.testnet.arc.io/tx/${MINT_HASH}`,
		});
		const [intent] = intents(gateway);
		const word = (address: string) => pad(address.toLowerCase() as `0x${string}`);
		expect(intent).toMatchObject({ maxBlockHeight: '81537601', maxFee: '150000' });
		expect(intent.spec).toMatchObject({
			version: 1,
			sourceDomain: 26,
			destinationDomain: 26,
			sourceContract: word(network.gatewayWallet),
			destinationContract: word(network.gatewayMinter),
			sourceToken: word(network.usdc),
			destinationToken: word(network.usdc),
			sourceDepositor: word(account.address),
			destinationRecipient: word(account.address),
			sourceSigner: word(account.address),
			destinationCaller: `0x${'0'.repeat(64)}`,
			value: '500000',
			hookData: '0x',
		});
		// The fee comes out of the balance on top of the amount.
		expect(balance(gateway)).toBe(BigInt(10_000_000 - 500_000 - 25_193));
	});

	it('uses mainnet’s contracts and API on mainnet', async () => {
		const { gateway, context, network } = setup({ network: 'mainnet' });
		gateway.onTaken = undefined;
		await withdraw(context, asked('1'));

		expect(gateway.requests[0].url.startsWith('https://gateway-api.circle.com/')).toBe(true);
		const [intent] = intents(gateway);
		expect(intent.spec.sourceContract.endsWith(network.gatewayWallet.slice(2).toLowerCase())).toBe(
			true,
		);
	});

	it('gives every request without a reference its own salt, and asks about none', async () => {
		const { gateway, context } = setup();
		await withdraw(context, asked('1'));
		await withdraw(context, asked('1'));

		expect(gateway.taken.size).toBe(2);
		expect(gateway.requests.some((request) => request.url.includes('/v1/transferSpec/'))).toBe(
			false,
		);
	});

	it('signs the maximum fee that was set, not the quote', async () => {
		const { gateway, context } = setup();
		await withdraw(context, asked('1', { maxFee: '0.04' }));

		expect(intents(gateway)[0].maxFee).toBe('40000');
	});

	it('takes a quote equal to the maximum fee', async () => {
		const { context } = setup();
		await expect(withdraw(context, asked('1', { maxFee: QUOTE }))).resolves.toMatchObject({
			status: 'sent',
		});
	});

	it('takes a withdrawal equal to the fee', async () => {
		const { context } = setup();
		await expect(withdraw(context, asked(QUOTE))).resolves.toMatchObject({ status: 'sent' });
	});

	it('takes a balance that is exactly the amount and the quoted fee', async () => {
		const { gateway, context } = setup({ balance: 1.025193 });
		await expect(withdraw(context, asked('1'))).resolves.toMatchObject({ status: 'sent' });
		expect(balance(gateway)).toBe(BigInt(0));
	});

	it('reports Gateway’s refusal', async () => {
		const { gateway, context } = setup();
		gateway.transfers.push({ status: 400, message: 'Insufficient total maxFee' });

		await expect(withdraw(context, asked('1'))).rejects.toThrow('Insufficient total maxFee');
		expect(posted(gateway)).toBe(1);
	});

	it('sends the same signed request again when there is no answer', async () => {
		const { gateway, context } = setup();
		gateway.transfers.push('lost');

		await expect(withdraw(context, asked('1'))).resolves.toMatchObject({ status: 'sent' });
		const [first, second] = gateway.transferBodies();
		expect(second).toBe(first);
		expect(gateway.taken.size).toBe(1);
	});

	it('waits for Circle to submit the mint', async () => {
		const { gateway, context, sleeps } = setup();
		gateway.states.push({ status: 'pending' }, 'lost', { status: 'pending' });

		await expect(withdraw(context, asked('1'))).resolves.toMatchObject({
			status: 'sent',
			transactionHash: MINT_HASH,
		});
		expect(sleeps).toEqual([2000, 2000, 2000, 2000]);
	});

	it('reports unknown when the status can never be read', async () => {
		const { gateway, context } = setup();
		for (let poll = 0; poll < 30; poll += 1) gateway.states.push('lost');

		await expect(withdraw(context, asked('1'))).resolves.toMatchObject({ status: 'unknown' });
	});
});

describe('the failure table: withdrawals', () => {
	it('Withdrawal with a key that is not the receiving address’s', async () => {
		const { gateway, context } = setup();

		await expect(withdraw({ ...context, receivingAddress: OTHER }, asked('1'))).rejects.toThrow(
			`The private key is for ${account.address}, not for the receiving address`,
		);
		expect(gateway.requests).toHaveLength(0);
	});

	it('Withdrawal smaller than the fee', async () => {
		const { gateway, context } = setup();

		await expect(withdraw(context, asked('0.025'))).rejects.toThrow(
			'The fee is 0.025193 USDC, more than the 0.025 USDC to withdraw. Nothing was withdrawn.',
		);
		expect(posted(gateway)).toBe(0);
	});

	it('Withdrawal fee quote above the maximum fee', async () => {
		const { gateway, context } = setup();

		await expect(withdraw(context, asked('1', { maxFee: '0.025' }))).rejects.toThrow(
			'Circle quotes a fee of 0.025193 USDC, above the maximum fee of 0.025 USDC. Nothing was withdrawn.',
		);
		expect(posted(gateway)).toBe(0);
	});

	it('Withdrawal fee quote above the maximum fee: the default is 0.15 USDC', async () => {
		const { gateway, context } = setup();
		gateway.fee = BigInt(150_001);

		await expect(withdraw(context, asked('1'))).rejects.toThrow(
			`above the maximum fee of ${DEFAULT_MAX_FEE} USDC`,
		);
		expect(posted(gateway)).toBe(0);
	});

	it('Withdrawal with too little Gateway balance', async () => {
		const { gateway, context } = setup({ balance: 1 });

		await expect(withdraw(context, asked('1'))).rejects.toThrow(
			'The Gateway balance is 1 USDC. Withdrawing 1 USDC needs that plus the fee of 0.025193 USDC.',
		);
		expect(posted(gateway)).toBe(0);
	});

	it.each([
		['the first was taken', ['accept-without-answer'] as const],
		['neither attempt was answered', ['lost', 'lost'] as const],
		['a server error, then no answer', [{ status: 502, message: 'bad gateway' }, 'lost'] as const],
	])('Gateway does not answer a withdrawal request: %s', async (_name, behaviours) => {
		const { gateway, context } = setup();
		gateway.transfers.push(...behaviours);

		await expect(withdraw(context, asked('1'))).resolves.toEqual({
			status: 'unknown',
			transactionHash: null,
			transferId: null,
			quotedFee: QUOTE,
			fee: QUOTE,
			amount: '1',
			recipient: account.address,
			explorerLink: null,
		});
		expect(posted(gateway)).toBe(2);
		expect(gateway.taken.size).toBeLessThanOrEqual(1);
	});

	it('Withdrawal mint does not show in time', async () => {
		const { gateway, context, sleeps } = setup();
		for (let poll = 0; poll < 30; poll += 1) gateway.states.push({ status: 'pending' });

		await expect(withdraw(context, asked('1'))).resolves.toMatchObject({
			status: 'unknown',
			transferId: 'transfer-1',
			transactionHash: null,
			fee: QUOTE,
		});
		expect(sleeps).toHaveLength(30);
	});

	it.each([
		[
			{ status: 'failed', forwardingDetails: { failureReason: 'gas spike' } },
			'transfer-1 failed: gas spike.',
		],
		[{ status: 'expired' }, 'transfer-1 expired.'],
	])('Withdrawal transfer fails or expires: %j', async (state, message) => {
		const { gateway, context } = setup();
		gateway.states.push(state);

		await expect(withdraw(context, asked('1'))).rejects.toThrow(message);
	});

	describe('Withdrawal reference already used', () => {
		const referenced = (amount = '1') => asked(amount, { reference: 'payout-1' });

		it('makes the hash of the reference the salt', async () => {
			const { gateway, context } = setup();
			await withdraw(context, referenced());

			expect(intents(gateway)[0].spec.salt).toBe(memoIdOf('payout-1'));
		});

		it('returns the earlier mint as already withdrawn, and signs nothing', async () => {
			const { gateway, context } = setup();
			await withdraw(context, referenced());
			const before = balance(gateway);

			await expect(withdraw(context, referenced())).resolves.toEqual({
				status: 'already withdrawn',
				transactionHash: MINT_HASH,
				transferId: null,
				quotedFee: null,
				fee: null,
				amount: '1',
				recipient: account.address,
				explorerLink: `https://explorer.testnet.arc.io/tx/${MINT_HASH}`,
			});
			expect(posted(gateway)).toBe(1);
			expect(balance(gateway)).toBe(before);
		});

		it('is found even when the balance no longer covers a withdrawal', async () => {
			const { context } = setup({ balance: 1.03 });
			await withdraw(context, referenced());

			await expect(withdraw(context, referenced())).resolves.toMatchObject({
				status: 'already withdrawn',
			});
		});

		it('withdraws another amount with the same reference', async () => {
			const { gateway, context } = setup();
			await withdraw(context, referenced('1'));

			await expect(withdraw(context, referenced('2'))).resolves.toMatchObject({ status: 'sent' });
			expect(gateway.taken.size).toBe(2);
		});

		it('says so without the hash when the mint cannot be searched for', async () => {
			const { chain, context } = setup();
			await withdraw(context, referenced());
			chain.failNext('internal-error', { method: 'eth_getLogs' });

			await expect(withdraw(context, referenced())).resolves.toMatchObject({
				status: 'already withdrawn',
				transactionHash: null,
				explorerLink: null,
				note: 'It was minted, but the transaction was not found in the last 24 hours.',
			});
		});

		it('says so without the hash when the mint is older than the window', async () => {
			const { chain, context } = setup();
			await withdraw(context, referenced());
			// A day and more of half-second blocks.
			chain.head += BigInt(200_000);

			await expect(withdraw(context, referenced())).resolves.toMatchObject({
				status: 'already withdrawn',
				transactionHash: null,
			});
		});

		it('reports unknown while the mint is not on Arc', async () => {
			const { gateway, context, sleeps } = setup();
			takenNotMinted(gateway);
			await withdraw(context, referenced());
			sleeps.length = 0;

			await expect(withdraw(context, referenced())).resolves.toMatchObject({
				status: 'unknown',
				transactionHash: null,
				note: expect.stringContaining('its mint is not on Arc yet. Nothing new was signed.'),
			});
			expect(sleeps).toHaveLength(30);
			expect(posted(gateway)).toBe(1);
		});

		it('does not take an answer from another network’s address as a mint', async () => {
			const { context } = setup();
			await withdraw(context, referenced());
			const elsewhere = {
				...context,
				network: { ...context.network, gatewayMinter: OTHER },
			};
			// The same spec hash is asked about at an address with no contract.
			const gateway = {
				...context.gateway,
				knowsTransferSpec: async () => true,
			};

			await expect(withdraw({ ...elsewhere, gateway }, referenced())).resolves.toMatchObject({
				status: 'unknown',
			});
		});

		it('returns it when another run got there between the check and the request', async () => {
			const { gateway, context } = setup();
			await withdraw(context, referenced());
			// The lookup of the second run happened before the first run's request.
			gateway.lookups.push({ status: 404, message: 'TransferSpec information not found' });

			await expect(withdraw(context, referenced())).resolves.toMatchObject({
				status: 'already withdrawn',
				transactionHash: MINT_HASH,
			});
			expect(gateway.taken.size).toBe(1);
		});
	});

	it.each([
		['no answer', 'lost' as const, 'socket hang up'],
		['a server error', { status: 500, message: 'boom' }, 'HTTP 500: boom'],
	])('Gateway cannot be asked about a reference: %s', async (_name, behaviour, why) => {
		const { gateway, context } = setup();
		gateway.lookups.push(behaviour);

		await expect(withdraw(context, asked('1', { reference: 'payout-1' }))).rejects.toThrow(
			`Could not check whether this reference was already used: ${
				behaviour === 'lost' ? `Gateway did not answer: ${why}` : `Gateway answered ${why}`
			}. Nothing was withdrawn.`,
		);
		expect(posted(gateway)).toBe(0);
	});
});

describe('what a withdrawal may be', () => {
	it.each([
		[{ amount: '0' }, 'The amount must be more than 0.'],
		[{ amount: '0.000000' }, 'The amount must be more than 0.'],
		[{ amount: '1', maxFee: '0' }, 'The maximum fee must be more than 0.'],
		[{ amount: '1', reference: { id: 1 } }, 'The reference must be text.'],
	])('refuses %j', (input, message) => {
		expect(() => prepareWithdrawal(input)).toThrow(message);
		expect(() => prepareWithdrawal(input)).toThrow(GatewayError);
	});

	it('refuses an amount that is not text', () => {
		expect(() => prepareWithdrawal({ amount: 2 })).toThrow('must be a string');
	});

	it('reads text with spaces around it, and fills in the default maximum fee', () => {
		expect(prepareWithdrawal({ amount: ' 1.5 ', maxFee: '', reference: '  a  ' })).toEqual({
			amount: parseAmount('1.5', 6),
			maxFee: parseAmount('0.15', 6),
			reference: 'a',
		});
		expect(prepareWithdrawal({ amount: '1', reference: 7 }).reference).toBe('7');
	});
});
