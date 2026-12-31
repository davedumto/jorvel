import { NodeApiError, NodeOperationError } from 'n8n-workflow';
import type { IDataObject, IExecuteFunctions, IHttpRequestOptions } from 'n8n-workflow';
import { describe, expect, it, vi } from 'vitest';

import { NETWORKS } from '../../src/core/network';
import type { JsonRpcRequest } from '../../src/core/rpc';
import { accountFromKey } from '../../src/core/signer';
import { FakeChain } from '../../src/core/testing/fake-chain';
import { FakeGateway, MINT_HASH } from '../../src/gateway/testing/fake-gateway';
import { ArcSend } from './ArcSend.node';

// Waiting is not what these tests are about.
vi.mock('n8n-workflow', async (original) => ({
	...(await original<typeof import('n8n-workflow')>()),
	sleep: async () => {},
}));

const network = NETWORKS.testnet;
const KEY = '46'.repeat(32);
const ME = accountFromKey(KEY).address;
const RECIPIENT = '0x1111111111111111111111111111111111111111';
const OTHER = '0x2222222222222222222222222222222222222222';

interface Setup {
	/** One object of parameters per input item. */
	items?: IDataObject[];
	credential?: IDataObject;
	continueOnFail?: boolean;
}

function setup(operation: string, options: Setup = {}) {
	const chain = new FakeChain({ head: BigInt(100) });
	chain.fund(ME, { usdc: BigInt(100_000_000), eurc: BigInt(50_000_000) });
	const gateway = new FakeGateway();
	gateway.balances.set(ME, BigInt(10_000_000));
	gateway.onTaken = (hash, owner) => chain.mintWithdrawal(hash, owner, MINT_HASH);
	const items = options.items ?? [{}];
	const urls: string[] = [];

	const context = {
		getInputData: () => items.map(() => ({ json: {} })),
		getNodeParameter: (name: string, index: number, fallback?: unknown) =>
			name === 'operation' ? operation : (items[index][name] ?? fallback),
		getCredentials: async () => ({
			network: 'testnet',
			receivingAddress: ME,
			privateKey: KEY,
			...options.credential,
		}),
		continueOnFail: () => options.continueOnFail === true,
		getNode: () => ({ name: 'Arc Send' }),
		helpers: {
			httpRequest: async (request: IHttpRequestOptions) => {
				urls.push(request.url);
				const { status, body } = request.url.startsWith(network.gatewayApiUrl)
					? await gateway.transport({
							method: request.method as 'GET' | 'POST',
							url: request.url,
							body: request.body,
						})
					: await chain.transport(request.body as JsonRpcRequest);
				return { statusCode: status, body };
			},
		},
	} as unknown as IExecuteFunctions;

	const execute = async () => {
		const [output] = await new ArcSend().execute.call(context);
		return output;
	};
	return { chain, gateway, urls, execute };
}

const payment = (more: IDataObject = {}): IDataObject => ({
	token: 'USDC',
	recipient: RECIPIENT,
	amount: '5',
	...more,
});

