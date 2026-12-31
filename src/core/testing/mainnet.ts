/**
 * Loaded by `npm run test:mainnet` before each test file: whatever asks for testnet gets mainnet's
 * chain ID, addresses and URLs, so that nothing can pass by assuming testnet. All on fakes.
 */
import { NETWORKS } from '../network';

Object.assign(NETWORKS.testnet, NETWORKS.mainnet);
