import { describe, expect, it } from 'vitest';

import { NETWORKS } from '../../src/core/network';
import { units } from './plan.mjs';
import { sweep } from './sweep.mjs';

const network = NETWORKS.mainnet;
const TARGET = '0x5aAeb6053F3E94C9b9A09f33669435E7Ef1BeAed';
const GAS = 21_000n;
const PRICE = 25_000_000_000n;
const usdc = (amount) => units(amount, 18);

/** Two wallets, the chain and Gateway, holding what each test gives them. */
function setup(holdings) {
	const state = new Map();
	const done = [];
	const logged = [];
	const wallets = ['shop', 'customer'].map((name, index) => {
		const address = `0x${String(index + 1).repeat(40)}`;
		state.set(address, { usdc: 0n, eurc: 0n, gateway: 0n, ...holdings[name] });
		const spend = (cost) => (state.get(address).usdc -= cost);
		return {
			name,
			key: 'unused',
			account: { address },
			client: {
				async sendTransaction({ to, value, gas = GAS, maxFeePerGas = PRICE }) {
					spend(value + gas * maxFeePerGas);
					if (state.has(to)) state.get(to).usdc += value;
					done.push([name, 'USDC', to, value]);
					return '0xhash';
				},
				async writeContract({ args: [to, amount] }) {
					spend(GAS * PRICE);
					state.get(address).eurc -= amount;
					done.push([name, 'EURC', to, amount]);
					return '0xhash';
				},
			},
		};
	});
	const publicClient = {
		getBalance: async ({ address }) => state.get(address).usdc,
		readContract: async ({ args: [owner] }) => state.get(owner).eurc,
		getGasPrice: async () => PRICE,
		async estimateGas({ account, value }) {
			// As Arc answers a send of more than the wallet holds.
			if (state.get(account.address).usdc < value) throw new Error('revert: OutOfFunds');
			return GAS;
		},
		waitForTransactionReceipt: async () => ({ status: 'success' }),
	};
	const gateway = {
		held: async (address) => state.get(address).gateway,
		fee: async () => 20_000n,
		async withdraw(wallet, amount) {
			const held = state.get(wallet.account.address);
			held.gateway -= amount + 20_000n;
			held.usdc += amount * 10n ** 12n;
			done.push([wallet.name, 'withdraw', amount]);
			return { status: holdings.withdrawal ?? 'sent', amount: String(amount) };
		},
	};
	const run = () =>
		sweep({
			network,
			publicClient,
			gateway,
			wallets,
			to: TARGET,
			log: (line) => logged.push(line),
		});
	const [shop, customer] = wallets.map((wallet) => state.get(wallet.account.address));
	return { run, done, logged, shop, customer, wallets };
}

const steps = (done) => done.map(([name, what]) => `${name} ${what}`);

describe('the sweep', () => {
	it('does nothing to empty wallets, so it can be run again', async () => {
		const { run, done, logged } = setup({});
		await run();
		await run();

		expect(done).toEqual([]);
		expect(logged).toHaveLength(4);
	});

	it('takes Gateway first, then EURC, and USDC last, leaving no USDC behind', async () => {
		const { run, done, shop, customer } = setup({
			shop: { usdc: usdc('0.1'), eurc: units('0.1'), gateway: units('0.1') },
			customer: { usdc: usdc('0.2') },
		});
		await run();

		expect(steps(done)).toEqual(['shop withdraw', 'shop EURC', 'shop USDC', 'customer USDC']);
		expect(done.filter(([, what]) => what !== 'withdraw').map(([, , to]) => to)).toEqual(
			Array(3).fill(TARGET),
		);
		expect([shop.usdc, shop.eurc, customer.usdc]).toEqual([0n, 0n, 0n]);
	});

	it('leaves in Gateway what is not worth the fee, and says so', async () => {
		const { run, done, logged, shop } = setup({ shop: { gateway: units('0.002646') } });
		await run();

		expect(done).toEqual([]);
		expect(shop.gateway).toBe(units('0.002646'));
		expect(logged[0]).toContain('0.002646 USDC stays in Gateway');
	});

	it('stops when a withdrawal is not confirmed, before moving anything else', async () => {
		const { run, done } = setup({
			shop: { usdc: usdc('0.1'), gateway: units('0.1') },
			withdrawal: 'unknown',
		});

		await expect(run()).rejects.toThrow('The withdrawal is unknown');
		expect(steps(done)).toEqual(['shop withdraw']);
	});

	it('gives a wallet that holds only EURC the gas for it, from the other one', async () => {
		const { run, done, shop, wallets } = setup({
			shop: { eurc: units('0.1') },
			customer: { usdc: usdc('0.2') },
		});
		await run();

		expect(steps(done)).toEqual(['customer USDC', 'shop EURC', 'shop USDC', 'customer USDC']);
		expect(done[0][2]).toBe(wallets[0].account.address);
		expect(shop.eurc).toBe(0n);
		expect(shop.usdc).toBe(0n);
	});

	it('says where to send gas when no wallet can pay it', async () => {
		const { run, done, wallets } = setup({ shop: { eurc: units('0.1') } });

		await expect(run()).rejects.toThrow(wallets[0].account.address);
		expect(done).toEqual([]);
	});
});
