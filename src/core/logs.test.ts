import { decodeEventLog, hexToString, parseAbi } from 'viem';
import { describe, expect, it } from 'vitest';
import { decodePayments, filterByMinimum, ignoreMintedUsdc } from './logs';
import { parseAmount } from './money';
import { NETWORKS, SYSTEM_EMITTER, ZERO_ADDRESS } from './network';
import { createRpcClient, readLogs } from './rpc';
import type { RawLog } from './rpc';
import { beforeMemoLog, memoLog, transferLog, txHash } from './testing/fabricate';
import { FakeChain } from './testing/fake-chain';
import eurcTransfer from './testing/fixtures/eurc-transfer.json';
import memoTransfer from './testing/fixtures/memo-transfer.json';
import nativeSend from './testing/fixtures/native-usdc-send.json';
import erc20Transfer from './testing/fixtures/usdc-erc20-transfer.json';

const network = NETWORKS.testnet;
/** What the fixtures were recorded on. They name testnet's own contract, whatever is being tested. */
const recordedOn = {
	...network,
	eurc: '0x89B50855Aa3bE2F677cD6303Cec089B5F319D72a',
	explorerUrl: 'https://explorer.testnet.arc.io',
};
const SENDER = '0x1111111111111111111111111111111111111111';
const WATCHED = '0x2222222222222222222222222222222222222222';
const OTHER = '0x3333333333333333333333333333333333333333';
const context = { network, watchedAddress: WATCHED };
const ONE = BigInt('1000000000000000000');

const usdc = (options: Partial<Parameters<typeof transferLog>[0]> = {}) =>
	transferLog({ emitter: SYSTEM_EMITTER, from: SENDER, to: WATCHED, units: ONE, ...options });

const addressOf = (topic: string) => `0x${topic.slice(-40)}`;

/** Decodes a recorded transaction for the recipient of its first Transfer. */
function decodeFixture(fixture: { logs: RawLog[] }) {
	const transfer = fixture.logs.find((log) => log.topics.length === 3) as RawLog;
	return decodePayments(
		fixture.logs,
		{ network: recordedOn, watchedAddress: addressOf(transfer.topics[2]) },
		fixture.logs,
	);
}

describe('recorded testnet transactions', () => {
	it('reads a native USDC send', () => {
		const [payment, ...rest] = decodeFixture(nativeSend);
		expect(rest).toEqual([]);
		expect(payment).toEqual({
			paymentKey: `${nativeSend.transactionHash}:15`,
			kind: 'transfer',
			token: 'USDC',
			amount: '0.1156709954',
			rawAmount: BigInt(nativeSend.transaction.value).toString(),
			decimals: 18,
			amount6: '0.11567',
			sender: nativeSend.transaction.from,
			recipient: nativeSend.transaction.to,
			blockNumber: Number(nativeSend.blockNumber),
			logIndex: 15,
			transactionHash: nativeSend.transactionHash,
			explorerLink: `https://explorer.testnet.arc.io/tx/${nativeSend.transactionHash}`,
		});
	});

	it('counts an ERC-20 USDC transfer once, from the system emitter', () => {
		expect(erc20Transfer.logs).toHaveLength(2);
		const payments = decodeFixture(erc20Transfer);
		expect(payments).toHaveLength(1);
		expect(payments[0]).toMatchObject({
			token: 'USDC',
			decimals: 18,
			amount: '20',
			rawAmount: '20000000000000000000',
			logIndex: 4,
		});
	});

	it('reads a EURC transfer at 6 decimals', () => {
		expect(decodeFixture(eurcTransfer)).toMatchObject([
			{ token: 'EURC', decimals: 6, amount: '20', amount6: '20', rawAmount: '20000000' },
		]);
	});

	it('ignores testnet EURC on mainnet', () => {
		const to = addressOf(eurcTransfer.logs[0].topics[2]);
		expect(
			decodePayments(eurcTransfer.logs, { network: NETWORKS.mainnet, watchedAddress: to }),
		).toEqual([]);
	});

	it('attaches the memo to a transfer sent through the Memo contract', () => {
		const payments = decodeFixture(memoTransfer);
		expect(payments).toHaveLength(1);

		// viem decodes the same event independently.
		const event = memoTransfer.logs[memoTransfer.logs.length - 1];
		const { args } = decodeEventLog({
			abi: parseAbi([
				'event Memo(address indexed sender, address indexed target, bytes32 callDataHash, bytes32 indexed memoId, bytes memo, uint256 memoIndex)',
			]),
			topics: event.topics as [`0x${string}`, ...Array<`0x${string}`>],
			data: event.data as `0x${string}`,
		});
		expect(payments[0]).toMatchObject({ memoId: args.memoId, memo: args.memo, amount: '0.05' });
		expect(hexToString(payments[0].memo as `0x${string}`)).toBe('order=inv-2026-12-30-8102');
	});

	it('gives the same records through the RPC client and range reader', async () => {
		const chain = new FakeChain({
			head: BigInt(memoTransfer.blockNumber),
			logs: memoTransfer.logs,
		});
		const client = createRpcClient({ transport: chain.transport, sleep: chain.sleep });
		const block = BigInt(memoTransfer.blockNumber);
		const range = { fromBlock: block, toBlock: block };
		const transfers = await readLogs(
			client,
			{ ...range, address: [SYSTEM_EMITTER, recordedOn.eurc] },
			{ sleep: chain.sleep },
		);
		const memos = await readLogs(
			client,
			{ ...range, address: network.memo },
			{ sleep: chain.sleep },
		);
		const watchedAddress = addressOf(transfers[0].topics[2]);
		expect(decodePayments(transfers, { network: recordedOn, watchedAddress }, memos)).toEqual(
			decodeFixture(memoTransfer),
		);
	});
});

