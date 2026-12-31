// n8n's config applies its node rules to nodes/ only. This applies the same rules to
// the nodes under src/gateway/. It adds checks and changes none.
import { config } from '@n8n/node-cli/eslint';

const nodeRules = config.find((entry) => entry.files?.includes('./nodes/**/*.ts'));
if (!nodeRules) throw new Error("n8n's node rules were not found in @n8n/node-cli/eslint");

export default [...config, { ...nodeRules, files: ['src/gateway/**/*.node.ts'] }];
