// Development only: sends Arc TESTNET transactions for the live run. Never used by the package.
// Keys live in ~/.jorvel-testnet/, outside the repo, and are never printed.
//
//   node scripts/testnet/send.mjs addresses
//   node scripts/testnet/send.mjs balances
//   node scripts/testnet/send.mjs native|usdc|eurc|memo <amount> [memo text]
//   node scripts/testnet/send.mjs deposit <amount>   (the watched wallet's USDC into Gateway)
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import {
	createPublicClient,
	createWalletClient,
	defineChain,
	encodeFunctionData,
	formatUnits,
	http,
	keccak256,
	parseAbi,
	parseUnits,
	toHex,
} from 'viem';
import { generatePrivateKey, privateKeyToAccount } from 'viem/accounts';

const RPC = 'https://rpc.testnet.arc.io';
const USDC = '0x3600000000000000000000000000000000000000';
const EURC = '0x89B50855Aa3bE2F677cD6303Cec089B5F319D72a';
const MEMO = '0x5294E9927c3306DcBaDb03fe70b92e01cCede505';
const GATEWAY_WALLET = '0x0077777d7EBA4688BDeF3E311b846F25870A19B9';

const chain = defineChain({
	id: 5042002,
	name: 'Arc testnet',
	nativeCurrency: { name: 'USDC', symbol: 'USDC', decimals: 18 },
	rpcUrls: { default: { http: [RPC] } },
});

const erc20 = parseAbi([
	'function transfer(address to, uint256 amount) returns (bool)',
	'function balanceOf(address owner) view returns (uint256)',
	'function approve(address spender, uint256 amount) returns (bool)',
]);
const gatewayAbi = parseAbi(['function deposit(address token, uint256 value)']);
const memoAbi = parseAbi([
	'function memo(address target, bytes data, bytes32 memoId, bytes memoData)',
]);

/** Reads the key in a file, creating it first if there is none. */
function account(name) {
	const directory = join(homedir(), '.jorvel-testnet');
	const file = join(directory, name);
	if (!existsSync(file)) {
		mkdirSync(directory, { recursive: true, mode: 0o700 });
		writeFileSync(file, generatePrivateKey(), { mode: 0o600, flag: 'wx' });
	}
	return privateKeyToAccount(readFileSync(file, 'utf8').trim());
}

const payer = account('key');
const watched = account('watched-key');
const client = createPublicClient({ chain, transport: http() });
const wallet = createWalletClient({ account: payer, chain, transport: http() });
const [command, value, memoText] = process.argv.slice(2);

const balance = (token, owner) =>
	client.readContract({ address: token, abi: erc20, functionName: 'balanceOf', args: [owner] });

async function send() {
	const transfer = (units) =>
		encodeFunctionData({ abi: erc20, functionName: 'transfer', args: [watched.address, units] });
	switch (command) {
		case 'native':
			return wallet.sendTransaction({ to: watched.address, value: parseUnits(value, 18) });
		case 'usdc':
			return wallet.sendTransaction({ to: USDC, data: transfer(parseUnits(value, 6)) });
		case 'eurc':
			return wallet.sendTransaction({ to: EURC, data: transfer(parseUnits(value, 6)) });
		case 'memo':
			return wallet.writeContract({
				address: MEMO,
				abi: memoAbi,
				functionName: 'memo',
				args: [USDC, transfer(parseUnits(value, 6)), keccak256(toHex(memoText)), toHex(memoText)],
			});
		default:
			throw new Error(`Unknown command: ${command}`);
	}
}

/**
 * Credits the watched wallet's Gateway balance. The Gateway Wallet must pull the tokens through
 * deposit(): USDC sent to it with a plain transfer is not credited and is lost.
 */
async function deposit() {
	const owner = createWalletClient({ account: watched, chain, transport: http() });
	const units = parseUnits(value, 6);
	const steps = [
		['approve', { address: USDC, abi: erc20, args: [GATEWAY_WALLET, units] }],
		['deposit', { address: GATEWAY_WALLET, abi: gatewayAbi, args: [USDC, units] }],
	];
	for (const [functionName, call] of steps) {
		const hash = await owner.writeContract({ ...call, functionName });
		const receipt = await client.waitForTransactionReceipt({ hash });
		console.log(
			JSON.stringify({ step: functionName, amount: value, hash, status: receipt.status }),
		);
		if (receipt.status !== 'success') throw new Error(`${functionName} reverted`);
	}
}

if (command === 'addresses') {
	console.log(JSON.stringify({ payer: payer.address, watched: watched.address }));
} else if (command === 'balances') {
	for (const [name, who] of [
		['payer', payer],
		['watched', watched],
	]) {
		const usdc = formatUnits(await balance(USDC, who.address), 6);
		const eurc = formatUnits(await balance(EURC, who.address), 6);
		console.log(`${name} ${who.address} USDC ${usdc} EURC ${eurc}`);
	}
} else if (command === 'deposit') {
	await deposit();
} else {
	const hash = await send();
	const receipt = await client.waitForTransactionReceipt({ hash });
	const block = await client.getBlock({ blockNumber: receipt.blockNumber });
	console.log(
		JSON.stringify({
			command,
			amount: value,
			hash,
			status: receipt.status,
			block: Number(receipt.blockNumber),
			blockTime: Number(block.timestamp),
		}),
	);
}