describe('what counts as a payment', () => {
	it('matches the watched address whatever its case', () => {
		const watched = '0xAbCdEf0000000000000000000000000000000001';
		const payments = decodePayments([usdc({ to: watched })], {
			network,
			watchedAddress: watched,
		});
		expect(payments[0].recipient).toBe(watched.toLowerCase());
	});

	it.each([
		['the USDC token contract', usdc({ emitter: network.usdc, units: BigInt(1_000_000) })],
		['a look-alike token', usdc({ emitter: OTHER })],
		['a payment to someone else', usdc({ to: OTHER })],
		['a payment from the watched address', usdc({ from: WATCHED, to: OTHER })],
		['a removed log', { ...usdc(), removed: true }],
		['another event', { ...usdc(), topics: ['0x00', ...usdc().topics.slice(1)] }],
		['a log with no topics', { ...usdc(), topics: [] }],
		['an NFT-style Transfer', { ...usdc(), topics: [...usdc().topics, txHash(1)] }],
		['a short data field', { ...usdc(), data: '0x01' }],
	])('ignores %s', (_, log) => {
		expect(decodePayments([log], context)).toEqual([]);
	});

	it('marks a transfer from the zero address as a mint', () => {
		expect(decodePayments([usdc({ from: ZERO_ADDRESS })], context)[0].kind).toBe('mint');
	});

	it('orders by block and log index and lists a repeated log once', () => {
		const first = usdc({ block: 2, logIndex: 3 });
		const second = usdc({ block: 2, logIndex: 11, tx: txHash(2) });
		const third = usdc({ block: 3, logIndex: 0, tx: txHash(3) });
		const payments = decodePayments([third, second, first, second], context);
		expect(payments.map((p) => [p.blockNumber, p.logIndex])).toEqual([
			[2, 3],
			[2, 11],
			[3, 0],
		]);
	});

	it('keeps the exact value of dust', () => {
		expect(decodePayments([usdc({ units: BigInt(1) })], context)[0]).toMatchObject({
			amount: '0.000000000000000001',
			amount6: '0',
		});
	});

	it('refuses a watched address that is not one', () => {
		expect(() => decodePayments([], { network, watchedAddress: '0x12' })).toThrow(/Not an address/);
	});
});

