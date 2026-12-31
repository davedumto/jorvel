// Development only: read-only checks of what the package assumes about Arc MAINNET. It has no key,
// signs nothing and sends no transaction. It checks the built package's own values and code, so
// build first:
//
//   npm run build && node scripts/mainnet/check.mjs
import { createRequire } from 'node:module';
import { createPublicClient, defineChain, formatUnits, http, parseAbi, size } from 'viem';

const require = createRequire(import.meta.url);
const built = (path) => require(`../../dist/${path}.js`);
const { NETWORKS, EVENTS } = built('src/core/network');
const { encodeIsBlacklisted } = built('src/core/abi');
const { createRpcClient, readLogs, DEFAULT_CHUNK_SIZE } = built('src/core/rpc');
const { createGatewayClient } = built('src/gateway/gateway-client');
const { addressToBytes32, domainSeparator } = built('src/gateway/burn-intent');
const { transferFilter } = built('nodes/ArcPaymentTrigger/payments');

const mainnet = NETWORKS.mainnet;
/** Nobody's key: what is asked about it must be empty. */
const NOBODY = '0x000000000000000000000000000000000000dEaD';

const chain = defineChain({
	id: mainnet.chainId,
	name: 'Arc',
	nativeCurrency: { name: 'USDC', symbol: 'USDC', decimals: 18 },
	rpcUrls: { default: { http: [mainnet.rpcUrl] } },
});
const viem = createPublicClient({ chain, transport: http() });

const answered = async (response) => ({
	status: response.status,
	body: await response.json().catch(() => null),
});
const post = (url, body) =>
	fetch(url, {
		method: 'POST',
		headers: { 'Content-Type': 'application/json' },
		body: JSON.stringify(body),
		signal: AbortSignal.timeout(20_000),
	});
const sleep = (milliseconds) => new Promise((resolve) => setTimeout(resolve, milliseconds));
const rpc = createRpcClient({
	transport: async (request) => answered(await post(mainnet.rpcUrl, request)),
	sleep,
});
const gateway = createGatewayClient(mainnet.gatewayApiUrl, async ({ method, url, body }) =>
	answered(
		method === 'POST'
			? await post(url, body)
			: await fetch(url, { signal: AbortSignal.timeout(20_000) }),
	),
);

let failures = 0;
async function check(name, run) {
	try {
		console.log(`ok    ${name}: ${await run()}`);
	} catch (error) {
		failures += 1;
		console.log(`FAIL  ${name}: ${error.shortMessage ?? error.message}`);
	}
}
function expect(condition, message) {
	if (!condition) throw new Error(message);
}

await check('chain ID', async () => {
	const id = await rpc.chainId();
	expect(id === BigInt(mainnet.chainId), `the endpoint is on chain ${id}`);
	return String(id);
});

await check('latest block and gas price', async () => {
	const block = await rpc.getBlock();
	const age = Math.round(Date.now() / 1000 - Number(block.timestamp));
	expect(age < 60, `the latest block is ${age} s old`);
	return `block ${block.number}, ${age} s old, ${formatUnits(await rpc.gasPrice(), 9)} Gwei`;
});

async function hasCode(address) {
	const code = await viem.getCode({ address });
	expect(code !== undefined && size(code) > 0, `no code at ${address}`);
	return `${size(code)} bytes at ${address}`;
}

const token = parseAbi([
	'function symbol() view returns (string)',
	'function decimals() view returns (uint8)',
]);
for (const [symbol, address] of [
	['USDC', mainnet.usdc],
	['EURC', mainnet.eurc],
]) {
	await check(`${symbol} token`, async () => {
		const read = (functionName) => viem.readContract({ address, abi: token, functionName });
		const found = await read('symbol');
		const decimals = await read('decimals');
		expect(found === symbol && decimals === 6, `it is ${found} with ${decimals} decimals`);
		return `${await hasCode(address)}, ${found}, ${decimals} decimals`;
	});
	await check(`${symbol} isBlacklisted`, async () => {
		const answer = await rpc.call(address, encodeIsBlacklisted(NOBODY));
		expect(BigInt(answer) === 0n, `answered ${answer}`);
		return 'readable, false for the dead address';
	});
}

await check('Memo contract', () => hasCode(mainnet.memo));

const gatewayAbi = parseAbi([
	'function domain() view returns (uint32)',
	'function domainSeparator() view returns (bytes32)',
	'function isTokenSupported(address token) view returns (bool)',
	'function paused() view returns (bool)',
]);
await check('Gateway Wallet contract', async () => {
	const read = (functionName, args) =>
		viem.readContract({ address: mainnet.gatewayWallet, abi: gatewayAbi, functionName, args });
	const code = await hasCode(mainnet.gatewayWallet);
	const domain = await read('domain');
	expect(domain === mainnet.cctpDomain, `its domain is ${domain}`);
	expect(await read('isTokenSupported', [mainnet.usdc]), 'it does not take USDC');
	expect(!(await read('paused')), 'it is paused');
	const separator = `0x${Buffer.from(domainSeparator()).toString('hex')}`;
	const onChain = await read('domainSeparator');
	expect(onChain === separator, `its domain separator is ${onChain}, the package's ${separator}`);
	return `${code}, domain ${domain}, takes USDC, not paused, the package's EIP-712 domain`;
});
await check('Gateway Minter contract', () => hasCode(mainnet.gatewayMinter));

