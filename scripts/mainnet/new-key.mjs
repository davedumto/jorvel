// Development only: makes the demo wallet's key, outside the repo, and prints only its address.
// An existing key is never replaced.
//
//   node scripts/mainnet/new-key.mjs [testnet]
import { addressOf, createKey, keyFile } from './keys.mjs';

const network = process.argv[2] ?? 'mainnet';
if (network !== 'mainnet' && network !== 'testnet') throw new Error('Use: mainnet or testnet.');

const file = keyFile(network, 'demo-key');
const made = createKey(file);
console.log(`${made ? 'New' : 'Existing'} ${network} demo wallet: ${addressOf(file)}`);
console.log(`Its key is in ${file}`);
