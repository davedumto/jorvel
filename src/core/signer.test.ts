import { createECDH } from 'node:crypto';
import { Transaction, Wallet } from 'ethers';
import { encodeFunctionData, getAddress, parseAbi, toRlp } from 'viem';
import { privateKeyToAccount } from 'viem/accounts';
import { describe, expect, it } from 'vitest';
import { encodeBalanceOf, encodeIsBlacklisted, encodeMemoCall, encodeTransfer } from './abi';
import { AddressError, isZeroAddress, parseAddress, toChecksumAddress } from './address';
import { bytesToHex, hexToBytes, toWord, uintToBytes, utf8ToBytes } from './bytes';
import { NETWORKS } from './network';
import { secp256k1 } from './noble';
import { encodeRlp } from './rlp';
import type { RlpItem } from './rlp';
import {
	accountFromKey,
	addressFromPublicKey,
	recoverAddress,
	signTransaction,
	SignerError,
} from './signer';
import type { TransactionRequest } from './signer';
import { seededRandom } from './testing/random';

const hex = (bytes: Uint8Array) => bytesToHex(bytes) as `0x${string}`;
const KEY = `0x${'46'.repeat(32)}`;
const CHAIN_IDS = [NETWORKS.mainnet.chainId, NETWORKS.testnet.chainId];
const ORDER = BigInt('0xfffffffffffffffffffffffffffffffebaaedce6af48a03bbfd25e8cd0364141');

const request: TransactionRequest = {
	chainId: NETWORKS.testnet.chainId,
	nonce: BigInt(9),
	maxPriorityFeePerGas: BigInt(5_000_000_000),
	maxFeePerGas: BigInt(50_000_000_000),
	gas: BigInt(21000),
	to: '0x3535353535353535353535353535353535353535',
	value: BigInt('1000000000000000000'),
	data: '0x',
};

/** The same transaction in viem's and ethers' words. */
const forViem = (tx: TransactionRequest) => ({
	type: 'eip1559' as const,
	chainId: tx.chainId,
	nonce: Number(tx.nonce),
	maxPriorityFeePerGas: tx.maxPriorityFeePerGas,
	maxFeePerGas: tx.maxFeePerGas,
	gas: tx.gas,
	to: tx.to as `0x${string}`,
	value: tx.value,
	data: tx.data as `0x${string}`,
});
const forEthers = (tx: TransactionRequest) => ({
	type: 2,
	chainId: tx.chainId,
	nonce: Number(tx.nonce),
	maxPriorityFeePerGas: tx.maxPriorityFeePerGas,
	maxFeePerGas: tx.maxFeePerGas,
	gasLimit: tx.gas,
	to: tx.to,
	value: tx.value,
	data: tx.data,
});

