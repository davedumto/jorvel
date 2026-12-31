import { defineConfig } from 'vitest/config';

export default defineConfig(({ mode }) => ({
	test: {
		// `--mode mainnet` puts mainnet's values where the tests ask for testnet.
		setupFiles: mode === 'mainnet' ? ['src/core/testing/mainnet.ts'] : [],
		include: ['src/**/*.test.ts', 'nodes/**/*.test.ts', 'scripts/**/*.test.mjs'],
		// The network table's own test states testnet's values, which this mode replaces.
		exclude: mode === 'mainnet' ? ['src/core/network.test.ts'] : [],
		coverage: {
			provider: 'v8',
			include: ['src/core/**/*.ts', 'src/gateway/**/*.ts', 'nodes/**/*.ts'],
			exclude: ['**/*.test.ts', '**/*.d.ts'],
			reporter: [['text', { skipFull: false }]],
			thresholds: {
				'src/core/money.ts': { statements: 100, branches: 100, functions: 100, lines: 100 },
			},
		},
	},
}));
