// Development only: the demo on Arc MAINNET, with real money. The package's nodes run in a local
// n8n; this script is the customer. Each step stops the run if it fails, and `sweep` then sends
// what the demo's wallets hold to the address you give. See plan.mjs for the amounts.
//
//   npm run build && node scripts/mainnet/demo.mjs run --sweep-to <address> --confirm-mainnet
//
// `--network testnet` rehearses the same steps on testnet.
import { execFileSync } from 'node:child_process';
import { randomBytes, randomUUID } from 'node:crypto';
import { existsSync } from 'node:fs';
import { createInterface } from 'node:readline/promises';
import { fileURLToPath } from 'node:url';
import { GatewayClient } from '@circle-fin/x402-batching/client';
import {
	createPublicClient,
	createWalletClient,
	defineChain,
	formatUnits,
	hexToString,
	http,
	keccak256,
	toHex,
} from 'viem';
import { privateKeyToAccount } from 'viem/accounts';

import { createKey, keyFile, readKey } from './keys.mjs';
import { startN8n } from './n8n.mjs';
import {
	encodeMemoCall,
	encodeTransfer,
	gatewayActions,
	gatewayFor,
	NETWORKS,
	quoteWithdrawal,
	sleep,
} from './package.mjs';
import { AMOUNTS, readArguments, runSteps, sweepTarget, units, withdrawable } from './plan.mjs';
import { confirmed, erc20, sweep } from './sweep.mjs';

const repo = fileURLToPath(new URL('../../', import.meta.url));
const log = (line) => console.log(line);

const options = readArguments(process.argv.slice(2));
const network = NETWORKS[options.network];
const chain = defineChain({
	id: network.chainId,
	name: options.network === 'mainnet' ? 'Arc' : 'Arc Testnet',
	nativeCurrency: { name: 'USDC', symbol: 'USDC', decimals: 18 },
	rpcUrls: { default: { http: [network.rpcUrl] } },
});
const publicClient = createPublicClient({ chain, transport: http() });

function walletFrom(name, file) {
	const key = readKey(file);
	const account = privateKeyToAccount(key);
	return { name, key, account, client: createWalletClient({ account, chain, transport: http() }) };
}

const buyerFile = keyFile(options.network, 'demo-key');
if (!existsSync(buyerFile)) {
	throw new Error(`There is no demo key. Run: node scripts/mainnet/new-key.mjs ${options.network}`);
}
// The shop's key: Circle refuses a payment from a wallet to itself. It holds nothing until the demo.
createKey(keyFile(options.network, 'shop-key'));
const buyer = walletFrom('customer', buyerFile);
const shop = walletFrom('shop', keyFile(options.network, 'shop-key'));
const wallets = [shop, buyer];
const to = sweepTarget(options.sweepTo, {
	network,
	wallets: wallets.map((wallet) => wallet.account.address),
});
if ((await publicClient.getChainId()) !== network.chainId) {
	throw new Error(`${network.rpcUrl} is not on chain ${network.chainId}.`);
}

const leftovers = { network, publicClient, gateway: gatewayActions(network), wallets, to, log };
const link = (hash) => `${network.explorerUrl}/tx/${hash}`;
const run = `demo-${Date.now().toString(36)}-${randomBytes(3).toString('hex')}`;
let n8n;
const workflows = {};
let buyUrl;

const terminal = createInterface({ input: process.stdin, output: process.stdout });
async function before(title) {
	log(`\n${title}`);
	if (options.pause) await terminal.question('      Enter to do it, Ctrl+C to stop. ');
}

/** Asks until there is an answer that is not undefined. */
async function until(what, seconds, every, read) {
	const started = Date.now();
	let told = started;
	for (;;) {
		const found = await read();
		if (found !== undefined) return found;
		if (Date.now() - started > seconds * 1000) {
			throw new Error(`Waited ${seconds} seconds for ${what}.`);
		}
		if (Date.now() - told > 120_000) {
			told = Date.now();
			log(`      still waiting for ${what}, ${Math.round((told - started) / 60_000)} min`);
		}
		await sleep(every * 1000);
	}
}

