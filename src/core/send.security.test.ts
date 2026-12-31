/** Findings of the security review: each test states the safe behaviour. */
import { describe, expect, it } from 'vitest';

import { NETWORKS } from './network';
import { createRpcClient } from './rpc';
import type { RpcTransport } from './rpc';
import { DEFAULT_LOOKBACK_HOURS, prepareTransfer, startRun } from './send';
import type { SendContext, Transfer, TransferInput, TransferResult } from './send';
import { accountFromKey } from './signer';
import { FakeChain } from './testing/fake-chain';

const network = NETWORKS.testnet;
const account = accountFromKey('46'.repeat(32));
const ME = account.address;
const RECIPIENT = '0x1111111111111111111111111111111111111111';
const USDC = (amount: number) => BigInt(Math.round(amount * 1_000_000));

function setup() {
	const chain = new FakeChain({ head: BigInt(500_000) });
	chain.fund(ME, { usdc: USDC(100), eurc: USDC(50) });
	/** A sender on this chain, through its own transport when a test bends one. */
	const context = (transport: RpcTransport = chain.transport): SendContext => ({
		client: createRpcClient({ transport, sleep: chain.sleep }),
		account,
		network,
		sleep: chain.sleep,
		lookbackSeconds: DEFAULT_LOOKBACK_HOURS * 3600,
	});
	return { chain, context };
}

const pay = (input: Partial<TransferInput> = {}) =>
	prepareTransfer({ token: 'USDC', recipient: RECIPIENT, amount: '5', ...input });

async function sendOnce(context: SendContext, transfer: Transfer = pay()) {
	return (await startRun(context, [transfer])).send(transfer);
}

describe('two payments that look alike but are not the same one', () => {
	it('two runs at once never both report "sent" for one transfer on-chain', async () => {
		const { chain, context } = setup();
		// Both runs read the nonce before either broadcasts, as two n8n executions can.
		let arrived = 0;
		let release = () => {};
		const both = new Promise<void>((resolve) => (release = resolve));
		const together: RpcTransport = async (request) => {
			const answer = await chain.transport(request);
			if (request.method === 'eth_getTransactionCount' && arrived < 2) {
				arrived += 1;
				if (arrived === 2) release();
				await both;
			}
			return answer;
		};

		// For example, two different orders each refunding 5 USDC to one customer.
		const results = await Promise.all([sendOnce(context(together)), sendOnce(context(together))]);

		const reported = results.filter((result) => result.status === 'sent').length;
		expect(chain.payments()).toHaveLength(reported);
	});

	it('a lagging transaction count does not turn the last run’s payment into this one', async () => {
		const { chain, context } = setup();
		await sendOnce(context());

		chain.failNext('stale', { method: 'eth_getTransactionCount' });
		const second: TransferResult = await sendOnce(context());

		expect(second.status).toBe('sent');
		expect(chain.payments()).toHaveLength(2);
	});
});

describe('a lagging RPC backend', () => {
	it('does not make a mined payment be signed and paid a second time', async () => {
		const { chain, context } = setup();
		// The count is current; the receipt and the transaction are about 4 seconds behind.
		chain.failNext('missing', { method: 'eth_getTransactionReceipt', times: 4 });
		chain.failNext('missing', { method: 'eth_getTransactionByHash', times: 2 });

		await sendOnce(context());

		expect(chain.payments()).toHaveLength(1);
	});

	it('does not make a referenced payment be paid again', async () => {
		const { chain, context } = setup();
		const before = chain.head;
		await sendOnce(context(), pay({ reference: 'order-1' }));

		// "latest" comes from a backend that has not seen that block; the nonce count has.
		const lagging: RpcTransport = async (request) => {
			const [first, tag] = request.params as [string, string];
			// A count asked for at that older block is the older count.
			if (request.method === 'eth_getTransactionCount' && tag !== 'latest') {
				if (BigInt(tag) <= before) {
					return { status: 200, body: { jsonrpc: '2.0', id: request.id, result: '0x0' } };
				}
			}
			return await chain.transport(
				request.method === 'eth_getBlockByNumber' && first === 'latest'
					? { ...request, params: [`0x${before.toString(16)}`, false] }
					: request,
			);
		};
		await sendOnce(context(lagging), pay({ reference: 'order-1' }));

		expect(chain.payments()).toHaveLength(1);
	});
});