describe('send', () => {
	it('pays and outputs the hash, block, fee, status and explorer link', async () => {
		const { chain, urls, execute } = setup('send', { items: [payment()] });
		const [item, ...rest] = await execute();

		expect(rest).toEqual([]);
		expect(item.pairedItem).toEqual({ item: 0 });
		expect(item.json).toEqual({
			status: 'sent',
			transactionHash: chain.payments()[0].hash,
			blockNumber: 101,
			fee: '0.00125',
			explorerLink: `https://explorer.testnet.arc.io/tx/${chain.payments()[0].hash}`,
			token: 'USDC',
			amount: '5',
			recipient: RECIPIENT,
		});
		expect(new Set(urls)).toEqual(new Set([network.rpcUrl]));
	});

	it('takes the memo, reference and search window from the additional fields', async () => {
		const fields = { memo: 'thanks', paymentReference: 'order-1', searchWindowHours: 1 };
		const items = [payment({ additionalFields: fields })];
		const first = setup('send', { items });
		await first.execute();

		// The same chain again: a second run of the same workflow.
		const [again] = await first.execute();

		expect(again.json.status).toBe('already sent');
		expect(first.chain.payments()).toHaveLength(1);
		expect(first.chain.payments()[0].memoId).toBeDefined();
	});

	it('pays several items in order', async () => {
		const items = [payment(), payment({ recipient: OTHER, token: 'EURC', amount: '1' })];
		const { chain, execute } = setup('send', { items });
		const output = await execute();

		expect(output.map((item) => item.json.status)).toEqual(['sent', 'sent']);
		expect(chain.payments().map((paid) => [paid.token, paid.recipient])).toEqual([
			['USDC', RECIPIENT],
			['EURC', OTHER],
		]);
	});

	it('checks every item before it sends any', async () => {
		const items = [payment(), payment({ recipient: 'alice' })];
		const { chain, execute } = setup('send', { items });

		await expect(execute()).rejects.toMatchObject({
			message: expect.stringContaining('not an Arc address'),
			description: 'Nothing was sent.',
			context: { itemIndex: 1 },
		});
		expect(chain.requests).toHaveLength(0);
	});

	it('pays the good items and reports the bad ones when told to carry on', async () => {
		const items = [payment({ amount: '0' }), payment(), payment({ amount: '1000' })];
		const { chain, execute } = setup('send', { items, continueOnFail: true });
		const output = await execute();

		expect(output.map((item) => item.json.error ?? item.json.status)).toEqual([
			'The amount must be more than 0.',
			'sent',
			expect.stringContaining('Not enough USDC'),
		]);
		expect(output.map((item) => item.pairedItem)).toEqual([{ item: 0 }, { item: 1 }, { item: 2 }]);
		expect(chain.payments()).toHaveLength(1);
	});

	it('lists what became of each item when a later one fails', async () => {
		const items = [payment(), payment({ amount: '1000' }), payment()];
		const { chain, execute } = setup('send', { items });

		const error = await execute().catch((thrown: NodeOperationError) => thrown);

		expect(error).toBeInstanceOf(NodeOperationError);
		expect((error as NodeOperationError).description).toBe(
			`Item 1: sent, 5 USDC to ${RECIPIENT} (${chain.payments()[0].hash}); Item 2: failed; Item 3: not tried. Running again sends again any sent item that has no payment reference.`,
		);
	});

	it('gives the hash of a payment that reverted in the list', async () => {
		const { chain, execute } = setup('send', { items: [payment(), payment()] });
		chain.sends.push('mine', 'revert');

		const error = await execute().catch((thrown: NodeOperationError) => thrown);

		expect((error as NodeOperationError).description).toMatch(
			/Item 1: sent, .*; Item 2: failed \(0x[0-9a-f]{64}\)\. /,
		);
	});

	describe('the failure table: batches', () => {
		const three = [payment(), payment({ recipient: OTHER }), payment()];

		it('A payment in a batch is not confirmed', async () => {
			const { chain, execute } = setup('send', { items: three });
			chain.sends.push('mine', 'hold');

			const error = await execute().catch((thrown: NodeOperationError) => thrown);

			const description = (error as NodeOperationError).description as string;
			const hashes = description.match(/0x[0-9a-f]{64}/g) as string[];
			expect((error as NodeOperationError).message).toContain('Not sent');
			expect(description).toBe(
				`Item 1: sent, 5 USDC to ${RECIPIENT} (${hashes[0]}); Item 2: unknown, 5 USDC to ${OTHER} (${hashes[1]}); Item 3: not tried. Running again sends again any sent item that has no payment reference.`,
			);
			// Nothing was signed for the third.
			expect(
				chain.broadcasts.filter((raw, at) => chain.broadcasts.indexOf(raw) === at),
			).toHaveLength(2);
		});

		it('A payment in a batch is not confirmed: told to carry on, it still sends no more', async () => {
			const { chain, execute } = setup('send', { items: three, continueOnFail: true });
			chain.sends.push('mine', 'hold');

			const output = await execute();

			expect(output.map((item) => item.json.status)).toEqual(['sent', 'unknown', undefined]);
			expect(output[2].json.error).toContain('Not sent');
			expect(chain.payments()).toHaveLength(1);
		});
	});

	it('fails plainly when the first item cannot be paid', async () => {
		const { execute } = setup('send', { items: [payment({ amount: '1000' })] });

		const error = await execute().catch((thrown: NodeOperationError) => thrown);

		expect((error as NodeOperationError).message).toContain('Not enough USDC');
		expect((error as NodeOperationError).description ?? undefined).toBeUndefined();
	});

	it('gives the transaction hash of a reverted payment beside the error', async () => {
		const { chain, execute } = setup('send', { items: [payment()], continueOnFail: true });
		chain.sends.push('revert');
		const [item] = await execute();

		expect(item.json).toEqual({
			error: expect.stringContaining('reverted'),
			transactionHash: expect.stringMatching(/^0x[0-9a-f]{64}$/),
		});
	});

	it.each([
		['no key', { privateKey: '' }, 'no private key'],
		['a bad key', { privateKey: 'secret words' }, '64 hex characters'],
	])('refuses %s, and keeps it out of the error', async (_name, credential, message) => {
		const { chain, execute } = setup('send', { items: [payment()], credential });

		const error = await execute().catch((thrown: Error) => thrown);

		expect((error as Error).message).toContain(message);
		expect(JSON.stringify(error)).not.toContain('secret words');
		expect(chain.broadcasts).toHaveLength(0);
	});

	it('never puts the key in an output or an error', async () => {
		const items = [payment(), payment({ amount: '1000' })];
		const { execute } = setup('send', { items, continueOnFail: true });

		expect(JSON.stringify(await execute())).not.toContain(KEY);
	});

	it('refuses a search window under an hour', async () => {
		const items = [payment({ additionalFields: { searchWindowHours: 0 } })];
		const { execute } = setup('send', { items });

		await expect(execute()).rejects.toThrow('at least 1 hour');
	});

	it('refuses an RPC endpoint on another network', async () => {
		const { chain, execute } = setup('send', { items: [payment()] });
		chain.chainId = BigInt(5042);

		await expect(execute()).rejects.toThrow('chain 5042, not Arc testnet (5042002)');
		expect(chain.broadcasts).toHaveLength(0);
	});

	it('reports an RPC that does not answer as an API error', async () => {
		const { chain, execute } = setup('send', { items: [payment()] });
		chain.failNext('internal-error', { method: 'eth_chainId' });

		await expect(execute()).rejects.toThrow(NodeApiError);
	});

	it('refuses a credential whose RPC URL is not a URL', async () => {
		const { execute } = setup('send', {
			items: [payment()],
			credential: { rpcUrl: 'rpc.example' },
		});

		await expect(execute()).rejects.toThrow('must start with https://');
	});
});