describe('signing transactions, checked against viem and ethers', () => {
	// The bytes are compared, so a difference anywhere in RLP, hashing or signing shows.
	const VECTORS = [
		{
			tx: { ...request, chainId: 5042002 },
			raw: '0x02f877834cef520985012a05f200850ba43b7400825208943535353535353535353535353535353535353535880de0b6b3a764000080c080a0f020f9d3bff50d6a93a69bf49ae1a50d362f7cc32fdf35c8b38102e434f3c4daa04a10d82853a9855afacac5dc78956cd29609d399b27037c8171e977b8d287aea',
			hash: '0x23ab9311a5e879f02ccf14d0f01e12d2b1055acbf310a20c3cc71dd1964e9932',
		},
		{
			// An ERC-20 transfer on mainnet: nonce 0 and value 0 are written as empty strings.
			tx: {
				...request,
				chainId: 5042,
				nonce: BigInt(0),
				value: BigInt(0),
				to: '0x3600000000000000000000000000000000000000',
				gas: BigInt(65000),
				data: encodeTransfer(request.to, BigInt(1_000_000)),
			},
			raw: '0x02f8b38213b28085012a05f200850ba43b740082fde894360000000000000000000000000000000000000080b844a9059cbb000000000000000000000000353535353535353535353535353535353535353500000000000000000000000000000000000000000000000000000000000f4240c080a0056ba0d22105d36b9622b1057db87432ab554ece3790adf1d7124082d1aa7644a06c5d30138c63667288ff2d9c9c63b3fb0a08a5029c75d6325d85b84efc3c286e',
			hash: '0x5f463a831430d8348d587fe0099d91f1027b722f07dcce630742e33b115beb32',
		},
	];

	// With mainnet's values forced on testnet, the signer has no chain 5042002 to accept.
	const signable = VECTORS.filter(({ tx }) => CHAIN_IDS.includes(tx.chainId));
	it.each(signable)('matches the fixed vector for chain $tx.chainId', ({ tx, raw, hash }) => {
		expect(signTransaction(tx, accountFromKey(KEY))).toEqual({ raw, hash });
	});

	it('matches both, byte for byte, on 3,000 random transactions', async () => {
		const random = seededRandom('transactions');
		let shortNumbers = 0;
		for (let count = 0; count < 3000; count += 1) {
			const key = hex(random.bytes(32));
			const priority = random.uint(8);
			const tx: TransactionRequest = {
				chainId: CHAIN_IDS[count % 2],
				nonce: random.uint(4),
				maxPriorityFeePerGas: priority,
				maxFeePerGas: priority + random.uint(12),
				gas: random.uint(4),
				to: getAddress(hex(random.bytes(20))),
				value: random.uint(32),
				// The lengths where RLP changes how it writes a string, and ordinary ones.
				data: hex(random.bytes(random.pick([0, 1, 2, 31, 32, 33, 55, 56, 68, 255, 256, 1300]))),
			};
			const ours = signTransaction(tx, accountFromKey(key));

			const viemRaw = await privateKeyToAccount(key).signTransaction(forViem(tx));
			const ethersRaw = await new Wallet(key).signTransaction(forEthers(tx));
			expect([count, ours.raw]).toEqual([count, viemRaw]);
			expect([count, ours.raw]).toEqual([count, ethersRaw]);
			const parsed = Transaction.from(ours.raw);
			expect([count, ours.hash]).toEqual([count, parsed.hash]);
			const signature = parsed.signature;
			if (
				signature !== null &&
				(signature.r.startsWith('0x00') || signature.s.startsWith('0x00'))
			) {
				shortNumbers += 1;
			}
		}
		// An r or s with a leading zero byte must be written shorter. Some cases had one.
		expect(shortNumbers).toBeGreaterThan(0);
	}, 180_000);

	it('writes a single byte below 0x80 as itself', async () => {
		for (const data of ['0x00', '0x7f', '0x80']) {
			const tx = { ...request, data };
			const viemRaw = await privateKeyToAccount(KEY as `0x${string}`).signTransaction(forViem(tx));
			expect(signTransaction(tx, accountFromKey(KEY)).raw).toBe(viemRaw);
		}
	});

	it.each([
		['another chain', { chainId: 1 }, 'not an Arc network'],
		['no recipient', { to: '' }, 'no recipient'],
		[
			'a priority fee above the maximum',
			{ maxPriorityFeePerGas: BigInt(10) ** BigInt(20) },
			'priority fee',
		],
		['a negative value', { value: BigInt(-1) }, 'negative'],
		['data that is not hex', { data: 'hello' }, 'hex'],
	])('refuses %s', (_name, change, message) => {
		expect(() => signTransaction({ ...request, ...change }, accountFromKey(KEY))).toThrow(message);
	});
});

