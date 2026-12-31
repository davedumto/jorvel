# n8n-nodes-jorvel

n8n community nodes for USDC and EURC payments on [Arc](https://docs.arc.io).

**Status: foundation only. The nodes appear in n8n, but none of them does anything yet. Do not rely on them for payments.**

| Part | What it will do | What it does today |
| --- | --- | --- |
| Arc Payment Trigger | Start a workflow when USDC or EURC arrives on Arc | Never starts one |
| Arc Pay-to-Run | Charge USDC before a workflow runs | Refuses every request with HTTP 501 |
| Arc Send | Send USDC or EURC on Arc | Fails with "not built yet" |
| Arc Account API (credential) | Hold the network, RPC URL, receiving address and private key | Its connection test reports "not built yet" |

The design is in [docs/technical-doc.md](docs/technical-doc.md). Checked facts and decisions are in [docs/decisions.md](docs/decisions.md).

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

`src/core/` and `src/gateway/gateway-client.ts` must not import anything from n8n. Everything that talks to Circle Gateway lives in `src/gateway/`, so it can move to a second package if n8n's review asks for that.

## License

[MIT](https://spdx.org/licenses/MIT.html)