describe('the reads', () => {
	it('gets the balances of the receiving address, or of the one given', async () => {
		const items = [{}, { balanceFields: { address: OTHER } }];
		const { execute } = setup('getBalance', { items, credential: { privateKey: '' } });

		await expect(execute()).resolves.toMatchObject([
			{ json: { address: ME, usdc: '100', eurc: '50' } },
			{ json: { address: OTHER, usdc: '0', eurc: '0' } },
		]);
	});

	it('gets a transaction', async () => {
		const items = [{ transactionHash: `0x${'12'.repeat(32)}` }, { transactionHash: 'x' }];
		const { execute } = setup('getTransaction', { items, continueOnFail: true });

		await expect(execute()).resolves.toMatchObject([
			{ json: { status: 'not found' } },
			{ json: { error: 'Not a transaction hash: "x".' } },
		]);
	});

	it('fails on a bad transaction hash unless told to carry on', async () => {
		const { execute } = setup('getTransaction', { items: [{ transactionHash: 'x' }] });
		await expect(execute()).rejects.toThrow(NodeOperationError);
	});

	it('refuses an operation it does not have', async () => {
		const { execute } = setup('mint');
		await expect(execute()).rejects.toThrow('Unknown operation');
	});
});

describe('get Gateway balance', () => {
	it('needs no key, and reads the receiving address or the one given', async () => {
		const items = [{}, { gatewayBalanceFields: { address: OTHER } }];
		const { urls, execute } = setup('getGatewayBalance', { items, credential: { privateKey: '' } });

		await expect(execute()).resolves.toMatchObject([
			{ json: { address: ME, usdc: '10' } },
			{ json: { address: OTHER, usdc: '0' } },
		]);
		expect(urls.every((url) => url.startsWith(network.gatewayApiUrl))).toBe(true);
	});
});