describe('the key and its address', () => {
	it('derives the address as viem, ethers and OpenSSL do', () => {
		const random = seededRandom('keys');
		for (let count = 0; count < 200; count += 1) {
			const bytes = random.bytes(32);
			const address = accountFromKey(hex(bytes)).address;
			expect(address).toBe(privateKeyToAccount(hex(bytes)).address);
			expect(address).toBe(new Wallet(hex(bytes)).address);
			const openssl = createECDH('secp256k1');
			openssl.setPrivateKey(bytes);
			expect(address).toBe(addressFromPublicKey(new Uint8Array(openssl.getPublicKey())));
		}
	});

	it('gives the known address of the key 1', () => {
		expect(accountFromKey(`0x${'0'.repeat(63)}1`).address).toBe(
			'0x7E5F4552091A69125d5DfCb7b8C2659029395Bdf',
		);
	});

	it('takes the key with or without 0x, and with spaces around it', () => {
		const plain = accountFromKey('46'.repeat(32)).address;
		expect(accountFromKey(`  ${KEY}\n`).address).toBe(plain);
	});

	it.each([
		['nothing', undefined, 'no private key'],
		['an empty string', '  ', 'no private key'],
		['63 characters', 'a'.repeat(63), '64 hex characters'],
		['65 characters', 'a'.repeat(65), '64 hex characters'],
		['a letter that is not hex', `${'a'.repeat(63)}g`, '64 hex characters'],
		['two keys', `${KEY} ${KEY}`, '64 hex characters'],
		['zero', '0'.repeat(64), 'not a usable'],
		['the curve order', ORDER.toString(16), 'not a usable'],
		['the largest number', 'f'.repeat(64), 'not a usable'],
	])('refuses %s, without repeating it', (_name, key, message) => {
		expect(() => accountFromKey(key)).toThrow(SignerError);
		expect(() => accountFromKey(key)).toThrow(message);
		const text = String(key).trim();
		if (text.length > 20) {
			expect(() => accountFromKey(key)).not.toThrow(text.slice(0, 16));
		}
	});

	it('keeps the key out of the account it returns', () => {
		const account = accountFromKey(KEY);
		expect(Object.keys(account)).toEqual(['address', 'signDigest']);
		expect(JSON.stringify(account)).not.toContain('4646');
	});

	it('signs a 32-byte digest only', () => {
		expect(() => accountFromKey(KEY).signDigest(new Uint8Array(31))).toThrow('32-byte');
	});

	it('refuses a signature that a transaction cannot carry', () => {
		const account = accountFromKey(KEY);
		const sign = secp256k1.sign;
		// About one signature in 2^127 has a recovery bit of 2 or 3, so it has to be staged.
		(secp256k1 as { sign: unknown }).sign = () => ({ r: BigInt(1), s: BigInt(1), recovery: 2 });
		try {
			expect(() => account.signDigest(new Uint8Array(32))).toThrow('Try again');
		} finally {
			(secp256k1 as { sign: unknown }).sign = sign;
		}
	});
});

describe('recovering the signer of a digest', () => {
	const account = privateKeyToAccount(hex(hexToBytes(KEY)));

	it('finds the address viem signed with, for either way of writing the last byte', async () => {
		const random = seededRandom('recovery');
		for (let count = 0; count < 50; count += 1) {
			const digest = random.bytes(32);
			const signature = await account.sign({ hash: hex(digest) });
			expect(recoverAddress(digest, signature)).toBe(account.address);

			const v = parseInt(signature.slice(-2), 16);
			const short = `${signature.slice(0, -2)}0${v - 27}`;
			expect(recoverAddress(digest, short)).toBe(account.address);
		}
	});

	it('finds another address for another digest', async () => {
		const signature = await account.sign({ hash: `0x${'11'.repeat(32)}` });
		const other = recoverAddress(hexToBytes(`0x${'22'.repeat(32)}`), signature);
		expect(other).not.toBe(account.address);
	});

	it.each([
		['nothing', '0x'],
		['64 bytes', `0x${'11'.repeat(64)}`],
		['66 bytes', `0x${'11'.repeat(66)}`],
		['zeros', `0x${'00'.repeat(65)}`],
		['numbers past the curve order', `0x${'ff'.repeat(64)}1b`],
		['a last byte that is no parity', `0x${'11'.repeat(64)}05`],
		['text that is not hex', `0x${'zz'.repeat(65)}`],
	])('says that %s is no signature', (_name, signature) => {
		expect(recoverAddress(new Uint8Array(32).fill(7), signature)).toBeUndefined();
	});
});

