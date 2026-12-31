/**
 * A scripted Circle Gateway for tests. It checks signatures with viem, against the types in
 * Circle's how-to, and refuses what the testnet API was seen to refuse, in its words.
 */
import { getAddress, recoverTypedDataAddress } from 'viem';
import type { HttpRequest, HttpTransport } from '../gateway-client';

/** What happens to the next transfer request. */
export type TransferBehaviour =
	| 'accept'
	/** No answer, and not taken. */
	| 'lost'
	/** Taken, but no answer. */
	| 'accept-without-answer'
	| { readonly status: number; readonly message: string };

export const TYPES = {
	TransferSpec: [
		{ name: 'version', type: 'uint32' },
		{ name: 'sourceDomain', type: 'uint32' },
		{ name: 'destinationDomain', type: 'uint32' },
		{ name: 'sourceContract', type: 'bytes32' },
		{ name: 'destinationContract', type: 'bytes32' },
		{ name: 'sourceToken', type: 'bytes32' },
		{ name: 'destinationToken', type: 'bytes32' },
		{ name: 'sourceDepositor', type: 'bytes32' },
		{ name: 'destinationRecipient', type: 'bytes32' },
		{ name: 'sourceSigner', type: 'bytes32' },
		{ name: 'destinationCaller', type: 'bytes32' },
		{ name: 'value', type: 'uint256' },
		{ name: 'salt', type: 'bytes32' },
		{ name: 'hookData', type: 'bytes' },
	],
	BurnIntent: [
		{ name: 'maxBlockHeight', type: 'uint256' },
		{ name: 'maxFee', type: 'uint256' },
		{ name: 'spec', type: 'TransferSpec' },
	],
} as const;

type Intent = { maxBlockHeight: string; maxFee: string; spec: Record<string, string> };

const decimal = (units: bigint) => {
	const digits = units.toString().padStart(7, '0');
	return `${digits.slice(0, -6)}.${digits.slice(-6)}`;
};
const addressOf = (word: string) => getAddress(`0x${word.slice(-40)}`);

export const MINT_HASH = `0x${'ab'.repeat(32)}`;

export class FakeGateway {
	/** Balance by checksummed address, in base units. */
	readonly balances = new Map<string, bigint>();
	fee = BigInt(25_193);
	maxBlockHeight = '81537601';
	readonly requests: HttpRequest[] = [];
	readonly transfers: TransferBehaviour[] = [];
	/** Answers to the next status reads; "confirmed" once they run out. */
	readonly states: Array<Record<string, unknown> | 'lost'> = [];
	/** Intents taken, by salt. */
	readonly taken = new Map<string, Intent>();

	readonly transport: HttpTransport = async (request) => {
		this.requests.push(request);
		const { pathname, search } = new URL(request.url);
		const body = request.body as never;
		if (pathname === '/v1/balances') return this.balancesOf(body);
		if (pathname === '/v1/estimate' && search === '?enableForwarder=true')
			return this.estimate(body);
		if (pathname === '/v1/transfer' && search === '?enableForwarder=true')
			return this.transfer(body);
		if (pathname.startsWith('/v1/transfer/')) return this.state();
		return { status: 404, body: { success: false, message: 'Not found' } };
	};

	/** The bodies of the transfer requests, as sent. */
	transferBodies(): string[] {
		return this.requests
			.filter((request) => request.url.includes('/v1/transfer?'))
			.map((request) => JSON.stringify(request.body));
	}

	private balancesOf(body: {
		token: string;
		sources: Array<{ domain: number; depositor: string }>;
	}) {
		const [{ domain, depositor }] = body.sources;
		const balance = decimal(this.balances.get(getAddress(depositor)) ?? BigInt(0));
		return { status: 200, body: { token: body.token, balances: [{ domain, depositor, balance }] } };
	}

	private estimate(body: Array<{ spec: Record<string, string> }>) {
		const [{ spec }] = body;
		return {
			status: 200,
			body: {
				body: [
					{
						burnIntent: {
							maxBlockHeight: this.maxBlockHeight,
							maxFee: this.fee.toString(),
							spec,
						},
					},
				],
				fees: { token: 'USDC', total: decimal(this.fee) },
			},
		};
	}

	private async transfer(body: Array<{ burnIntent: Intent; signature: `0x${string}` }>) {
		const behaviour = this.transfers.shift() ?? 'accept';
		if (behaviour === 'lost') throw new Error('socket hang up');
		if (typeof behaviour === 'object') {
			return { status: behaviour.status, body: { success: false, message: behaviour.message } };
		}
		const refuse = (message: string) => ({ status: 400, body: { success: false, message } });
		const [{ burnIntent, signature }] = body;
		const signer = await recoverTypedDataAddress({
			domain: { name: 'GatewayWallet', version: '1' },
			types: TYPES,
			primaryType: 'BurnIntent',
			message: burnIntent as never,
			signature,
		});
		if (signer !== addressOf(burnIntent.spec.sourceSigner)) return refuse('Invalid signature');
		if (BigInt(burnIntent.maxFee) < this.fee) return refuse('Insufficient total maxFee');
		const owner = addressOf(burnIntent.spec.sourceDepositor);
		const balance = this.balances.get(owner) ?? BigInt(0);
		const cost = BigInt(burnIntent.spec.value) + this.fee;
		if (this.taken.has(burnIntent.spec.salt)) return refuse('Transfer spec already used');
		if (balance < cost) return refuse('Insufficient balance');
		this.taken.set(burnIntent.spec.salt, burnIntent);
		this.balances.set(owner, balance - cost);
		if (behaviour === 'accept-without-answer') throw new Error('socket hang up');
		return { status: 201, body: { transferId: `transfer-${this.taken.size}` } };
	}

	private state() {
		const next = this.states.shift();
		if (next === 'lost') throw new Error('socket hang up');
		return {
			status: 200,
			body: next ?? {
				status: 'confirmed',
				transactionHash: MINT_HASH,
				fees: { token: 'USDC', total: decimal(this.fee) },
			},
		};
	}
}
