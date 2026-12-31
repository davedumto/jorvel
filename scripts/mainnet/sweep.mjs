// Development only: sends everything the demo wallets hold to one address. It reads what is there
// each time, so it is safe to run again, and it needs no n8n.
import { formatUnits, parseAbi } from 'viem';

import { sweepable, units, withdrawable } from './plan.mjs';

export const erc20 = parseAbi([
	'function transfer(address to, uint256 amount) returns (bool)',
	'function balanceOf(address owner) view returns (uint256)',
]);

/** Enough USDC, at 18 decimals, for a token transfer and the sweep that follows it. */
const GAS_FLOOR = units('0.01', 18);
const GAS_TOP_UP = units('0.02', 18);

async function withdrawGateway({ gateway, wallet, log }) {
	const balance = await gateway.held(wallet.account.address);
	if (balance === 0n) return;
	const amount = withdrawable(balance, await gateway.fee(wallet.account.address));
	if (amount === 0n) {
		log(
			`${wallet.name}: ${formatUnits(balance, 6)} USDC stays in Gateway, less than twice the withdrawal fee.`,
		);
		return;
	}
	const result = await gateway.withdraw(wallet, amount);
	log(
		`${wallet.name}: withdrew ${result.amount} USDC from Gateway, ${result.status} ${result.explorerLink ?? ''}`,
	);
	if (result.status !== 'sent') {
		throw new Error(`The withdrawal is ${result.status}. Run the sweep again in a few minutes.`);
	}
}

/** Sends a transaction and waits until it is in a block and has succeeded. */
export async function confirmed(publicClient, send) {
	const hash = await send();
	const receipt = await publicClient.waitForTransactionReceipt({ hash });
	if (receipt.status !== 'success') throw new Error(`Transaction ${hash} reverted.`);
	return hash;
}

export async function sweep({ network, publicClient, gateway, wallets, to, log }) {
	const link = (hash) => `${network.explorerUrl}/tx/${hash}`;
	const native = (wallet) => publicClient.getBalance({ address: wallet.account.address });
	const eurcOf = (wallet) =>
		publicClient.readContract({
			address: network.eurc,
			abi: erc20,
			functionName: 'balanceOf',
			args: [wallet.account.address],
		});

	for (const wallet of wallets) await withdrawGateway({ gateway, wallet, log });

	// EURC first, while there is still USDC to pay its gas with.
	for (const wallet of wallets) {
		const amount = await eurcOf(wallet);
		if (amount === 0n) continue;
		if ((await native(wallet)) < GAS_FLOOR) {
			const funder = [];
			for (const other of wallets) {
				if (other !== wallet && (await native(other)) >= GAS_TOP_UP + GAS_FLOOR) funder.push(other);
			}
			if (funder.length === 0) {
				throw new Error(
					`${wallet.name} holds EURC and no wallet has USDC for its gas. Send 0.02 USDC to ${wallet.account.address} and run the sweep again.`,
				);
			}
			await confirmed(publicClient, () =>
				funder[0].client.sendTransaction({ to: wallet.account.address, value: GAS_TOP_UP }),
			);
		}
		const hash = await confirmed(publicClient, () =>
			wallet.client.writeContract({
				address: network.eurc,
				abi: erc20,
				functionName: 'transfer',
				args: [to, amount],
			}),
		);
		log(`${wallet.name}: swept ${formatUnits(amount, 6)} EURC ${link(hash)}`);
	}

	for (const wallet of wallets) {
		const balance = await native(wallet);
		// Estimating a send from an empty wallet fails, and there is nothing to send.
		if (balance === 0n) continue;
		const gas = await publicClient.estimateGas({ account: wallet.account, to, value: 1n });
		// Both fee fields the same, so the price per unit of gas is exactly this.
		const price = ((await publicClient.getGasPrice()) * 12n) / 10n;
		const value = sweepable(balance, gas, price);
		if (value === 0n) continue;
		const hash = await confirmed(publicClient, () =>
			wallet.client.sendTransaction({
				to,
				value,
				gas,
				maxFeePerGas: price,
				maxPriorityFeePerGas: price,
			}),
		);
		log(`${wallet.name}: swept ${formatUnits(value, 18)} USDC ${link(hash)}`);
	}

	for (const wallet of wallets) {
		const { address } = wallet.account;
		log(
			`${wallet.name} ${address} now holds ${formatUnits(await native(wallet), 18)} USDC, ${formatUnits(await eurcOf(wallet), 6)} EURC, ${formatUnits(await gateway.held(address), 6)} USDC in Gateway`,
		);
	}
}