const node = (name, type, parameters, position, more = {}) => ({
	id: randomUUID(),
	name,
	type,
	typeVersion: 1,
	position: [position, 0],
	parameters,
	...more,
});
const connect = (from, next) => ({ [from]: { main: [[{ node: next, type: 'main', index: 0 }]] } });

/** A webhook that runs one Arc Send operation and replies with what it returned. */
async function publishSend(path, parameters, credential) {
	const webhook = node(
		'Webhook',
		'n8n-nodes-base.webhook',
		{ httpMethod: 'POST', path, responseMode: 'lastNode', responseData: 'allEntries', options: {} },
		0,
		{ typeVersion: 2, webhookId: randomUUID() },
	);
	const send = node('Arc Send', 'n8n-nodes-jorvel.arcSend', parameters, 300, {
		credentials: { arcAccountApi: credential },
	});
	return n8n.publish(`Jorvel demo: ${path}`, [webhook, send], connect('Webhook', 'Arc Send'));
}

async function sent(path, body) {
	const { status, text } = await n8n.webhook(path, body);
	if (status !== 200) throw new Error(`n8n answered HTTP ${status}: ${text.slice(0, 500)}`);
	return JSON.parse(text)[0];
}

/** The customer pays the shop through Arc's Memo contract, and the trigger must report it. */
async function pay(token, amount) {
	const memo = `${run} paid in ${token}`;
	const address = token === 'USDC' ? network.usdc : network.eurc;
	const data = encodeMemoCall({
		target: address,
		data: encodeTransfer(shop.account.address, units(amount)),
		memoId: keccak256(toHex(memo)),
		memo: new TextEncoder().encode(memo),
	});
	const hash = await confirmed(publicClient, () =>
		buyer.client.sendTransaction({ to: network.memo, data }),
	);
	log(`      sent ${amount} ${token} ${link(hash)}`);
	const payment = await until('the trigger to report it', 180, 3, async () => {
		for (const { outputs } of await n8n.runs(workflows.trigger)) {
			const found = outputs['Arc Payment Trigger'];
			if (found?.transactionHash === hash) return found;
		}
		return undefined;
	});
	if (payment.token !== token || payment.amount !== amount || hexToString(payment.memo) !== memo) {
		throw new Error(`The trigger reported something else: ${JSON.stringify(payment)}`);
	}
	log(
		`      the trigger ran: ${payment.amount} ${payment.token} from ${payment.sender}, memo "${memo}"`,
	);
}

const buyerGateway = new GatewayClient({
	chain: options.network === 'mainnet' ? 'arc' : 'arcTestnet',
	rpcUrl: network.rpcUrl,
	privateKey: buyer.key,
});