describe('memos', () => {
	const memo = network.memo;
	const idA = txHash(0xa);
	const idB = txHash(0xb);
	const open = (logIndex: number, index: number, emitter = memo) =>
		beforeMemoLog({ emitter, index, logIndex });
	const close = (logIndex: number, index: number, memoId: string, text: string, emitter = memo) =>
		memoLog({ emitter, index, memoId, memo: text, logIndex });
	const memosOf = (transfers: RawLog[], memoLogs: RawLog[]) =>
		decodePayments(transfers, context, memoLogs).map((p) =>
			p.memo === undefined ? undefined : hexToString(p.memo as `0x${string}`),
		);

	it('keeps two memos in one transaction with their own transfers', () => {
		const payments = decodePayments([usdc({ logIndex: 1 }), usdc({ logIndex: 4 })], context, [
			open(0, 7),
			close(2, 7, idA, 'first'),
			open(3, 8),
			close(5, 8, idB, 'second'),
		]);
		expect(payments.map((p) => [p.memoId, hexToString(p.memo as `0x${string}`)])).toEqual([
			[idA, 'first'],
			[idB, 'second'],
		]);
	});

	it('gives a transfer the innermost of nested memos', () => {
		const transfers = [usdc({ logIndex: 1 }), usdc({ logIndex: 3 }), usdc({ logIndex: 5 })];
		const logs = [open(0, 1), open(2, 2), close(4, 2, idB, 'inner'), close(6, 1, idA, 'outer')];
		expect(memosOf(transfers, logs)).toEqual(['outer', 'inner', 'outer']);
	});

	it('leaves a transfer outside any memo without one', () => {
		const transfers = [usdc({ logIndex: 0 }), usdc({ logIndex: 2 }), usdc({ logIndex: 4 })];
		const logs = [open(1, 1), close(3, 1, idA, 'x')];
		expect(memosOf(transfers, logs)).toEqual([undefined, 'x', undefined]);
	});

	it('does not carry a memo into another transaction', () => {
		const other = usdc({ logIndex: 1, tx: txHash(2) });
		expect(memosOf([other], [open(0, 1), close(2, 1, idA, 'x')])).toEqual([undefined]);
	});

	it('ignores look-alike Memo events from another address', () => {
		const transfer = [usdc({ logIndex: 1 })];
		expect(memosOf(transfer, [open(0, 1, OTHER), close(2, 1, idA, 'fake', OTHER)])).toEqual([
			undefined,
		]);
		expect(
			memosOf(transfer, [open(0, 1), close(2, 1, idA, 'real'), close(3, 1, idB, 'fake', OTHER)]),
		).toEqual(['real']);
	});

	it.each([
		['no BeforeMemo', [close(2, 1, idA, 'x')]],
		['no Memo', [open(0, 1)]],
		['a different index', [open(0, 1), close(2, 9, idA, 'x')]],
		['a removed event', [open(0, 1), { ...close(2, 1, idA, 'x'), removed: true }]],
		['short data', [open(0, 1), { ...close(2, 1, idA, 'x'), data: '0x00' }]],
		['an unrelated event', [open(0, 1), { ...close(2, 1, idA, 'x'), topics: [idA] }]],
		[
			'a BeforeMemo without its index',
			[{ ...open(0, 1), topics: [open(0, 1).topics[0]] }, close(2, 1, idA, 'x')],
		],
		[
			'a Memo without its memoId',
			[open(0, 1), { ...close(2, 1, idA, 'x'), topics: close(2, 1, idA, 'x').topics.slice(0, 3) }],
		],
	])('attaches nothing with %s', (_, logs) => {
		expect(memosOf([usdc({ logIndex: 1 })], logs)).toEqual([undefined]);
	});

	it.each([
		['an offset past the end', 1, 'f'.repeat(8)],
		['an offset off a word boundary', 1, '61'],
		['an enormous offset', 1, 'f'.repeat(64)],
		['a length past the end', 3, 'f'.repeat(8)],
		['an enormous length', 3, 'f'.repeat(64)],
	])('ignores a Memo with %s', (_, wordIndex, bad) => {
		const good = close(2, 1, idA, 'x');
		const at = 2 + wordIndex * 64;
		const data = good.data.slice(0, at) + bad.padStart(64, '0') + good.data.slice(at + 64);
		expect(memosOf([usdc({ logIndex: 1 })], [open(0, 1), { ...good, data }])).toEqual([undefined]);
	});

	it('reads an empty memo', () => {
		const [payment] = decodePayments([usdc({ logIndex: 1 })], context, [
			open(0, 1),
			close(2, 1, idA, ''),
		]);
		expect(payment).toMatchObject({ memoId: idA, memo: '0x' });
	});
});

describe('filters', () => {
	const payments = decodePayments(
		[
			usdc({ logIndex: 0, units: ONE - BigInt(1) }),
			usdc({ logIndex: 1, units: ONE }),
			usdc({ logIndex: 2, units: ONE, from: ZERO_ADDRESS }),
			transferLog({
				emitter: network.eurc,
				from: ZERO_ADDRESS,
				to: WATCHED,
				units: BigInt(2_000_000),
				logIndex: 3,
			}),
		],
		context,
	);
	const indexes = (list: typeof payments) => list.map((p) => p.logIndex);

	it('keeps payments at or over the minimum, on the exact amount', () => {
		expect(indexes(filterByMinimum(payments, parseAmount('1', 6)))).toEqual([1, 2, 3]);
		expect(indexes(filterByMinimum(payments, parseAmount('1.5', 6)))).toEqual([3]);
		expect(indexes(filterByMinimum(payments, parseAmount('0', 6)))).toEqual([0, 1, 2, 3]);
	});

	it('drops minted USDC only', () => {
		expect(indexes(ignoreMintedUsdc(payments))).toEqual([0, 1, 3]);
	});
});
