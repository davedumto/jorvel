import { pad } from 'viem';
import { describe, expect, it } from 'vitest';
import { parseAmount } from '../core/money';
import { NETWORKS } from '../core/network';
import type { NetworkName } from '../core/network';
import { accountFromKey } from '../core/signer';
import { createGatewayClient, GatewayError } from './gateway-client';
import { FakeGateway, MINT_HASH } from './testing/fake-gateway';
import { prepareWithdrawal, withdraw } from './withdraw';
import type { WithdrawContext } from './withdraw';

const account = accountFromKey('46'.repeat(32));
const OTHER = '0x2222222222222222222222222222222222222222';

function setup(options: { balance?: number; network?: NetworkName } = {}) {
	const gateway = new FakeGateway();
	gateway.balances.set(account.address, BigInt(Math.round((options.balance ?? 10) * 1_000_000)));
	const network = NETWORKS[options.network ?? 'testnet'];
	const sleeps: number[] = [];
	const context: WithdrawContext = {
		gateway: createGatewayClient(network.gatewayApiUrl, gateway.transport),
		account,
		network,
		receivingAddress: account.address.toLowerCase(),
		sleep: async (milliseconds) => {
			sleeps.push(milliseconds);
		},
	};
	return { gateway, context, sleeps, network };
}

const amount = (text: string) => prepareWithdrawal(text);
const posted = (gateway: FakeGateway) => gateway.transferBodies().length;

