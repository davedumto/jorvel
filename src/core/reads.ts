/** What Arc Send only reads: a wallet's balances and one transaction. Neither needs a key. */
import { encodeBalanceOf } from './abi';
import { parseAddress } from './address';
import { decodePayments, decodeTransfers } from './logs';
import type { PaymentRecord } from './logs';
import { amountFromUnits, formatAmount } from './money';
import type { Network } from './network';
import type { RpcClient } from './rpc';

export interface Balances {
	readonly address: string;
	/** Exact, with up to 18 decimals: USDC is Arc's native coin. */
	readonly usdc: string;
	readonly eurc: string;
}

export async function getBalances(
	client: RpcClient,
	network: Network,
	address: string,
): Promise<Balances> {
	const usdc = amountFromUnits(await client.getBalance(address), 18);
	const eurc = await client.call(network.eurc, encodeBalanceOf(address));
	return {
		address,
		usdc: formatAmount(usdc),
		eurc: formatAmount(amountFromUnits(BigInt(eurc), 6)),
	};
}

export interface TransactionReport {
	readonly transactionHash: string;
	readonly status: 'success' | 'reverted' | 'pending' | 'not found';
	readonly blockNumber: number | null;
	readonly from: string | null;
	/** USDC. */
	readonly fee: string | null;
	readonly explorerLink: string;
	/** The USDC and EURC the transaction moved. */
	readonly transfers: PaymentRecord[];
}

export async function getTransactionReport(
	client: RpcClient,
	network: Network,
	input: unknown,
): Promise<TransactionReport> {
	const hash = typeof input === 'string' ? input.trim().toLowerCase() : '';
	if (!/^0x[0-9a-f]{64}$/.test(hash)) {
		throw new Error(`Not a transaction hash: "${String(input)}".`);
	}
	const explorerLink = `${network.explorerUrl}/tx/${hash}`;
	const receipt = await client.getTransactionReceipt(hash);

	if (receipt === null) {
		const waiting = await client.getTransaction(hash);
		return {
			transactionHash: hash,
			status: waiting === null ? 'not found' : 'pending',
			blockNumber: null,
			from: waiting === null ? null : parseAddress(waiting.from),
			fee: null,
			explorerLink,
			transfers: [],
		};
	}

	// decodePayments reads for one recipient at a time, so ask for each one in the transaction.
	const recipients = new Set(
		decodeTransfers(receipt.logs, network).map((transfer) => transfer.recipient),
	);
	const transfers = [...recipients]
		.flatMap((watchedAddress) =>
			decodePayments(receipt.logs, { network, watchedAddress }, receipt.logs),
		)
		.sort((a, b) => a.logIndex - b.logIndex);

	return {
		transactionHash: hash,
		status: receipt.succeeded ? 'success' : 'reverted',
		blockNumber: Number(receipt.blockNumber),
		from: parseAddress(receipt.from),
		fee: formatAmount(amountFromUnits(receipt.gasUsed * receipt.gasPrice, 18)),
		explorerLink,
		transfers,
	};
}
