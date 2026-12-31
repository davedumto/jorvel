import { defineConfig } from 'vitest/config';

export default defineConfig({
	test: {
		include: ['src/**/*.test.ts', 'nodes/**/*.test.ts', 'scripts/**/*.test.mjs'],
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
});
