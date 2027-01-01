# n8n-nodes-jorvel

n8n community nodes for USDC and EURC payments on [Arc](https://docs.arc.io).

**Status: in development, not published.** The three nodes and the credential are built for testnet and mainnet. Do not rely on any of it for mainnet payments yet.

| Part | What it does or will do | Today |
| --- | --- | --- |
| Arc Payment Trigger | Starts a workflow when USDC or EURC arrives on Arc | Works |
| Arc Pay-to-Run | Charges USDC before a workflow runs | Works |
| Arc Send | Sends USDC or EURC on Arc, and reads and withdraws the Gateway balance | Works |
| Arc Account API (credential) | Holds the network, endpoints, receiving address and private key | Works. Its connection test checks that the RPC URL answers; activating a workflow checks that it is on the chosen network |

## Arc Payment Trigger

Each payment to the watched address starts one run, with the transaction hash, block number, sender, recipient, token, amount, `kind`, explorer link, memo if there is one, and a `paymentKey`.

- **Use only one Arc Payment Trigger in a workflow.** Two can erase each other's saved position, and n8n gives a trigger no way to detect the second.
- **Record `paymentKey`** if your workflow must act only once. "Replay from block" delivers payments again with the same key.
- **A payment is missed only if n8n crashes, or fails to create the run, after the payment was recorded.** Replay from block recovers it.
- Renaming the node, or changing the network or watched address, starts again from the latest block.
- The trigger reads up to the block before the latest one, so a run starts about half a second after the next block.
- **Replay from block** must be a whole number no higher than the latest block; activation fails otherwise.
- **A custom RPC URL must return complete log ranges** and refuse a range past its latest block. A provider that cuts a list short without an error can make the trigger miss a payment, or Arc Send pay a reference twice.
- **Publishing or activating fails if the WebSocket URL cannot open.** Check the URL, or turn on Compatibility Mode to check once a minute over HTTP. The WebSocket connection does not use a proxy set for n8n, so behind a required proxy you need that mode. After a restart an unreachable socket does not stop the workflow: the trigger warns in n8n's log and checks once a minute until you activate it again.

## Arc Pay-to-Run

A webhook trigger that charges USDC for each run, through [Circle Gateway Nanopayments](https://developers.circle.com/gateway/nanopayments). The payer signs off-chain and pays no gas. Earnings collect in the Gateway balance of the credential's receiving address, which Arc Send withdraws. The node needs no private key.

Set a **Price** (at least 0.000001 USDC), a **Description** and a **Reply Mode**. Each paid run outputs `payer`, `amount`, `network`, `transferId` and the request `body`.

**Change a price when no purchases are in flight, or use a new workflow for the new price.** A payer who was charged at the old price and sends the same signature again, after a lost reply, is no longer told that it was used. The `402` says `amount_mismatch`, then: "If this signature was already charged, do not sign a new payment; contact the seller."

- **Only `POST` is accepted.** Payers send it to the webhook URL with an x402 client, such as the one in Circle's [buyer quickstart](https://developers.circle.com/gateway/nanopayments/quickstarts/buyer), and need a Gateway balance. A request without payment gets `402` and starts no run.
- **Serve the webhook over HTTPS.** Behind a reverse proxy, set n8n's `WEBHOOK_URL` to the public address: the payment request names that address as what is being paid for.
- **Receipt** mode replies at once with the transfer ID, so deliver the result another way, such as to a callback URL in the request body. **Wait** mode replies with the workflow's result, and fits only workflows that finish within n8n Cloud's 100 seconds.
- **If your workflow fails, the payment stays settled.** `payer` and `transferId` are in the trigger output, so an error branch in the same workflow can refund with Arc Send.
- **A payment is checked before Circle is asked.** One for another network, token, recipient or amount, one not signed by the payer it names, or one that cannot be read gets `402` with the reason. Only ordinary wallet (EOA) signatures pass, not smart-contract wallets.
- **One signature, one run.** A signature presented again, to any workflow, gets `409`, also while the first request is still being worked on.
- **Run Pay-to-Run on one main n8n process**, without separate webhook processors or multi-main. With several processes, the same signature reaching two of them at the same instant, with a Gateway timeout at that moment, can run both for one charge.
- **Other replies:** `503` means the payment could not be checked or taken just now, such as when Circle rate-limits: retry with the same signature. `502` means Circle gave no clear answer: the payer must not sign a new payment. n8n's log has a warning with the payer and the nonce, so that you can settle it by hand.
- **Known limit: a signature is not tied to a workflow.** One that was never used can be spent on any of your workflows that asks the same price at the same receiving address. HTTPS keeps others from taking it on the way. If workflows must be kept apart, give them different prices or receiving addresses.
- **Earnings are not credited at once.** Circle settles payments in batches: on testnet the Gateway balance rose 10 to 20 minutes after the first payment.
- **If the webhook does not register, check n8n's log.** n8n 3.8.4 reports a successful publish even when the node refuses its settings, such as a price of 0. The URL then answers `404` and nobody is charged. n8n 1.x shows the error instead. 3.8.4 also registers a webhook a few seconds after publishing.
- The node keeps no record of payments: Circle's is the record.

## Arc Send

It sends USDC or EURC, gets a wallet's balances or one transaction, and gets or withdraws the Gateway balance. Sending and withdrawing need the private key in the credential; use a wallet that holds only what you are willing to pay out.

- **Set a Payment Reference on every payment that must not happen twice**, such as an order ID or the `paymentKey` of the payment being refunded. A hash of it goes on-chain, and a later run within the search window (24 hours unless you change it) returns the earlier payment with status `already sent` and signs nothing. If that payment had another recipient, amount or token, the item fails instead. A reference field that is added but comes out empty is refused. Without a reference, running a workflow again, or n8n's Retry On Fail, pays again.
- **Maximum Fee Per Gas** (200 Gwei unless you change it) caps what a send offers for gas. Nothing is sent when the network asks more.
- Expect a payment to take about 10 seconds, plus about 20 seconds once per run for the reference search (measured on testnet).
- **Check `status`.** `sent`, `already sent` and `already withdrawn` mean the money moved. `unknown` means no receipt came in time: look the hash up with Get Transaction before doing anything else. It can also mean that another transaction from the wallet took this one's place, or that the endpoint gave an error that does not say the payment was refused. Arc Send sends a payment without a reference only once, because a missing receipt proves nothing. A rerun with the same Payment Reference is safe. An unknown payment's hash may never be found, when the node refused it because another transaction was in the way; not finding it at once proves nothing, so check the wallet's balance, or rerun with the same Payment Reference. A run stops paying after an unknown payment, and the error lists every item as sent, unknown, failed or not tried. With "continue on fail", an item that was not tried names the unconfirmed payment in its way as `blockedBy`.
- The fee is paid in USDC, including for EURC payments.
- A recipient on the token's blocklist is refused before anything is signed, and so are the token, Memo and Gateway contracts.
- Use one workflow at a time per sending wallet where you can. Two that send at once still never pay a reference twice, but one may report that it could not send.
- **Withdraw From Gateway** needs the key of the receiving address, and takes its fee from the Gateway balance on top of the amount. Circle submits the transaction, so no gas is needed. Circle's fee quote moves; nothing is withdrawn when it is above **Maximum Fee** (0.15 USDC unless you change it).
- **Set a Reference on a withdrawal that must not happen twice.** The same amount with the same reference is then returned as `already withdrawn`. The same reference with another amount is a new withdrawal, and a withdrawal without a reference happens every time it runs.

## Refunds

A refund is a new payment that you send with **Arc Send**. Set its **Payment Reference** to the `paymentKey` of the payment you are refunding: running it again within the search window then returns the first refund as `already sent` instead of paying twice. Send the payment's `token` and `amount6`, not `amount`: a USDC payment can have more decimal places than a send accepts.

**A trigger payment's `sender` may not be your customer's wallet.** A payment from an exchange comes from a wallet the exchange shares between its customers, and what you send back there may never reach your customer. Ask for a wallet of their own. A Pay-to-Run `payer` is the wallet that signed the payment, so it can be refunded directly.

The example payment workflow refunds a payment that bought nothing (short, late, a second one) by itself only when:

- its memo names an order whose buyer gave a refund address, which gets the refund, or
- its sender is a wallet a buyer gave as their refund address on the order form.

Otherwise it alerts you to ask the buyer for a refund address. It records the payment before it sends, so a replay does not refund it again, and it sends nothing under 0.01 USDC. The refund and its fee come from the wallet of the credential's private key. It treats every payment to the watched address as one for an order, so use an address that takes nothing else.

## Example workflows

[examples/order.json](examples/order.json) takes an order, with an optional refund address, and gives it its own amount. [examples/payment.json](examples/payment.json) matches payments to orders, by memo first and then by exact amount, and handles [refunds](#refunds). Import both, then follow the note in each.

They use the Data Table node, which needs **n8n 1.113.0 or later** (1.110 to 1.112 have it only with `N8N_ENABLED_MODULES=data-table`).

The payment workflow marks an order paid before it delivers, and only while the order is open. If two payments for one order arrive at the same moment, only one delivers, and the other is handled as a payment that bought nothing. If your delivery fails, retry that run from the failed step.

**On n8n 1.x with SQLite, set `DB_SQLITE_POOL_SIZE=4`.** With the default setting n8n's Data Table cannot make that claim in one step: in a test with two payments sent at the same moment, 14 of 20 orders were delivered twice. n8n 3.8.4 delivered none twice.

## Development

```shell
npm ci --ignore-scripts
npm run lint           # n8n's own lint rules
npm run build
npm run check-package  # what would be published: no dependencies
npm test
npm run scan           # n8n's community package scanner, on the local build
npm audit --omit=dev --audit-level=high
```

CI runs all of these on Node 20, 22, 24 and 26 for every push and pull request.

`--ignore-scripts` matters on Node 20: n8n's lint plugin depends on `isolated-vm`, which does not compile there, and none of these steps loads it.

`scripts/testnet/send.mjs` sends testnet payments for live runs, and `scripts/testnet/buyer.mjs` pays a Pay-to-Run webhook with Circle's buyer client, a development dependency that is not in the package. Both keep throwaway keys in `~/.jorvel-testnet/`, outside the repo.

### Mainnet

```shell
npm run test:mainnet                 # the tests, with mainnet's chain ID and addresses; all on fakes
npm run build
node scripts/mainnet/check.mjs       # read-only checks of Arc mainnet and Circle Gateway
node scripts/mainnet/new-key.mjs     # a wallet for the demo; prints only its address
node scripts/mainnet/demo.mjs run --sweep-to <address> --confirm-mainnet
```

**The demo moves real money.** It runs the package's nodes in a local n8n in Docker and goes through a payment in USDC and in EURC, a refund, a Pay-to-Run purchase and a Gateway withdrawal, then sends what is left to `--sweep-to`. Fund the demo wallet with 0.3 USDC and 0.1 EURC; about 0.03 USDC goes to fees. A step that fails stops the run; `demo.mjs sweep`, with the same options, then recovers the funds and is safe to run again. About 0.003 USDC stays in Gateway, less than the fee to withdraw it. Keys are kept in `~/.jorvel-mainnet/`, outside the repo. `--network testnet` rehearses the same steps with keys of its own, and `--pause` waits before each step.

`src/core/` must not import anything from n8n, and `src/gateway/` must not import anything from `nodes/`; lint checks both. In `src/gateway/`, only the Pay-to-Run node, Arc Send's two operations and the per-item helper use n8n. Everything that talks to Circle Gateway lives in `src/gateway/`, so it can move to a second package if n8n's review asks for that.

## Website

The landing page is in [`web/`](web/README.md), a separate Next.js app with its own dependencies. It is not part of the npm package.

## License

[MIT](https://spdx.org/licenses/MIT.html)
