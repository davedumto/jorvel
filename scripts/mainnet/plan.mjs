// Development only: the demo's decisions, apart from anything that moves money, so they are tested.
import { parseArgs } from 'node:util';
import { getAddress, isAddress, parseUnits } from 'viem';

/** Real money on mainnet, so as little as shows each step. */
export const AMOUNTS = {
	/** Paid to the shop in USDC, and again in EURC. The USDC also pays the shop's gas. */
	payment: '0.1',
	/** The Pay-to-Run price. The withdrawal's fee, about 0.02 USDC, comes out of it. */
	price: '0.1',
	/** What the demo wallet must hold: the payment, the deposit, and gas. */
	needUsdc: '0.3',
	needEurc: '0.1',
};

export const USAGE = `node scripts/mainnet/demo.mjs run|sweep --sweep-to <address> --confirm-mainnet
  run                runs the demo, then sends everything left to --sweep-to
  sweep              only sends everything left to --sweep-to; safe to run again
  --network testnet  rehearses on testnet, with rehearsal keys; needs no --confirm-mainnet
  --pause            waits for Enter before each step
  --port 5699        the port for the local n8n
  --n8n-version 3.8.4`;

export function readArguments(argv) {
	const { values, positionals } = parseArgs({
		args: argv,
		allowPositionals: true,
		options: {
			'sweep-to': { type: 'string' },
			'confirm-mainnet': { type: 'boolean', default: false },
			network: { type: 'string', default: 'mainnet' },
			pause: { type: 'boolean', default: false },
			port: { type: 'string', default: '5699' },
			'n8n-version': { type: 'string', default: '3.8.4' },
		},
	});
	const [command, ...rest] = positionals;
	if ((command !== 'run' && command !== 'sweep') || rest.length > 0) throw new Error(USAGE);
	const { network } = values;
	if (network !== 'mainnet' && network !== 'testnet') {
		throw new Error('--network is mainnet or testnet.');
	}
	if (values['sweep-to'] === undefined) throw new Error('Say where leftovers go: --sweep-to.');
	if (network === 'mainnet' && !values['confirm-mainnet']) {
		throw new Error('This moves real money on Arc mainnet. Add --confirm-mainnet to allow it.');
	}
	return {
		command,
		network,
		sweepTo: values['sweep-to'],
		pause: values.pause,
		port: Number(values.port),
		n8nVersion: values['n8n-version'],
	};
}

/**
 * The address everything is sent to at the end. It cannot be taken back, so a typing mistake must
 * not get through: the checksum is required.
 */
export function sweepTarget(text, { network, wallets }) {
	const address = text.trim();
	if (!isAddress(address, { strict: false })) throw new Error(`Not an address: ${address}`);
	if (getAddress(address) !== address) {
		throw new Error(
			`The sweep address must be written with its checksum, as ${getAddress(address)}. Check that this is the address you mean.`,
		);
	}
	const same = (other) => other.toLowerCase() === address.toLowerCase();
	if (/^0x0{40}$/.test(address)) throw new Error('The sweep address is the zero address.');
	const { usdc, eurc, memo, gatewayWallet, gatewayMinter } = network;
	if ([usdc, eurc, memo, gatewayWallet, gatewayMinter].some(same)) {
		throw new Error(`${address} is a contract: what is sent to it is lost.`);
	}
	if (wallets.some(same)) throw new Error('The sweep address is one of the demo’s own wallets.');
	return address;
}

/**
 * What to withdraw from a Gateway balance, in base units: all but the fee, with room for the quote
 * to move before the withdrawal asks again. 0 when the fee would be more than what arrives.
 */
export function withdrawable(balance, fee) {
	const allowed = (fee * 115n + 99n) / 100n;
	const amount = balance - allowed;
	return amount >= allowed ? amount : 0n;
}

/** The native USDC to send so that nothing is left after gas, or 0 when gas would take it all. */
export function sweepable(balance, gas, gasPrice) {
	const value = balance - gas * gasPrice;
	return value > 0n ? value : 0n;
}

/** One step after another. A step that fails stops the run: nothing after it happens. */
export async function runSteps(steps, { before }) {
	for (const [index, step] of steps.entries()) {
		await before(`[${index + 1}/${steps.length}] ${step.name}`);
		try {
			await step.run();
		} catch (error) {
			throw new Error(`Step "${step.name}" failed: ${error.message}`, { cause: error });
		}
	}
}

export const units = (amount, decimals = 6) => parseUnits(amount, decimals);

/** n8n stores run data as a "flatted" JSON array: every string inside points at an entry. */
export function unflatten(text) {
	const entries = JSON.parse(text);
	const revived = new Map();
	const revive = (index) => {
		if (revived.has(index)) return revived.get(index);
		const value = entries[index];
		if (value === null || typeof value !== 'object') return value;
		const out = Array.isArray(value) ? [] : {};
		revived.set(index, out);
		for (const [key, child] of Object.entries(value)) {
			out[key] = typeof child === 'string' ? revive(Number(child)) : child;
		}
		return out;
	};
	return revive(0);
}
