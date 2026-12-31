import { describe, expect, it } from 'vitest';
import { NETWORKS } from './network';
import { getBalances, getTransactionReport } from './reads';
import { createRpcClient } from './rpc';
import { transferLog } from './testing/fabricate';
import { prepareTransfer, startRun } from './send';
import { accountFromKey } from './signer';
import { FakeChain } from './testing/fake-chain';

const network = NETWORKS.testnet;
const account = accountFromKey('46'.repeat(32));
const RECIPIENT = '0x1111111111111111111111111111111111111111';

function setup() {
	const chain = new FakeChain({ head: BigInt(100) });
	chain.fund(account.address, { usdc: BigInt(10_000_000), eurc: BigInt(2_500_000) });
	const client = createRpcClient({ transport: chain.transport, sleep: chain.sleep });
	const context = {
		client,
		account,
		network,
		sleep: chain.sleep,
		lookbackSeconds: 3600,
	};
	const send = async (token: 'USDC' | 'EURC', memo = '') => {
		const transfer = prepareTransfer({ token, recipient: RECIPIENT, amount: '1', memo });
		return (await startRun(context, [transfer])).send(transfer);
	};
	return { chain, client, send };
}

describe('balances', () => {
	it('reads USDC exactly and EURC', async () => {
		const { chain, client, send } = setup();
		await expect(getBalances(client, network, account.address)).resolves.toEqual({
			address: account.address,
			usdc: '10',
			eurc: '2.5',
		});

		// The fee leaves a balance with more than 6 decimals.
		chain.gasUsed = BigInt(33_333);
		await send('EURC');
		const after = await getBalances(client, network, account.address);
		expect(after).toMatchObject({ usdc: '9.999166675', eurc: '1.5' });
	});
});

describe('one transaction', () => {
	it.each(['USDC', 'EURC'] as const)('reports a %s payment with its memo', async (token) => {
		const { client, send } = setup();
		const sent = await send(token, 'invoice 7');

		const report = await getTransactionReport(client, network, ` ${sent.transactionHash} `);

		expect(report).toMatchObject({
			status: 'success',
			blockNumber: 101,
			from: account.address,
			fee: sent.fee,
			explorerLink: sent.explorerLink,
		});
		expect(report.transfers).toHaveLength(1);
		expect(report.transfers[0]).toMatchObject({
			token,
			amount: '1',
			recipient: RECIPIENT,
			// "invoice 7" in hex.
			memo: '0x696e766f6963652037',
		});
	});

	it('lists several movements in the order they happened', async () => {
		const { chain, client, send } = setup();
		const sent = await send('USDC');
		const other = '0x3333333333333333333333333333333333333333';
		chain.receiptLogs(sent.transactionHash).push(
			transferLog({
				emitter: network.eurc,
				from: account.address,
				to: other,
				units: BigInt(1),
				logIndex: 9,
				tx: sent.transactionHash,
			}),
		);
		// Listed first in the receipt, but it happened last.
		chain.receiptLogs(sent.transactionHash).reverse();

		const { transfers } = await getTransactionReport(client, network, sent.transactionHash);

		expect(transfers.map((transfer) => [transfer.token, transfer.recipient])).toEqual([
			['USDC', RECIPIENT],
			['EURC', other],
		]);
	});

	it('reports a waiting one and an unknown one', async () => {
		const { chain, client, send } = setup();
		chain.sends.push('hold');
		const waiting = await send('USDC');
		await expect(getTransactionReport(client, network, waiting.transactionHash)).resolves.toEqual({
			transactionHash: waiting.transactionHash,
			status: 'pending',
			blockNumber: null,
			from: account.address,
			fee: null,
			explorerLink: waiting.explorerLink,
			transfers: [],
		});

		const unknown = `0x${'12'.repeat(32)}`;
		await expect(getTransactionReport(client, network, unknown)).resolves.toMatchObject({
			status: 'not found',
			from: null,
		});
	});

	it('reports a reverted transaction with its fee and no transfers', async () => {
		const { chain, client, send } = setup();
		chain.sends.push('revert');
		const error = await send('USDC').catch((thrown: { transactionHash: string }) => thrown);
		const { transactionHash } = error as { transactionHash: string };

		await expect(getTransactionReport(client, network, transactionHash)).resolves.toMatchObject({
			status: 'reverted',
			fee: '0.00125',
			transfers: [],
		});
	});

	it.each([undefined, '', '0x12', 12])('refuses %j as a hash', async (input) => {
		const { client } = setup();
		await expect(getTransactionReport(client, network, input)).rejects.toThrow(
			'Not a transaction hash',
		);
	});
});
