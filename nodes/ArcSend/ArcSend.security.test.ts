/** Findings of the security review, seen through the node: each test states the safe behaviour. */
import type { IDataObject, IExecuteFunctions, IHttpRequestOptions } from 'n8n-workflow';
import { describe, expect, it, vi } from 'vitest';

import type { JsonRpcRequest } from '../../src/core/rpc';
import { accountFromKey } from '../../src/core/signer';
import { FakeChain } from '../../src/core/testing/fake-chain';
import { FakeGateway, MINT_HASH } from '../../src/gateway/testing/fake-gateway';
import { ArcSend } from './ArcSend.node';

vi.mock('n8n-workflow', async (original) => ({
	...(await original<typeof import('n8n-workflow')>()),
	sleep: async () => {},
}));

const KEY = '46'.repeat(32);
const ME = accountFromKey(KEY).address;
const RECIPIENT = '0x1111111111111111111111111111111111111111';
const OTHER = '0x2222222222222222222222222222222222222222';

function setup(
	operation: string,
	options: { items?: IDataObject[]; credential?: IDataObject; continueOnFail?: boolean } = {},
) {
	const chain = new FakeChain({ head: BigInt(100) });
	chain.fund(ME, { usdc: BigInt(100_000_000) });
	const gateway = new FakeGateway();
	gateway.balances.set(ME, BigInt(10_000_000));
	gateway.onTaken = (hash, owner) => chain.mintWithdrawal(hash, owner, MINT_HASH);
	const items = options.items ?? [{}];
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
				const { status, body } = request.url.includes('gateway-api')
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
	const execute = async () => (await new ArcSend().execute.call(context))[0];
	return { chain, gateway, execute };
}

const payment = (more: IDataObject = {}): IDataObject => ({
	token: 'USDC',
	recipient: RECIPIENT,
	amount: '5',
	...more,
});

const messageOf = async (run: () => Promise<unknown>): Promise<string> => {
	try {
		return JSON.stringify(await run());
	} catch (error) {
		const { message, description } = error as { message: string; description?: string };
		return `${message} ${description ?? ''}`;
	}
};

describe('M1: the Maximum Fee Per Gas of Send', () => {
	it('is a field that starts at 200 Gwei', () => {
		const fields = new ArcSend().description.properties.find(
			(property) => property.name === 'additionalFields',
		);
		expect(fields?.options).toContainEqual(
			expect.objectContaining({ name: 'maxFeePerGasGwei', type: 'number', default: 200 }),
		);
	});

	it('refuses a dearer fee and sends nothing', async () => {
		const { chain, execute } = setup('send', { items: [payment()] });
		chain.gasPrice = BigInt(5_000_000_000_000);

		await expect(execute()).rejects.toThrow('above the maximum of 200 Gwei. Nothing was sent.');
		expect(chain.broadcasts).toHaveLength(0);
	});

	it('is what the owner set', async () => {
		const items = [payment({ additionalFields: { maxFeePerGasGwei: 45 } })];
		const { chain, execute } = setup('send', { items });

		await expect(execute()).rejects.toThrow('above the maximum of 45 Gwei');
		expect(chain.broadcasts).toHaveLength(0);
	});

	it('refuses one that cannot be read before anything is sent', async () => {
		const items = [payment(), payment({ additionalFields: { maxFeePerGasGwei: null } })];
		const { chain, execute } = setup('send', { items });

		await expect(execute()).rejects.toThrow('whole number of Gwei');
		expect(chain.broadcasts).toHaveLength(0);
	});
});

describe('M3: a private key typed into Receiving Address', () => {
	const credential = { receivingAddress: `0x${KEY}` };

	it.each([
		['getBalance', [{}]],
		['getGatewayBalance', [{}]],
		['withdrawFromGateway', [{ withdrawAmount: '1' }]],
	])('is not repeated by %s', async (operation, items) => {
		for (const continueOnFail of [false, true]) {
			const { execute } = setup(operation, { items, credential, continueOnFail });

			const said = await messageOf(execute);

			expect(said).toContain('not an Arc address');
			expect(said).not.toContain(KEY.slice(0, 12));
		}
	});
});

describe('M5: a reference that was added and came out empty', () => {
	// '' and blanks as typed; null and undefined as an expression that found nothing.
	it.each(['', '   ', null, undefined])(
		'does not send unprotected, so that a rerun cannot pay twice: %j',
		async (paymentReference) => {
			const additionalFields = { paymentReference } as IDataObject;
			const items = [payment(), payment({ recipient: OTHER, additionalFields })];
			const { chain, execute } = setup('send', { items });

			await expect(execute()).rejects.toThrow('The payment reference is empty');
			expect(chain.broadcasts).toHaveLength(0);
		},
	);

	it('sends the other items when the node continues on failure', async () => {
		const items = [payment({ additionalFields: { paymentReference: ' ' } }), payment()];
		const { chain, execute } = setup('send', { items, continueOnFail: true });

		const output = await execute();

		expect(output[0].json.error).toContain('The payment reference is empty');
		expect(output[1].json.status).toBe('sent');
		expect(chain.payments()).toHaveLength(1);
	});

	it.each(['', '  ', null])('does not withdraw without one either: %j', async (reference) => {
		const items = [{ withdrawAmount: '1', withdrawFields: { reference } }];
		const { gateway, execute } = setup('withdrawFromGateway', { items });

		await expect(execute()).rejects.toThrow('The reference is empty');
		expect(gateway.requests).toHaveLength(0);
	});
});

describe('L2: the output of an item that was not tried', () => {
	it('names the payment in its way as blockedBy, not as its own transaction', async () => {
		const items = [payment(), payment({ recipient: OTHER })];
		const { chain, execute } = setup('send', { items, continueOnFail: true });
		chain.sends.push('hold');

		const [first, second] = await execute();

		expect(first.json.status).toBe('unknown');
		expect(second.json).toEqual({
			error: expect.stringContaining('Not sent'),
			blockedBy: first.json.transactionHash,
		});
	});
});
