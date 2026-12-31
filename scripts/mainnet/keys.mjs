// Development only. The demo's keys live outside the repo, one directory per network, apart from
// the testnet keys used by scripts/testnet, and are never printed.
import { mkdirSync, readFileSync, statSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { dirname, join } from 'node:path';
import { generatePrivateKey, privateKeyToAccount } from 'viem/accounts';

/** On testnet the demo is rehearsed, with keys of its own. */
export function keyFile(network, name, home = homedir()) {
	const directory =
		network === 'mainnet'
			? join(home, '.jorvel-mainnet')
			: join(home, '.jorvel-testnet', 'rehearsal');
	return join(directory, name);
}

/** Writes a new key, unless there is one already. Returns whether it wrote one. */
export function createKey(file) {
	mkdirSync(dirname(file), { recursive: true, mode: 0o700 });
	try {
		writeFileSync(file, generatePrivateKey(), { mode: 0o600, flag: 'wx' });
		return true;
	} catch (error) {
		if (error.code === 'EEXIST') return false;
		throw error;
	}
}

/** The key in a file. No message here repeats what the file holds. */
export function readKey(file) {
	if (statSync(file).mode & 0o077) {
		throw new Error(`Others can read ${file}. Run: chmod 600 ${file}`);
	}
	const key = readFileSync(file, 'utf8').trim();
	if (!/^0x[0-9a-fA-F]{64}$/.test(key)) throw new Error(`${file} does not hold a private key.`);
	return key;
}

export const addressOf = (file) => privateKeyToAccount(readKey(file)).address;
