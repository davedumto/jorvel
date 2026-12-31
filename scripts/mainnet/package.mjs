// Development only: the built package's values and clients, so that the scripts here use what ships.
// Build first: npm run build
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const built = (path) => require(`../../dist/${path}.js`);

export const { NETWORKS, EVENTS } = built('src/core/network');
export const { encodeIsBlacklisted, encodeMemoCall, encodeTransfer } = built('src/core/abi');
export const { createRpcClient, readLogs, DEFAULT_CHUNK_SIZE } = built('src/core/rpc');
export const { accountFromKey } = built('src/core/signer');
export const { createGatewayClient } = built('src/gateway/gateway-client');
export const { addressToBytes32, domainSeparator } = built('src/gateway/burn-intent');
export const { prepareWithdrawal, withdraw } = built('src/gateway/withdraw');
export const { transferFilter } = built('nodes/ArcPaymentTrigger/payments');

export const sleep = (milliseconds) => new Promise((resolve) => setTimeout(resolve, milliseconds));

async function answered(url, body) {
	const response = await fetch(url, {
		...(body === undefined
			? {}
			: {
					method: 'POST',
					headers: { 'Content-Type': 'application/json' },
					body: JSON.stringify(body),
				}),
		signal: AbortSignal.timeout(20_000),
	});
	return { status: response.status, body: await response.json().catch(() => null) };
}

export const rpcFor = (network) =>
	createRpcClient({ transport: (request) => answered(network.rpcUrl, request), sleep });

export const gatewayFor = (network) =>
	createGatewayClient(network.gatewayApiUrl, ({ url, body }) => answered(url, body));

/** What Circle would charge to withdraw now. A quote only: nothing can be withdrawn with it. */
export function quoteWithdrawal(network, owner, units = 10_000n) {
	const word = addressToBytes32(owner);
	return gatewayFor(network).estimate({
		version: 1,
		sourceDomain: network.cctpDomain,
		destinationDomain: network.cctpDomain,
		sourceContract: addressToBytes32(network.gatewayWallet),
		destinationContract: addressToBytes32(network.gatewayMinter),
		sourceToken: addressToBytes32(network.usdc),
		destinationToken: addressToBytes32(network.usdc),
		sourceDepositor: word,
		destinationRecipient: word,
		sourceSigner: word,
		destinationCaller: `0x${'0'.repeat(64)}`,
		value: units,
		salt: `0x${'1'.repeat(64)}`,
		hookData: '0x',
	});
}

/** The Gateway balance of a demo wallet, and taking it out, with the package's own withdrawal. */
export function gatewayActions(network) {
	const gateway = gatewayFor(network);
	return {
		held: async (address) => (await gateway.balance(address, network.cctpDomain)).units,
		fee: async (address) => (await quoteWithdrawal(network, address)).fee.units,
		/** @param units What to withdraw, in base units. */
		withdraw: (wallet, units) =>
			withdraw(
				{
					gateway,
					client: rpcFor(network),
					account: accountFromKey(wallet.key),
					network,
					receivingAddress: wallet.account.address,
					sleep,
				},
				prepareWithdrawal({
					amount: `${units / 1_000_000n}.${String(units % 1_000_000n).padStart(6, '0')}`,
				}),
			),
	};
}
