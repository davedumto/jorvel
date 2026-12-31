# n8n-nodes-jorvel

n8n community nodes for USDC and EURC payments on [Arc](https://docs.arc.io).

**Status: in development, not published.** Only the Arc Payment Trigger and the credential work. Do not rely on any of it for mainnet payments yet.

| Part | What it does or will do | Today |
| --- | --- | --- |
| Arc Payment Trigger | Starts a workflow when USDC or EURC arrives on Arc | Works |
| Arc Pay-to-Run | Charges USDC before a workflow runs | Refuses every request with HTTP 501 |
| Arc Send | Sends USDC or EURC on Arc | Fails with "not built yet" |
| Arc Account API (credential) | Holds the network, endpoints, receiving address and private key | Works. Its connection test checks that the RPC URL answers; activating a workflow checks that it is on the chosen network |

## Arc Payment Trigger

Each payment to the watched address starts one run, with the transaction hash, block number, sender, recipient, token, amount, `kind`, explorer link, memo if there is one, and a `paymentKey`.

- **Use only one Arc Payment Trigger in a workflow.** Two can erase each other's saved position, and n8n gives a trigger no way to detect the second.
- **Record `paymentKey`** if your workflow must act only once. "Replay from block" delivers payments again with the same key.
- **A payment is missed only if n8n crashes, or fails to create the run, after the payment was recorded.** Replay from block recovers it.
- Renaming the node, or changing the network or watched address, starts again from the latest block.
- **A WebSocket URL that cannot open does not stop activation.** The trigger warns in n8n's log, keeps reconnecting and checks once a minute, so payments can arrive a minute late. The WebSocket connection does not use a proxy set for n8n, so the same happens where a proxy is required.

## Example workflows

[examples/order.json](examples/order.json) takes an order and gives it its own amount. [examples/payment.json](examples/payment.json) matches payments to orders, by memo first and then by exact amount. Import both, then follow the note in each.

They use the Data Table node, which needs **n8n 1.113.0 or later** (1.110 to 1.112 have it only with `N8N_ENABLED_MODULES=data-table`).

Limit: two payments of the same order amount that arrive within the same moment can both be matched to one order before it is marked paid.

## Development

```shell
npm ci --ignore-scripts
npm run lint    # n8n's own lint rules
npm run build
npm test
npm run scan    # n8n's community package scanner, on the local build
```

CI runs these five steps on Node 20, 22, 24 and 26 for every push and pull request.

`--ignore-scripts` matters on Node 20: n8n's lint plugin depends on `isolated-vm`, which does not compile there, and none of these steps loads it.

`scripts/testnet/send.mjs` sends testnet payments for live runs. It keeps throwaway keys in `~/.jorvel-testnet/`, outside the repo.

`src/core/` and `src/gateway/gateway-client.ts` must not import anything from n8n. Everything that talks to Circle Gateway lives in `src/gateway/`, so it can move to a second package if n8n's review asks for that.

## License

[MIT](https://spdx.org/licenses/MIT.html)
