import { mkdtempSync, readFileSync, rmSync, statSync, chmodSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import { NETWORKS } from '../../src/core/network';
import { addressOf, createKey, keyFile, readKey } from './keys.mjs';
import {
	AMOUNTS,
	readArguments,
	runSteps,
	sweepable,
	sweepTarget,
	unflatten,
	units,
	withdrawable,
} from './plan.mjs';

const TARGET = '0x5aAeb6053F3E94C9b9A09f33669435E7Ef1BeAed';
const WALLET = '0x7F22f54799b9eB149B841b5c40AcC9a80b288932';
const where = { network: NETWORKS.mainnet, wallets: [WALLET] };

describe('the demo’s arguments', () => {
	const run = ['run', '--sweep-to', TARGET, '--confirm-mainnet'];

	it('reads a mainnet run', () => {
		expect(readArguments(run)).toEqual({
			command: 'run',
			network: 'mainnet',
			sweepTo: TARGET,
			pause: false,
			port: 5699,
			n8nVersion: '3.8.4',
		});
	});

	it('needs no confirmation on testnet', () => {
		expect(readArguments(['sweep', '--network', 'testnet', '--sweep-to', TARGET])).toMatchObject({
			command: 'sweep',
			network: 'testnet',
		});
	});

	it.each([
		['mainnet without the confirmation', ['run', '--sweep-to', TARGET], 'real money'],
		['a sweep without it', ['sweep', '--sweep-to', TARGET], 'real money'],
		['no sweep address', ['run', '--confirm-mainnet'], '--sweep-to'],
		['no command', ['--sweep-to', TARGET, '--confirm-mainnet'], 'demo.mjs run|sweep'],
		['another command', ['delete', ...run.slice(1)], 'demo.mjs run|sweep'],
		['two commands', ['run', ...run], 'demo.mjs run|sweep'],
		['another network', [...run, '--network', 'devnet'], 'mainnet or testnet'],
		['an option it does not have', [...run, '--force'], 'force'],
	])('refuses %s', (_name, argv, message) => {
		expect(() => readArguments(argv)).toThrow(message);
	});
});

describe('where the leftovers go', () => {
	it('takes a checksummed address', () => {
		expect(sweepTarget(` ${TARGET} `, where)).toBe(TARGET);
	});

	it.each([
		['not an address', '0x12', 'Not an address'],
		['all lowercase, which has no checksum', TARGET.toLowerCase(), 'checksum'],
		['a mistyped capital', `${TARGET.slice(0, -1)}D`, 'checksum'],
		['the zero address', `0x${'0'.repeat(40)}`, 'zero address'],
		['the Gateway Wallet', NETWORKS.mainnet.gatewayWallet, 'contract'],
		['the USDC contract', NETWORKS.mainnet.usdc, 'contract'],
		['one of the demo wallets', WALLET, 'own wallets'],
	])('refuses %s', (_name, address, message) => {
		expect(() => sweepTarget(address, where)).toThrow(message);
	});
});

describe('the amounts', () => {
	it('leaves the fee, and room for the quote to move, in Gateway', () => {
		expect(withdrawable(100_000n, 20_000n)).toBe(77_000n);
	});

	it('withdraws nothing when the fee would be more than what arrives', () => {
		expect(withdrawable(45_999n, 20_000n)).toBe(0n);
		expect(withdrawable(46_000n, 20_000n)).toBe(23_000n);
		expect(withdrawable(0n, 20_000n)).toBe(0n);
	});

	it('sends all but the gas', () => {
		expect(sweepable(1_000n, 21n, 10n)).toBe(790n);
		expect(sweepable(210n, 21n, 10n)).toBe(0n);
		expect(sweepable(1n, 21n, 10n)).toBe(0n);
	});

	it('asks the demo wallet for enough to pay each step', () => {
		const spent = units(AMOUNTS.payment) + units(AMOUNTS.price);
		expect(units(AMOUNTS.needUsdc)).toBeGreaterThan(spent);
		expect(units(AMOUNTS.needEurc)).toBeGreaterThanOrEqual(units(AMOUNTS.payment));
		// The withdrawal has to cover a fee of about 0.02 USDC, with room.
		expect(withdrawable(units(AMOUNTS.price), units('0.02'))).toBeGreaterThan(0n);
	});
});

describe('the steps', () => {
	it('stops at the first that fails', async () => {
		const done = [];
		const step = (name, fail) => ({
			name,
			run: async () => {
				done.push(name);
				if (fail) throw new Error('no answer');
			},
		});
		const titles = [];

		await expect(
			runSteps([step('one'), step('two', true), step('three')], {
				before: async (title) => titles.push(title),
			}),
		).rejects.toThrow('Step "two" failed: no answer');
		expect(done).toEqual(['one', 'two']);
		expect(titles).toEqual(['[1/3] one', '[2/3] two']);
	});

	it('does a step only after what comes before it says so', async () => {
		const done = [];
		await expect(
			runSteps([{ name: 'one', run: async () => done.push('one') }], {
				before: async () => {
					throw new Error('stopped');
				},
			}),
		).rejects.toThrow('stopped');
		expect(done).toEqual([]);
	});
});

describe('n8n’s run data', () => {
	it('is read back from its flatted form', () => {
		const text = '[{"a":"1","n":2,"list":"2","none":null},{"name":"3"},["1","3"],"payment"]';
		expect(unflatten(text)).toEqual({
			a: { name: 'payment' },
			n: 2,
			list: [{ name: 'payment' }, 'payment'],
			none: null,
		});
	});
});

describe('the demo’s keys', () => {
	let directory;
	beforeEach(() => {
		directory = mkdtempSync(join(tmpdir(), 'jorvel-keys-'));
	});
	afterEach(() => rmSync(directory, { recursive: true, force: true }));

	it('are kept apart for each network, outside the repo', () => {
		expect(keyFile('mainnet', 'demo-key', '/home/me')).toBe('/home/me/.jorvel-mainnet/demo-key');
		expect(keyFile('testnet', 'demo-key', '/home/me')).toBe(
			'/home/me/.jorvel-testnet/rehearsal/demo-key',
		);
	});

	it('are written once, readable by their owner only, and never replaced', () => {
		const file = join(directory, 'sub', 'key');
		expect(createKey(file)).toBe(true);
		const written = readFileSync(file, 'utf8');
		expect(createKey(file)).toBe(false);
		expect(readFileSync(file, 'utf8')).toBe(written);
		expect(statSync(file).mode & 0o777).toBe(0o600);
		expect(readKey(file)).toBe(written);
		expect(addressOf(file)).toMatch(/^0x[0-9a-fA-F]{40}$/);
	});

	it('are refused when others can read the file', () => {
		const file = join(directory, 'key');
		createKey(file);
		chmodSync(file, 0o644);
		expect(() => readKey(file)).toThrow('chmod 600');
	});

	it('are never repeated when a file holds something else', () => {
		const file = join(directory, 'key');
		const almost = `0x${'ab'.repeat(31)}`;
		writeFileSync(file, almost, { mode: 0o600 });
		expect(() => readKey(file)).toThrow('does not hold a private key');
		expect(() => readKey(file)).not.toThrow(almost.slice(2, 18));
	});
});