describe('withdrawing from Gateway', () => {
	it('signs the amount to the owner’s own address, and reports the fee', async () => {
		const { gateway, context, network } = setup();
		const result = await withdraw(context, amount('0.5'));

		expect(result).toEqual({
			status: 'sent',
			transactionHash: MINT_HASH,
			transferId: 'transfer-1',
			fee: '0.025193',
			amount: '0.5',
			recipient: account.address,
			explorerLink: `https://explorer.testnet.arc.io/tx/${MINT_HASH}`,
		});
		const [intent] = [...gateway.taken.values()];
		const word = (address: string) => pad(address.toLowerCase() as `0x${string}`);
		expect(intent).toMatchObject({ maxBlockHeight: '81537601', maxFee: '25193' });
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
		expect(gateway.balances.get(account.address)).toBe(BigInt(10_000_000 - 500_000 - 25_193));
	});

	it('uses mainnet’s contracts and API on mainnet', async () => {
		const { gateway, context, network } = setup({ network: 'mainnet' });
		await withdraw(context, amount('1'));

		expect(gateway.requests[0].url.startsWith('https://gateway-api.circle.com/')).toBe(true);
		const [intent] = [...gateway.taken.values()];
		expect(intent.spec.sourceContract.endsWith(network.gatewayWallet.slice(2).toLowerCase())).toBe(
			true,
		);
	});

	it('gives every request its own salt', async () => {
		const { gateway, context } = setup();
		await withdraw(context, amount('1'));
		await withdraw(context, amount('1'));

		expect(gateway.taken.size).toBe(2);
	});

	it('refuses a withdrawal smaller than the fee, and shows the fee', async () => {
		const { gateway, context } = setup();

		await expect(withdraw(context, amount('0.025'))).rejects.toThrow(
			'The fee is 0.025193 USDC, more than the 0.025 USDC to withdraw. Nothing was withdrawn.',
		);
		expect(posted(gateway)).toBe(0);
	});

	it('takes a withdrawal equal to the fee', async () => {
		const { context } = setup();
		await expect(withdraw(context, amount('0.025193'))).resolves.toMatchObject({ status: 'sent' });
	});

	it('refuses a key that does not match the receiving address, before asking Gateway', async () => {
		const { gateway, context } = setup();

		await expect(withdraw({ ...context, receivingAddress: OTHER }, amount('1'))).rejects.toThrow(
			`The private key is for ${account.address}, not for the receiving address`,
		);
		expect(gateway.requests).toHaveLength(0);
	});

	it('refuses when the balance does not cover the amount and the fee', async () => {
		const { gateway, context } = setup({ balance: 1 });

		await expect(withdraw(context, amount('1'))).rejects.toThrow(
			'The Gateway balance is 1 USDC. Withdrawing 1 USDC needs that plus a fee of up to 0.025193 USDC.',
		);
		expect(posted(gateway)).toBe(0);
	});

	it('reports Gateway’s refusal', async () => {
		const { gateway, context } = setup();
		gateway.transfers.push({ status: 400, message: 'Insufficient total maxFee' });

		await expect(withdraw(context, amount('1'))).rejects.toThrow('Insufficient total maxFee');
		expect(posted(gateway)).toBe(1);
	});

	it('sends the same signed request again when there is no answer', async () => {
		const { gateway, context } = setup();
		gateway.transfers.push('lost');

		await expect(withdraw(context, amount('1'))).resolves.toMatchObject({ status: 'sent' });
		const [first, second] = gateway.transferBodies();
		expect(second).toBe(first);
		expect(gateway.taken.size).toBe(1);
	});

	it.each([
		['the first was taken', ['accept-without-answer'] as const],
		['neither attempt was answered', ['lost', 'lost'] as const],
		['a server error, then no answer', [{ status: 502, message: 'bad gateway' }, 'lost'] as const],
	])('reports unknown when %s', async (_name, behaviours) => {
		const { gateway, context } = setup();
		gateway.transfers.push(...behaviours);

		await expect(withdraw(context, amount('1'))).resolves.toEqual({
			status: 'unknown',
			transactionHash: null,
			transferId: null,
			fee: '0.025193',
			amount: '1',
			recipient: account.address,
			explorerLink: null,
		});
		expect(posted(gateway)).toBe(2);
		expect(gateway.taken.size).toBeLessThanOrEqual(1);
	});

	it('waits for Circle to submit the mint', async () => {
		const { gateway, context, sleeps } = setup();
		gateway.states.push({ status: 'pending' }, 'lost', { status: 'pending' });

		await expect(withdraw(context, amount('1'))).resolves.toMatchObject({
			status: 'sent',
			transactionHash: MINT_HASH,
		});
		expect(sleeps).toEqual([2000, 2000, 2000, 2000]);
	});

	it('reports unknown, with the transfer ID, when the mint does not show in time', async () => {
		const { gateway, context, sleeps } = setup();
		for (let poll = 0; poll < 30; poll += 1) gateway.states.push({ status: 'pending' });

		await expect(withdraw(context, amount('1'))).resolves.toMatchObject({
			status: 'unknown',
			transferId: 'transfer-1',
			transactionHash: null,
			fee: '0.025193',
		});
		expect(sleeps).toHaveLength(30);
	});

	it('reports unknown when the status can never be read', async () => {
		const { gateway, context } = setup();
		for (let poll = 0; poll < 30; poll += 1) gateway.states.push('lost');

		await expect(withdraw(context, amount('1'))).resolves.toMatchObject({ status: 'unknown' });
	});

	it.each([
		[
			{ status: 'failed', forwardingDetails: { failureReason: 'gas spike' } },
			'transfer-1 failed: gas spike.',
		],
		[{ status: 'expired' }, 'transfer-1 expired.'],
	])('reports a transfer that did not arrive: %j', async (state, message) => {
		const { gateway, context } = setup();
		gateway.states.push(state);

		await expect(withdraw(context, amount('1'))).rejects.toThrow(message);
	});

	it.each(['0', '0.000000'])('refuses an amount of %s', (text) => {
		expect(() => prepareWithdrawal(text)).toThrow('more than 0');
		expect(() => prepareWithdrawal(text)).toThrow(GatewayError);
	});

	it('reads an amount with spaces around it, and refuses one that is not text', () => {
		expect(prepareWithdrawal(' 1.5 ')).toEqual(parseAmount('1.5', 6));
		expect(() => prepareWithdrawal(2)).toThrow('must be a string');
	});
});