await check('Gateway API: its contracts', async () => {
	const info = await answered(await fetch(`${mainnet.gatewayApiUrl}/v1/info`));
	const arc = info.body?.domains?.find((entry) => entry.domain === mainnet.cctpDomain);
	expect(arc !== undefined, `domain ${mainnet.cctpDomain} is not listed (HTTP ${info.status})`);
	const same = (a, b) => String(a).toLowerCase() === b.toLowerCase();
	expect(same(arc.walletContract?.address, mainnet.gatewayWallet), 'another Gateway Wallet');
	expect(same(arc.minterContract?.address, mainnet.gatewayMinter), 'another Gateway Minter');
	return `${arc.chain} ${arc.network}, the same Wallet and Minter`;
});

await check('Gateway API: Nanopayments on Arc', async () => {
	const supported = await answered(await fetch(`${mainnet.gatewayApiUrl}/v1/x402/supported`));
	const kind = supported.body?.kinds?.find((entry) => entry.network === mainnet.networkId);
	expect(kind !== undefined, `${mainnet.networkId} is not listed (HTTP ${supported.status})`);
	const { extra } = kind;
	expect(
		extra.verifyingContract.toLowerCase() === mainnet.gatewayWallet.toLowerCase(),
		`another verifying contract: ${extra.verifyingContract}`,
	);
	expect(
		extra.assets.some((asset) => asset.address.toLowerCase() === mainnet.usdc.toLowerCase()),
		'USDC is not listed',
	);
	return `${kind.scheme}, x402 version ${kind.x402Version}, ${extra.name} ${extra.version}, minimum validity ${extra.minValiditySeconds} s`;
});

await check('Gateway API: balance', async () => {
	const { units } = await gateway.balance(NOBODY, mainnet.cctpDomain);
	return `read, ${formatUnits(units, 6)} USDC for the dead address`;
});

await check('Gateway API: payment lookup', async () => {
	const found = await gateway.findPayments(NOBODY, `0x${'0'.repeat(64)}`);
	expect(found.length === 0, `${found.length} transfers for a nonce nobody used`);
	return 'answers, nothing for a nonce nobody used';
});

// A quote only: it takes no signature, and nothing can be withdrawn with it.
await check('Gateway API: withdrawal fee quote for 0.01 USDC', async () => {
	const owner = addressToBytes32(NOBODY);
	const estimate = await gateway.estimate({
		version: 1,
		sourceDomain: mainnet.cctpDomain,
		destinationDomain: mainnet.cctpDomain,
		sourceContract: addressToBytes32(mainnet.gatewayWallet),
		destinationContract: addressToBytes32(mainnet.gatewayMinter),
		sourceToken: addressToBytes32(mainnet.usdc),
		destinationToken: addressToBytes32(mainnet.usdc),
		sourceDepositor: owner,
		destinationRecipient: owner,
		sourceSigner: owner,
		destinationCaller: `0x${'0'.repeat(64)}`,
		value: 10_000n,
		salt: `0x${'1'.repeat(64)}`,
		hookData: '0x',
	});
	return `fee ${formatUnits(estimate.fee.units, 6)} USDC, at most ${formatUnits(estimate.maxFee, 6)} USDC`;
});

await check(`eth_getLogs over ${DEFAULT_CHUNK_SIZE} blocks`, async () => {
	const head = await rpc.blockNumber();
	const logs = await readLogs(
		rpc,
		{
			fromBlock: head - BigInt(DEFAULT_CHUNK_SIZE) + 1n,
			toBlock: head,
			address: mainnet.eurc,
			topics: [EVENTS.transfer.topic],
		},
		{ sleep },
	);
	return `${logs.length} EURC transfers`;
});

await check('WebSocket: chain ID and the trigger’s subscriptions', async () => {
	const filter = transferFilter({
		tokens: ['USDC', 'EURC'],
		network: mainnet,
		watchedAddress: NOBODY.toLowerCase(),
	});
	const requests = [
		['eth_chainId', []],
		['eth_subscribe', ['logs', filter]],
		['eth_subscribe', ['newHeads']],
	];
	const socket = new WebSocket(mainnet.wsUrl);
	try {
		return await new Promise((resolve, reject) => {
			const results = [];
			let heads = 0;
			const timer = setTimeout(() => reject(new Error('no new block in 20 s')), 20_000);
			socket.onerror = () => reject(new Error('the connection failed'));
			socket.onopen = () =>
				requests.forEach(([method, params], id) =>
					socket.send(JSON.stringify({ jsonrpc: '2.0', id, method, params })),
				);
			socket.onmessage = ({ data }) => {
				const message = JSON.parse(data);
				if (message.error) reject(new Error(message.error.message));
				else if (message.method === 'eth_subscription') heads += 1;
				else results[message.id] = message.result;
				if (heads === 0 || Object.keys(results).length < requests.length) return;
				clearTimeout(timer);
				if (BigInt(results[0]) !== BigInt(mainnet.chainId)) {
					reject(new Error(`it is on chain ${BigInt(results[0])}`));
				} else resolve(`chain ${BigInt(results[0])}, both subscribed, a new block arrived`);
			};
		});
	} finally {
		socket.close();
	}
});

console.log(failures === 0 ? '\nAll checks passed.' : `\n${failures} checks failed.`);
process.exitCode = failures === 0 ? 0 : 1;