describe('addresses', () => {
	// The examples in EIP-55.
	const CHECKSUMMED = [
		'0x52908400098527886E0F7030069857D2E4169EE7',
		'0xde709f2102306220921060314715629080e2fb77',
		'0x5aAeb6053F3E94C9b9A09f33669435E7Ef1BeAed',
		'0xfB6916095ca1df60bB79Ce92cE3Ea74c37c5d359',
		'0xdbF03B407c01E7cD3CBea99509d93f8DDDC8C6FB',
	];

	it.each(CHECKSUMMED)('writes %s with its checksum', (address) => {
		expect(toChecksumAddress(address.toLowerCase())).toBe(address);
		expect(parseAddress(address)).toBe(address);
		expect(parseAddress(address.toLowerCase())).toBe(address);
		expect(parseAddress(` 0x${address.slice(2).toUpperCase()} `)).toBe(address);
	});

	it('agrees with viem on random addresses', () => {
		const random = seededRandom('addresses');
		for (let count = 0; count < 500; count += 1) {
			const address = hex(random.bytes(20));
			expect(toChecksumAddress(address)).toBe(getAddress(address));
		}
	});

	it('refuses a wrong checksum', () => {
		const mistyped = '0x5aAeb6053F3E94C9b9A09f33669435E7Ef1BeAeD';
		expect(() => parseAddress(mistyped, 'recipient')).toThrow('likely mistyped');
		expect(() => parseAddress(mistyped, 'recipient')).toThrow(AddressError);
	});

	it.each([
		['nothing', undefined, 'is empty'],
		['spaces', '   ', 'is empty'],
		['a short address', '0x1234', 'is not an Arc address'],
		['no 0x', 'a'.repeat(40), 'is not an Arc address'],
		['a name', 'alice.eth', 'is not an Arc address'],
		['a number', 12, 'is empty'],
	])('refuses %s', (_name, value, message) => {
		expect(() => parseAddress(value, 'recipient')).toThrow(`The recipient ${message}`);
	});

	it('refuses to checksum something that is not an address', () => {
		expect(() => toChecksumAddress('0x12')).toThrow('Not an address');
	});

	it('knows the zero address', () => {
		expect(isZeroAddress(`0x${'0'.repeat(40)}`)).toBe(true);
		expect(isZeroAddress(`0x${'0'.repeat(39)}1`)).toBe(false);
	});
});

describe('RLP, checked against viem', () => {
	it('matches on random nested lists', () => {
		const random = seededRandom('rlp');
		const item = (depth: number): RlpItem =>
			depth < 3 && random.below(3) === 0
				? Array.from({ length: random.below(6) }, () => item(depth + 1))
				: random.bytes(random.pick([0, 1, 1, 2, 54, 55, 56, 57, 256, 300]));
		const asViem = (value: RlpItem): unknown =>
			value instanceof Uint8Array ? hex(value) : value.map(asViem);
		for (let count = 0; count < 1000; count += 1) {
			const value = item(0);
			expect(bytesToHex(encodeRlp(value))).toBe(toRlp(asViem(value) as `0x${string}`));
		}
	});
});

describe('contract calls, checked against viem', () => {
	const abi = parseAbi([
		'function transfer(address,uint256)',
		'function balanceOf(address)',
		'function isBlacklisted(address)',
		'function memo(address,bytes,bytes32,bytes)',
	]);
	const who = getAddress(`0x${'ab'.repeat(20)}`);

	it('encodes the token calls', () => {
		expect(encodeTransfer(who, BigInt(5_004_217))).toBe(
			encodeFunctionData({ abi, functionName: 'transfer', args: [who, BigInt(5_004_217)] }),
		);
		expect(encodeBalanceOf(who)).toBe(
			encodeFunctionData({ abi, functionName: 'balanceOf', args: [who] }),
		);
		expect(encodeIsBlacklisted(who)).toBe(
			encodeFunctionData({ abi, functionName: 'isBlacklisted', args: [who] }),
		);
	});

	it('encodes a memo call with a memo of any length', () => {
		const random = seededRandom('memo');
		for (const length of [0, 1, 31, 32, 33, 64, 500, 1024]) {
			const memo = random.bytes(length);
			const data = encodeTransfer(who, random.uint(8));
			const memoId = hex(random.bytes(32));
			expect(encodeMemoCall({ target: who, data, memoId, memo })).toBe(
				encodeFunctionData({
					abi,
					functionName: 'memo',
					args: [who, data as `0x${string}`, memoId, hex(memo)],
				}),
			);
		}
	});

	it('refuses values of the wrong size', () => {
		expect(() => encodeBalanceOf('0x1234')).toThrow('Not an address');
		expect(() =>
			encodeMemoCall({ target: who, data: '0x', memoId: '0x12', memo: new Uint8Array() }),
		).toThrow('32 bytes');
	});
});

describe('bytes', () => {
	it('writes text as UTF-8', () => {
		for (const text of ['', 'order 7', 'é€😀', 'a%b']) {
			expect(utf8ToBytes(text)).toEqual(new TextEncoder().encode(text));
		}
	});

	it('refuses what cannot be encoded', () => {
		expect(() => hexToBytes('0x1')).toThrow('whole bytes');
		expect(() => hexToBytes('12')).toThrow('whole bytes');
		expect(() => uintToBytes(BigInt(-1))).toThrow('negative');
		expect(() => toWord(new Uint8Array(33))).toThrow('32 bytes');
	});
});
