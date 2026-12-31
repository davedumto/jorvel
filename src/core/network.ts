/**
 * Arc network values, from https://docs.arc.io/arc/references/connect-to-arc and contract-addresses,
 * and the addresses and log topics the trigger reads.
 */
export type NetworkName = 'mainnet' | 'testnet';

export interface Network {
	readonly chainId: number;
	/** CAIP-2 identifier used in payment requests. */
	readonly networkId: string;
	readonly rpcUrl: string;
	readonly wsUrl: string;
	readonly explorerUrl: string;
	/** USDC ERC-20 interface, 6 decimals. */
	readonly usdc: string;
	/** EURC, 6 decimals. */
	readonly eurc: string;
	readonly memo: string;
	readonly gatewayWallet: string;
	/** https://developers.circle.com/gateway/references/contract-addresses */
	readonly gatewayMinter: string;
	readonly gatewayApiUrl: string;
	readonly cctpDomain: number;
}

export const NETWORKS: Readonly<Record<NetworkName, Network>> = {
	mainnet: {
		chainId: 5042,
		networkId: 'eip155:5042',
		rpcUrl: 'https://rpc.mainnet.arc.io',
		wsUrl: 'wss://rpc.mainnet.arc.io',
		explorerUrl: 'https://explorer.arc.io',
		usdc: '0x3600000000000000000000000000000000000000',
		eurc: '0xbEf5f6d51CB62b58e6A8f77868681825C6fe21c1',
		memo: '0x5294E9927c3306DcBaDb03fe70b92e01cCede505',
		gatewayWallet: '0x77777777Dcc4d5A8B6E418Fd04D8997ef11000eE',
		gatewayMinter: '0x2222222d7164433c4C09B0b0D809a9b52C04C205',
		gatewayApiUrl: 'https://gateway-api.circle.com',
		cctpDomain: 26,
	},
	testnet: {
		chainId: 5042002,
		networkId: 'eip155:5042002',
		rpcUrl: 'https://rpc.testnet.arc.io',
		wsUrl: 'wss://rpc.testnet.arc.io',
		explorerUrl: 'https://explorer.testnet.arc.io',
		usdc: '0x3600000000000000000000000000000000000000',
		eurc: '0x89B50855Aa3bE2F677cD6303Cec089B5F319D72a',
		memo: '0x5294E9927c3306DcBaDb03fe70b92e01cCede505',
		gatewayWallet: '0x0077777d7EBA4688BDeF3E311b846F25870A19B9',
		gatewayMinter: '0x0022222ABE238Cc2C7Bb1f21003F0a260052475B',
		gatewayApiUrl: 'https://gateway-api-testnet.circle.com',
		cctpDomain: 26,
	},
};

/**
 * Logs every USDC movement, native or ERC-20, with 18-decimal values.
 * https://docs.arc.io/arc/references/usdc-system-events
 */
export const SYSTEM_EMITTER = '0xffffFFFfFFffffffffffffffFfFFFfffFFFfFFfE';

export const ZERO_ADDRESS = '0x0000000000000000000000000000000000000000';

/**
 * Event signatures and their keccak-256 topics. A test recomputes every topic.
 * The Memo and BeforeMemo fields are from the "Event schema" table in Arc's transaction memos page:
 * https://docs.arc.io/arc/concepts/transaction-memos
 */
export const EVENTS = {
	transfer: {
		signature: 'Transfer(address,address,uint256)',
		topic: '0xddf252ad1be2c89b69c2b068fc378daa952ba7f163c4a11628f55a4df523b3ef',
	},
	memo: {
		signature: 'Memo(address,address,bytes32,bytes32,bytes,uint256)',
		topic: '0xeb15ee720798341c37739df41be53acfbbf70ae6802dade35457beec6e47a5e4',
	},
	beforeMemo: {
		signature: 'BeforeMemo(uint256)',
		topic: '0xb252e055da754c72fbf7542cf424b190808a9b541e912894c5e15b4238c41501',
	},
	/** Circle's Gateway Minter: emitted by the mint of a withdrawal. The third indexed value is the spec hash. */
	attestationUsed: {
		signature: 'AttestationUsed(address,address,bytes32,uint32,bytes32,bytes32,uint256)',
		topic: '0xbb312ce0cc311b2cb0746e09ccd2f91fdb9e2ac755d2f11c65300eb0d0fffd63',
	},
} as const;
