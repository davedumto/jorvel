// Checks added on top of n8n's lint config. They change none of its rules.
// 1. n8n's config applies its node rules to nodes/ only; apply them to the nodes under src/gateway/.
// 2. src/core imports nothing but its own files: no n8n, no dependencies.
// 3. src/gateway imports only its own files, src/core, n8n-workflow and node:crypto: never a node.
import { config } from '@n8n/node-cli/eslint';

const nodeRules = config.find((entry) => entry.files?.includes('./nodes/**/*.ts'));
if (!nodeRules) throw new Error("n8n's node rules were not found in @n8n/node-cli/eslint");

const onlyImports = (files, regex, message = 'src/core imports only from src/core.') => ({
	files,
	ignores: ['**/*.test.ts'],
	rules: {
		'no-restricted-imports': ['error', { patterns: [{ regex, message }] }],
	},
});

const GATEWAY = 'src/gateway imports only from src/gateway and src/core.';

export default [
	...config,
	{ ...nodeRules, files: ['src/gateway/**/*.node.ts'] },
	onlyImports(['src/core/*.ts'], '^(?!\\./)'),
	// The fake chain is for tests only: it decodes transactions with viem, so that the tests do not
	// check the signer and the encoder against themselves.
	onlyImports(['src/core/testing/*.ts'], '^(?!\\./|\\.\\./(?!\\.\\.)|viem$)'),
	// The files of src/gateway, one folder down and two: src/core is one more level up from the second.
	onlyImports(
		['src/gateway/*.ts'],
		'^(?!\\./(?!\\.\\.)|\\.\\./core/|n8n-workflow$|node:crypto$)',
		GATEWAY,
	),
	onlyImports(
		['src/gateway/*/*.ts'],
		'^(?!\\./(?!\\.\\.)|\\.\\./(?!\\.\\.)|\\.\\./\\.\\./core/|n8n-workflow$|node:crypto$)',
		GATEWAY,
	),
	// Its fakes check signatures with viem, as the fake chain does.
	onlyImports(
		['src/gateway/testing/*.ts'],
		'^(?!\\./(?!\\.\\.)|\\.\\./(?!\\.\\.)|\\.\\./\\.\\./core/|viem(/|$))',
		GATEWAY,
	),
];