const steps = [
	{
		name: 'Check the wallets',
		async run() {
			execFileSync('docker', ['version'], { stdio: 'pipe' });
			// The deposit goes to the address the buyer's client names. It must be Circle's.
			const wallet = buyerGateway.chainConfig.gatewayWallet;
			if (wallet.toLowerCase() !== network.gatewayWallet.toLowerCase()) {
				throw new Error(`The buyer's client would deposit into ${wallet}.`);
			}
			const usdc = await publicClient.getBalance({ address: buyer.account.address });
			const eurc = await publicClient.readContract({
				address: network.eurc,
				abi: erc20,
				functionName: 'balanceOf',
				args: [buyer.account.address],
			});
			log(`      customer ${buyer.account.address}`);
			log(`      shop     ${shop.account.address}`);
			log(`      leftovers go to ${to}`);
			log(`      customer holds ${formatUnits(usdc, 18)} USDC and ${formatUnits(eurc, 6)} EURC`);
			if (usdc < units(AMOUNTS.needUsdc, 18) || eurc < units(AMOUNTS.needEurc)) {
				throw new Error(
					`Send at least ${AMOUNTS.needUsdc} USDC and ${AMOUNTS.needEurc} EURC to ${buyer.account.address} first.`,
				);
			}
		},
	},
	{
		name: `Start n8n ${options.n8nVersion} with the package and publish the workflows`,
		async run() {
			n8n = await startN8n({ version: options.n8nVersion, port: options.port, repo });
			const credential = await n8n.credential('Shop', {
				network: options.network,
				rpcUrl: '',
				wsUrl: '',
				receivingAddress: shop.account.address,
				privateKey: shop.key,
			});
			const trigger = node(
				'Arc Payment Trigger',
				'n8n-nodes-jorvel.arcPaymentTrigger',
				{
					watchedAddress: shop.account.address,
					token: 'both',
					minimumAmount: '0',
					ignoreMintedUsdc: true,
					options: {},
				},
				0,
				{ credentials: { arcAccountApi: credential } },
			);
			workflows.trigger = await n8n.publish(
				'Jorvel demo: payments',
				[trigger, node('Handle the payment', 'n8n-nodes-base.noOp', {}, 300)],
				connect('Arc Payment Trigger', 'Handle the payment'),
			);
			await publishSend(
				'demo-refund',
				{
					operation: 'send',
					recipient: '={{ $json.body.recipient }}',
					token: '={{ $json.body.token }}',
					amount: '={{ $json.body.amount }}',
					additionalFields: {
						memo: '={{ $json.body.memo }}',
						paymentReference: '={{ $json.body.reference }}',
					},
				},
				credential,
			);
			await publishSend(
				'demo-withdraw',
				{
					operation: 'withdrawFromGateway',
					withdrawAmount: '={{ $json.body.amount }}',
					withdrawFields: { reference: '={{ $json.body.reference }}' },
				},
				credential,
			);
			const sell = node(
				'Arc Pay-to-Run',
				'n8n-nodes-jorvel.arcPayToRun',
				{ price: AMOUNTS.price, description: 'One demo report', replyMode: 'receipt' },
				0,
				{ credentials: { arcAccountApi: credential }, webhookId: randomUUID() },
			);
			const report = node(
				'Make the report',
				'n8n-nodes-base.set',
				{
					assignments: {
						assignments: [
							{
								id: randomUUID(),
								name: 'report',
								type: 'string',
								value: '=Report {{ $json.body.order }} for {{ $json.payer }}',
							},
						],
					},
					options: {},
				},
				300,
				{ typeVersion: 3.4 },
			);
			workflows.sell = await n8n.publish(
				'Jorvel demo: sell a report',
				[sell, report],
				connect('Arc Pay-to-Run', 'Make the report'),
			);
			buyUrl = `${sell.webhookId}/pay`;
			// Asked without a payment it answers 402, once n8n has registered it.
			const { status } = await n8n.webhook(buyUrl, {});
			if (status !== 402) throw new Error(`Pay-to-Run answered HTTP ${status}, not 402.`);
			// The trigger reports payments from where the chain is when it starts.
			await sleep(5_000);
			if (options.pause) {
				log(`      n8n is at ${n8n.url}, login ${n8n.owner.email} / ${n8n.owner.password}`);
			}
		},
	},
	{
		name: `The customer pays ${AMOUNTS.payment} USDC with a memo`,
		run: () => pay('USDC', AMOUNTS.payment),
	},
	{
		name: `The customer pays ${AMOUNTS.payment} EURC with a memo`,
		run: () => pay('EURC', AMOUNTS.payment),
	},
	{
		name: 'The shop refunds the EURC, with a reference, and asks again',
		async run() {
			const refund = {
				recipient: buyer.account.address,
				token: 'EURC',
				amount: AMOUNTS.payment,
				memo: `Refund for ${run}`,
				reference: `refund-${run}`,
			};
			const first = await sent('demo-refund', refund);
			if (first.status !== 'sent') throw new Error(`The refund is ${first.status}.`);
			log(`      refunded ${first.explorerLink}`);
			const again = await sent('demo-refund', refund);
			if (again.status !== 'already sent' || again.transactionHash !== first.transactionHash) {
				throw new Error(`The repeat was not recognised: ${JSON.stringify(again)}`);
			}
			log('      asked again: "already sent", nothing was signed');
		},
	},
	{
		name: `The customer puts ${AMOUNTS.price} USDC into Circle Gateway`,
		async run() {
			const needed = units(AMOUNTS.price);
			const available = async () => (await buyerGateway.getBalances()).gateway.available;
			if ((await available()) < needed) {
				const { depositTxHash } = await buyerGateway.deposit(AMOUNTS.price);
				log(`      deposited ${link(depositTxHash)}`);
			}
			await until('Circle to credit the deposit', 1800, 5, async () =>
				(await available()) >= needed ? true : undefined,
			);
		},
	},
	{
		name: `The customer buys one run for ${AMOUNTS.price} USDC (Pay-to-Run, receipt mode)`,
		async run() {
			const { data } = await buyerGateway.pay(`${n8n.url}/webhook/${buyUrl}`, {
				method: 'POST',
				body: { order: run },
			});
			if (!data?.success) throw new Error(`Not bought: ${JSON.stringify(data)}`);
			log(`      paid, transfer ${data.transferId}`);
			const report = await until('the workflow run', 120, 2, async () => {
				for (const { outputs } of await n8n.runs(workflows.sell)) {
					if (outputs['Arc Pay-to-Run']?.transferId === data.transferId) {
						return outputs['Make the report']?.report;
					}
				}
				return undefined;
			});
			log(`      the workflow ran: ${report}`);
		},
	},
	{
		name: 'Wait for Circle to credit the shop (10 to 20 minutes on testnet)',
		async run() {
			const gateway = gatewayFor(network);
			await until('the shop’s Gateway balance', 3600, 30, async () => {
				const { units: held } = await gateway.balance(shop.account.address, network.cctpDomain);
				if (held < units(AMOUNTS.price)) return undefined;
				log(`      credited: ${formatUnits(held, 6)} USDC`);
				return held;
			});
		},
	},
	{
		name: 'The shop withdraws its earnings from Gateway',
		async run() {
			const { address } = shop.account;
			const held = (await gatewayFor(network).balance(address, network.cctpDomain)).units;
			const { fee } = await quoteWithdrawal(network, address);
			const amount = withdrawable(held, fee.units);
			if (amount === 0n) {
				throw new Error(`The fee, ${formatUnits(fee.units, 6)} USDC, is too high to withdraw.`);
			}
			const withdrawal = { amount: formatUnits(amount, 6), reference: `payout-${run}` };
			const first = await sent('demo-withdraw', withdrawal);
			if (first.status !== 'sent') throw new Error(`The withdrawal is ${first.status}.`);
			log(`      withdrew ${first.amount} USDC, fee ${first.fee} ${first.explorerLink}`);
			const again = await sent('demo-withdraw', withdrawal);
			if (again.status !== 'already withdrawn') {
				throw new Error(`The repeat was not recognised: ${JSON.stringify(again)}`);
			}
			log('      asked again: "already withdrawn", nothing was signed');
		},
	},
	{
		name: `Send everything left to ${to}`,
		run: () => sweep(leftovers),
	},
];

const stop = () => n8n?.stop();
process.once('SIGINT', () => {
	stop();
	process.exit(130);
});

try {
	log(`Arc ${options.network}, run ${run}`);
	if (options.command === 'sweep') {
		await sweep(leftovers);
	} else {
		await runSteps(steps, { before });
		log('\nThe demo is complete.');
	}
} catch (error) {
	console.error(`\n${error.message}`);
	if (n8n) console.error(n8n.logs());
	console.error(
		`\nNothing after that step was done. To get the funds back:\n  node scripts/mainnet/demo.mjs sweep --network ${options.network} --sweep-to ${to}${options.network === 'mainnet' ? ' --confirm-mainnet' : ''}`,
	);
	process.exitCode = 1;
} finally {
	stop();
	terminal.close();
}