describe('withdraw from Gateway', () => {
	const items = [{ withdrawAmount: '1' }];

	it('withdraws and outputs the fee', async () => {
		const { execute } = setup('withdrawFromGateway', { items });

		await expect(execute()).resolves.toMatchObject([
			{ json: { status: 'sent', fee: '0.025193', amount: '1', transactionHash: MINT_HASH } },
		]);
	});

	it('refuses a key that is not the receiving address’s', async () => {
		const { gateway, execute } = setup('withdrawFromGateway', {
			items,
			credential: { receivingAddress: OTHER },
		});

		await expect(execute()).rejects.toThrow('not for the receiving address');
		expect(gateway.requests).toHaveLength(0);
	});

	it('refuses a missing key before it asks Gateway anything', async () => {
		const { gateway, execute } = setup('withdrawFromGateway', {
			items,
			credential: { privateKey: '' },
		});

		await expect(execute()).rejects.toThrow('no private key');
		expect(gateway.requests).toHaveLength(0);
	});

	it('takes the maximum fee and the reference from the additional fields', async () => {
		const withdrawFields = { maxFee: '0.05', reference: 'payout-1' };
		const first = setup('withdrawFromGateway', {
			items: [{ withdrawAmount: '1', withdrawFields }],
		});
		await first.execute();

		const [again] = await first.execute();

		expect(again.json).toMatchObject({ status: 'already withdrawn', transactionHash: MINT_HASH });
		expect([...first.gateway.taken.values()].map((intent) => intent.maxFee)).toEqual(['50000']);
	});

	it('refuses a quote above the maximum fee, and shows it', async () => {
		const items2 = [{ withdrawAmount: '1', withdrawFields: { maxFee: '0.01' } }];
		const { execute } = setup('withdrawFromGateway', { items: items2 });

		await expect(execute()).rejects.toThrow('Circle quotes a fee of 0.025193 USDC');
	});

	it('gives the mint of an earlier withdrawal when a later item fails', async () => {
		const withdrawFields = { reference: 'payout-1' };
		const one = { withdrawAmount: '1', withdrawFields };
		const { execute } = setup('withdrawFromGateway', {
			items: [one, one, { withdrawAmount: '100' }],
		});

		await expect(execute()).rejects.toMatchObject({
			description: `Already withdrawn in this run: 1 USDC (sent, transfer-1), 1 USDC (already withdrawn, ${MINT_HASH}).`,
		});
	});

	it('names a withdrawal that may have happened when a later item fails', async () => {
		const { gateway, execute } = setup('withdrawFromGateway', {
			items: [...items, { withdrawAmount: '100' }],
		});
		gateway.transfers.push('lost', 'lost');

		await expect(execute()).rejects.toMatchObject({
			description: 'Already withdrawn in this run: 1 USDC (unknown, none).',
		});
	});

	it('fails plainly when the first withdrawal is refused', async () => {
		const { execute } = setup('withdrawFromGateway', { items: [{ withdrawAmount: '100' }] });

		const error = await execute().catch((thrown: NodeOperationError) => thrown);

		expect((error as NodeOperationError).message).toContain('The Gateway balance is 10 USDC');
		expect((error as NodeOperationError).description ?? undefined).toBeUndefined();
	});

	it('says what was already withdrawn when a later item fails', async () => {
		const { execute } = setup('withdrawFromGateway', {
			items: [...items, { withdrawAmount: '100' }],
		});

		await expect(execute()).rejects.toMatchObject({
			description: 'Already withdrawn in this run: 1 USDC (sent, transfer-1).',
		});
	});
});
