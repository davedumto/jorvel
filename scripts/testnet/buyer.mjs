// Development only: pays an Arc Pay-to-Run webhook on TESTNET with Circle's buyer client, as in
// https://developers.circle.com/gateway/nanopayments/quickstarts/buyer. Never used by the package.
// The payer's key is read from ~/.jorvel-testnet/key, made by send.mjs, and is never printed.
//
//   node scripts/testnet/buyer.mjs balances [address]
//   node scripts/testnet/buyer.mjs deposit <amount>          (the payer's USDC into Gateway)
//   node scripts/testnet/buyer.mjs pay <url> [json body]     (saves the signature it sent)
//   node scripts/testnet/buyer.mjs replay <url> [json body]  (sends the saved signature again)
import { readFileSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { GatewayClient } from '@circle-fin/x402-batching/client';

const directory = join(homedir(), '.jorvel-testnet');
const savedSignature = join(directory, 'last-payment-signature');
const client = new GatewayClient({
	chain: 'arcTestnet',
	// The client's own default, rpc.testnet.arc.network, did not resolve on 2026-12-31.
	rpcUrl: 'https://rpc.testnet.arc.io',
	privateKey: readFileSync(join(directory, 'key'), 'utf8').trim(),
});

const decode = (header) =>
	header ? JSON.parse(Buffer.from(header, 'base64').toString('utf8')) : undefined;

/** Every request, with its time from sending to the whole reply. */
const sent = [];
const send = globalThis.fetch;
globalThis.fetch = async (url, options) => {
	if (!String(url).startsWith(process.argv[3] ?? '\0')) return await send(url, options);
	const started = performance.now();
	const response = await send(url, options);
	const body = await response.clone().text();
	const signature = options?.headers?.['Payment-Signature'];
	if (signature) writeFileSync(savedSignature, signature, { mode: 0o600 });
	sent.push({
		paid: signature !== undefined,
		status: response.status,
		milliseconds: Math.round(performance.now() - started),
		paymentResponse: decode(response.headers.get('PAYMENT-RESPONSE')),
		retryAfter: response.headers.get('Retry-After') ?? undefined,
		body: body.slice(0, 600),
	});
	return response;
};

const [command, target, json] = process.argv.slice(2);
const request = { method: 'POST', body: json ? JSON.parse(json) : {} };

if (command === 'balances') {
	const { wallet, gateway } = await client.getBalances(target);
	console.log('wallet', wallet.formatted, 'gateway available', gateway.formattedAvailable);
} else if (command === 'deposit') {
	const { approvalTxHash, depositTxHash } = await client.deposit(target);
	console.log('approve', approvalTxHash ?? 'not needed', 'deposit', depositTxHash);
} else if (command === 'pay') {
	try {
		const result = await client.pay(target, request);
		console.log('paid', result.formattedAmount, 'USDC');
	} catch (error) {
		console.log(error.message);
	}
	console.log(JSON.stringify(sent, null, 1));
} else if (command === 'replay') {
	await fetch(target, {
		method: 'POST',
		headers: {
			'Content-Type': 'application/json',
			'Payment-Signature': readFileSync(savedSignature, 'utf8'),
		},
		body: JSON.stringify(request.body),
	});
	console.log(JSON.stringify(sent, null, 1));
} else {
	throw new Error('Use: balances, deposit, pay or replay.');
}
