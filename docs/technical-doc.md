# Jorvel: Arc payments for n8n, technical design

Dec 30, 2026 · @david

Jorvel is an n8n community node package that lets a workflow start when USDC or EURC arrives on Arc, charge USDC on Arc before it runs, and send USDC or EURC on Arc. Every payment settles on Arc for the workflow owner: direct transfers land in their wallet, and Pay-to-Run sales collect in their Circle Gateway balance, which they can withdraw. The package never holds funds.

## Scope

The package adds three nodes and one credential type to n8n. It reads Arc through a standard JSON-RPC endpoint and uses Circle’s hosted services only for pay-to-run, Gateway withdrawals.

In the first release:

- Start a workflow when USDC or EURC reaches a watched Arc address.
- Put a price on a workflow, take the payment through Circle Gateway, then run it.
- Send USDC or EURC on Arc from a wallet the workflow owner controls.
- Show and withdraw the owner’s Gateway balance.
- Match wallet payments to orders, shipped as example workflows.

Left out of the first release:

- Custody. Funds never pass through an address the package author controls.
- Conversion to or from bank money.
- Stablecoins on Arc other than USDC and EURC.
- A hosted checkout page. Orders are matched by amount inside the owner’s own workflow.
- Automatic refunds. A refund is a Send step the owner adds to their own workflow.

## Architecture

```mermaid
flowchart LR
    Payer["Payer<br/>a wallet or an AI agent"]
    subgraph n8n
        PTR["Arc Pay-to-Run<br/>answers 402, then runs once paid"]
        TRG["Payment Trigger<br/>reads new transfers"]
        WF["Your workflow steps<br/>match orders, deliver, record, refund"]
        SEND["Arc Send<br/>pays out and withdraws"]
    end
    GW["Circle Gateway<br/>verifies and batches payments"]
    ARC["Arc network<br/>every payment settles here, final at once"]
    Payer -- "pays USDC or EURC on Arc" --> ARC
    Payer -- "calls" --> PTR
    PTR -- "settles payment" --> GW
    GW -- "settles in batches" --> ARC
    ARC -- "new transfers" --> TRG
    PTR --> WF
    TRG --> WF
    WF --> SEND
    SEND -- "sends" --> ARC
    SEND -- "withdraws the balance" --> GW
```

A payer either sends USDC or EURC straight to the owner’s address on Arc, which the Payment Trigger reads, or calls the Pay-to-Run webhook, which takes the payment through Circle Gateway. Either trigger starts the owner’s workflow. Arc Send pays out when a step calls for it, and moves Gateway earnings to the owner’s wallet.

## Nodes

The package ships two trigger nodes, one action node and one credential type.

| Part | Kind | The owner sets | What it hands to the workflow |
| --- | --- | --- | --- |
| Arc Payment Trigger | Streaming trigger with a polling fallback | Watched address, token (USDC, EURC or both), minimum amount, optional memo filter, Ignore minted USDC (on by default), Replay from block (empty by default) | One workflow run per payment: transaction hash, block number, sender, recipient, token, amount (decimal string, raw integer and its decimals), memo if present, `kind` (`transfer` or `mint`), `paymentKey`, explorer link |
| Arc Pay-to-Run | Webhook trigger | Price in USDC, description shown to the payer, reply mode (receipt or wait) | One run per paid request: payer address, amount, network, Circle transfer ID, and the request body the payer sent |
| Arc Send | Action | Operation (send, get balance, get transaction, get Gateway balance, withdraw from Gateway), recipient, token, amount, optional memo, optional payment reference | Transaction hash, block number, fee paid in USDC, status (sent, already sent or unknown), explorer link |
| Arc account | Credential | Network (mainnet or testnet), RPC URL, WebSocket URL (optional), receiving address, private key (needed only to send or withdraw) | Nothing; the three nodes read it |

One money module handles every amount: exact integers with their decimals, written in one standard form (such as `5.004217`), never floating-point numbers, so no step can round a payment.

## Arc network settings

The credential’s network choice selects one column of this table. Values are from Arc’s [Connect to Arc](https://docs.arc.io/arc/references/connect-to-arc) and [Contract addresses](https://docs.arc.io/arc/references/contract-addresses) pages.

| Setting | Mainnet | Testnet |
| --- | --- | --- |
| Chain ID | 5042 | 5042002 |
| Network ID in payment requests | `eip155:5042` | `eip155:5042002` |
| RPC URL | `https://rpc.mainnet.arc.io` | `https://rpc.testnet.arc.io` |
| WebSocket URL | `wss://rpc.mainnet.arc.io` | `wss://rpc.testnet.arc.io` |
| Explorer | `https://explorer.arc.io` | `https://explorer.testnet.arc.io` |
| USDC, ERC-20 interface (6 decimals) | `0x3600000000000000000000000000000000000000` | `0x3600000000000000000000000000000000000000` |
| EURC (6 decimals) | `0xbEf5f6d51CB62b58e6A8f77868681825C6fe21c1` | `0x89B50855Aa3bE2F677cD6303Cec089B5F319D72a` |
| Memo contract | `0x5294E9927c3306DcBaDb03fe70b92e01cCede505` | `0x5294E9927c3306DcBaDb03fe70b92e01cCede505` |
| Gateway Wallet contract | `0x77777777Dcc4d5A8B6E418Fd04D8997ef11000eE` | `0x0077777d7EBA4688BDeF3E311b846F25870A19B9` |
| Gateway API | `https://gateway-api.circle.com` | `https://gateway-api-testnet.circle.com` |
| CCTP domain ID | 26 | 26 |

USDC has two faces on Arc. As the gas token it uses 18 decimals; through its ERC-20 interface it uses 6. Arc Send and Pay-to-Run work through the 6-decimal ERC-20 interface. The Payment Trigger reads USDC from the 18-decimal system emitter and also outputs the 6-decimal value. Testnet USDC comes from the [Circle faucet](https://faucet.circle.com).

## Payment trigger

The trigger holds a WebSocket connection to Arc’s RPC endpoint and subscribes to transfers to the watched address, so a workflow starts about a second after a payment lands. It uses Node’s built-in WebSocket client and plain JSON-RPC, so it needs no outside library and no account with a data provider. It is built as one of n8n’s [other trigger kinds](https://docs.n8n.io/connect/create-nodes/plan-your-node/choose-a-node-type), because n8n’s polling triggers cannot run more often than once a minute.

The socket only says that something may have arrived. Every payment is read by one piece of code, an `eth_getLogs` scan from the saved position, and only that scan starts workflows or moves the position.

The trigger runs these steps:

1. On activation, check with `eth_chainId` that the RPC endpoint is on the chosen network, and refuse to activate if it is not. On the first activation, or after the network or watched address changes, save the latest block as the starting position before activation completes, so old payments start nothing.
2. Open a WebSocket and call `eth_subscribe` twice: for `logs`, filtered to `Transfer` events to the watched address, and for `newHeads`. A transfer asks for a scan, and so does a 60-second timer. If no new block arrives for about 10 seconds, reconnect with a growing delay.
3. Scan with `eth_getLogs` from the saved block, that block included, to the latest one. Only the system emitter (USDC) and the EURC contract are read, so a look-alike token is ignored.
4. For each new payment at or over the owner’s minimum, in block and log order: record the payment’s position and `paymentKey` in static data, then start its workflow run, with a short pause between runs. n8n saves static data at the moment a run is emitted, without waiting for the save and before the run exists ([2.x](https://github.com/n8n-io/n8n/blob/n8n@2.49.9/packages/cli/src/workflows/triggers/trigger-execution-context.factory.ts#L211-L255), [1.x](https://github.com/n8n-io/n8n/blob/n8n@1.123.113/packages/cli/src/active-workflow-manager.ts#L383-L398)), so this is the only order in which the position survives a restart. A payment is missed only if n8n crashes, or fails to create the run, after the payment was recorded. Replay from block recovers it. Every run carries a `paymentKey`, the transaction hash + ":" + the log index.
5. When the workflow is deactivated, set a stopped flag, close the connection and stop scanning.

Two protections keep the saved position right:

- **Stopping.** Deactivation sets a stopped flag. A scan in progress checks it before recording and before handing over each payment, and stops if it is set.
- **One Arc Payment Trigger per workflow.** Two in one workflow can erase each other’s saved position on n8n 2.x. n8n does not show a trigger the workflow’s nodes, only the workflow’s ID, name and active flag and the nodes connected to a named node ([2.x](https://github.com/n8n-io/n8n/blob/n8n@2.49.9/packages/core/src/execution-engine/node-execution-context/node-execution-context.ts#L97-L170), [1.x](https://github.com/n8n-io/n8n/blob/n8n@1.123.113/packages/core/src/execution-engine/node-execution-context/node-execution-context.ts#L86-L158)). The trigger therefore cannot refuse a second one, and the rule is stated here and in the node’s description.

**Compatibility mode.** A setting switches the trigger to checking once a minute over HTTP, using the same catch-up code. It is for installations that block open connections, and it is the fallback if n8n declines to verify a trigger that holds a connection open. The trigger also switches to it by itself when Node has no built-in WebSocket client, as on Node 20 without a startup flag.

Design points, each tied to how Arc behaves ([EVM differences](https://docs.arc.io/arc/references/evm-differences)):

- **One confirmation is enough.** Arc finalizes a transaction when it is included and has no reorgs, and a failed transaction leaves no logs, so the trigger acts on the first sighting.
- **USDC is read from the system emitter.** Arc logs every USDC movement, native send or ERC-20 call, as a `Transfer` from `0xffffFFFfFFffffffffffffffFfFFFfffFFFfFFfE` with 18-decimal values. The trigger filters on that one emitter, as Arc’s [deposit guide](https://docs.arc.io/integrate/exchanges/deposits) recommends. Watching the token contract would miss plain native sends.
- **No double counting.** An ERC-20 call also emits a 6-decimal `Transfer` from the token contract. The trigger ignores that emitter for USDC, so each movement is seen once ([USDC system events](https://docs.arc.io/arc/references/usdc-system-events)).
- **Exact amounts.** The 18-decimal value is kept whole as a string, with a 6-decimal display value beside it. Truncating would under-credit very small payments.
- **Ordering.** Arc blocks can share a timestamp, so payments are ordered by block number and log index.
- **Replay from block.** A trigger setting, empty by default. When set, the next scan starts from that block. The trigger saves the replay value it has applied, and applies the setting again only when its value changes, so a setting left in place does not replay after every restart. Its description tells the owner to clear it afterwards. Replays are safe because every run carries `paymentKey` and the example workflows skip keys already in the Data Table.
- **Repeats.** A workflow that must act only once records handled `paymentKey`s and skips repeats, as the example order workflows do. The position is kept in flat top-level static data keys, because n8n does not save changes inside objects or arrays created while running ([source](https://github.com/n8n-io/n8n/blob/n8n@2.49.9/packages/workflow/src/observable-object.ts#L54-L73)).
- **Minted USDC.** With Ignore minted USDC on, the default, a transfer from the zero address (a Gateway withdrawal or a bridge arrival) starts no run. A payer whose USDC arrives that way starts none either. Every run outputs `kind`: `transfer` or `mint`.
- **Catching up.** After downtime or a dropped connection the trigger reads the missed range in chunks of 9,999 blocks, because Arc’s RPC refuses an `eth_getLogs` range over 10,000 blocks with error `-32012` ([RPC endpoints](https://docs.arc.io/arc/references/rpc-endpoints)). The chunk size is a setting for other providers, and the trigger halves it when it meets that error. Catch-up starts after activation has returned and pauses between requests, so a long gap does not hold up n8n’s start. A quiet trigger’s position is written only with its next payment, so after a restart it may read some empty blocks again.
- **Memos.** If the payer used Arc’s [Memo contract](https://docs.arc.io/arc/concepts/transaction-memos), the trigger reads the `BeforeMemo` and `Memo` events with `eth_getLogs` on that contract, over the same block range, and takes the `memoId` and data from the pair around each transfer. It does not read transaction receipts, because old receipts are often missing on Arc’s public RPC. Look-alike events are ignored, and two memos in one transaction stay with their own payments. A workflow can then match a payment to an invoice.
- **Test events.** “Listen for test event” shows the newest payment in the latest chunk of blocks (about 80 minutes), or waits for one, and never moves the saved position. No manual test run moves it; n8n saves nothing from one ([source](https://github.com/n8n-io/n8n/blob/n8n@2.49.9/packages/core/src/execution-engine/triggers-and-pollers.ts#L99-L123)).

EURC is an ordinary ERC-20 token at 6 decimals and needs none of the native-transfer handling.

## Matching payments to orders

A transfer from an ordinary wallet or exchange carries no memo, so orders are matched by amount. The package ships this as two example workflows that use n8n’s built-in Data Table node; the package itself stores no orders.

1. **Order.** A form takes the buyer’s email and product. The workflow gives the order its own amount, such as `5.004217` USDC for a 5 USDC product, checks that no open order has the same one, saves it with an expiry, and shows the buyer the address and exact amount.
2. **Payment.** The Payment Trigger starts the second workflow, which skips a `paymentKey` already recorded in the Data Table, looks the amount up, delivers, marks the order paid and records the `paymentKey`. When a payment carries a memo, because a payment page added one, the memo is matched first.
3. **No match.** A wrong or rounded amount (an exchange may deduct its fee), a late payment or a second payment raises an alert with the transaction, so nothing is dropped. The example keeps the minimum amount low enough for short payments to reach that alert.

## Pay-to-run

Pay-to-run uses [Circle Gateway Nanopayments](https://developers.circle.com/gateway/nanopayments), which follow the x402 payment standard. The payer signs an authorization off-chain and Gateway settles on-chain in batches, so a price of a fraction of a cent is workable.

1. A payer’s app or AI agent sends an HTTP request to the workflow’s webhook URL.
2. The node answers `402 Payment Required`. A `PAYMENT-REQUIRED` header carries base64-encoded JSON whose `accepts` array states the price, the owner’s address and Arc as the network. Its `resource` names the webhook URL. The Gateway option is marked `extra.name = "GatewayWalletBatched"` ([x402 seller how-to](https://developers.circle.com/gateway/nanopayments/howtos/x402-seller)).
3. The payer signs an EIP-3009 authorization off-chain, paying no gas, and repeats the request with it in the `PAYMENT-SIGNATURE` header.
4. Before the first settle, the node looks the authorization’s nonce up at Circle ([Search x402 transfers](https://developers.circle.com/openapi/gateway-nanopayments.yaml), `GET /v1/x402/transfers?nonce=…`). If Circle already knows it, the workflow is not run, and the reply says that the signature was already used and the workflow was not run. If Circle does not know it, the node sends the payment to Gateway’s settle endpoint with requirements built only from its own settings, and includes `paymentPayload.resource`. The payer’s copy sets neither, so a payer cannot set the price or the recipient. If the lookup itself fails, the node does not settle: it replies `503` with a `Retry-After` header and tells the payer to retry with the same signature.
5. The payment counts as paid only when settle returns success. The node then starts the workflow with the payer’s address, amount, network and transfer ID, plus the original request body, and its reply carries a `PAYMENT-RESPONSE` header.
6. Gateway settles the batch on-chain and credits the owner’s Gateway balance, which the owner withdraws with Arc Send.

**Receipt or wait.** n8n Cloud closes a webhook request after 100 seconds ([n8n](https://docs.n8n.io/integrations/builtin/core-nodes/n8n-nodes-base.webhook/common-issues)). Payment is taken before the workflow runs, so receipt mode is the default: the node replies at once with the transfer ID, and the workflow delivers its result another way, such as to a callback URL or email address in the request. Wait mode returns the result in the reply, for workflows that finish well inside the limit.

**Unclear outcomes.** Circle is the record of what was paid. The node saves no nonces and keeps no ledger of payments.

- If settle times out or errors, the node resends the same signature in the same request. Gateway never charges one signature twice.
- If Circle then reports the signature used, the node looks the nonce up and starts the workflow only if payer, recipient and amount match and the transfer’s status means paid (below).
- If Gateway rejects the payment for any reason, the node first looks the nonce up. It answers a fresh 402 only if Circle has no record of it.
- If it still cannot tell, it replies with an error that says not to sign a new payment.
- A signature used in an earlier request is found by the lookup before settle and never starts the workflow again. The reply says it was already used, not a new 402.

**Which statuses mean paid.** An already-used signature starts a run only if Circle’s transfer status shows the payer’s funds are committed. The statuses are those in Circle’s [Gateway Nanopayments API spec](https://developers.circle.com/openapi/gateway-nanopayments.yaml).

| Circle status | Counts as | Why |
| --- | --- | --- |
| `received` | Paid | Accepted. Gateway locks the payer’s funds when it accepts an authorization ([batched settlement](https://developers.circle.com/gateway-nanopayments/concepts/batched-settlement)) |
| `batched` | Paid | Included in a batch; funds stay locked |
| `confirmed` | Paid | Confirmed onchain |
| `completed` | Paid | Fully complete |
| `failed` | Not paid | Failed transfers are never charged ([reconciliation how-to](https://developers.circle.com/gateway-nanopayments/howtos/x402-seller-reconciliation)) |
| Any other value | Not paid | An unknown status is not evidence of payment |

**Known limit.** A payer who sends one signature to two workflows at the same instant, with a timeout at the same moment, can get one extra run at the same price.

If n8n stops between payment and start, if Circle’s answer stays unclear, or if the payer’s software signs a second payment, the owner refunds by hand.

Constraints the node enforces or surfaces:

- **Smallest price:** $0.000001 USDC.
- **Payer setup:** the payer needs a Gateway balance, funded once with an on-chain deposit.
- **Authorization lifetime:** Gateway rejects an authorization that expires less than 7 days ahead ([seller quickstart](https://developers.circle.com/gateway/nanopayments/quickstarts/seller)).
- **Network:** Arc only in the first release, `eip155:5042`. Other Gateway networks are planned later.
- **Wallets:** smart-contract wallets cannot pay through Gateway, which accepts only ordinary (EOA) signatures ([Circle](https://developers.circle.com/gateway-nanopayments)).
- **Own 402 reply:** the node writes the `402` response itself and does not start the workflow, the same way n8n’s own Webhook node answers without a run.
- **No SDK import:** n8n does not allow verified community nodes to carry external dependencies. The node therefore calls Gateway’s HTTP API with n8n’s built-in request helper, where Circle’s own examples import `@circle-fin/x402-batching`.

People paying from an ordinary wallet do not use pay-to-run; see [Matching payments to orders](#matching-payments-to-orders).

## Sending and withdrawing

Arc Send signs with the credential’s key, using the audited `@noble/curves` and `@noble/hashes` libraries (version 1) bundled into the package’s build.

- **Never twice in one run.** It signs once and rebroadcasts those same bytes. It signs again only if another transaction has taken the nonce, after checking that neither its own transaction nor the payment reference is on-chain. A send with no receipt in time is reported as unknown, not failed, with its transaction hash.
- **Never twice across runs.** An optional payment reference, such as an order ID or the transaction being refunded, goes on-chain as the memo ID (a hash of it) by sending through the Memo contract. Before signing, the node searches the last 24 hours for that ID from this wallet and returns the earlier transfer if there is one. It searches once per run for all references (about 18 requests), and the window is adjustable.
- **Memo size.** Arc documents no limit on memo data. Arc Send caps what it writes at 1,024 bytes; the largest of 1,000 recent testnet memos was 373 bytes.
- **One recipient at a time.** Several input items are paid in order, each confirmed before the next, so they never compete for a nonce. Expect roughly a second each.
- **Gateway earnings.** “Get Gateway balance” needs no key. “Withdraw from Gateway” signs a request with the receiving address’s key, and Circle submits it on Arc, so the owner needs no gas. The withdrawal does cost a fee, taken from the Gateway balance on top of the amount: about 0.02 USDC on mainnet (Circle’s estimate on 31 December 2026 was 0.0198; [fees](https://developers.circle.com/gateway/references/fees)). The node shows the fee and refuses a withdrawal smaller than it. It also refuses if the key does not match the receiving address.
- **Blocklist.** Before signing, the node checks the recipient against the token’s blocklist, if USDC and EURC expose a read for it. To be confirmed in phase 3.
- **AI agents.** Arc Send is not offered to AI agents as a tool (`usableAsTool` is off) in the first release. Agent sending with per-run spending caps is a later milestone.

## Revenue

Jorvel launches free, with no fee and no contract, so owners can start using it at no cost. Revenue comes later from a subscription.

- **Free:** the n8n package and its three nodes stay free under the MIT licence, which n8n requires for verified nodes.
- **Paid later:** a subscription to hosted services that run on Jorvel’s own servers, such as a payment dashboard, receipts and accounting exports, alerts when a payment or workflow fails, and priority support.
- **A service, not a fee:** anyone can copy MIT code and remove a fee written into it, but a hosted service stays with whoever runs it. Gateway payments also go to a single recipient with no fee field, so a per-run fee on Pay-to-Run would need extra contracts and gas on every payment.
- **No custody:** the hosted services read payment records and are never in the payment path.

The subscription starts at a usage threshold, not a fixed date. The threshold is still to be set.

## Keys, security and failure handling

Only Arc Send needs a secret. The two triggers work from the owner’s public address.

- **Send key.** The private key lives in n8n’s encrypted credential store and is used only to sign sends and withdrawals. The README recommends a dedicated payout wallet holding a small balance.
- **Receiving wallet.** It must be a wallet the owner controls, never an exchange deposit address, because collecting Gateway earnings needs its signature. An owner who pays out from a different wallet keeps a second credential for withdrawals.
- **No environment or file access.** n8n requires that a verified node take all its data through node parameters, so the package reads no environment variables and no files ([verification guidelines](https://docs.n8n.io/connect/create-nodes/build-your-node/reference/verification-guidelines)).
- **No custody.** Incoming payments go to the owner’s address or the owner’s Gateway balance. The package author’s infrastructure is never in the path.
- **Trust nothing the payer says.** Pay-to-Run starts a workflow only after Gateway confirms settlement. Fields in the payer’s request are passed through as data, never treated as proof of payment.

| Failure | What the node does |
| --- | --- |
| RPC unreachable or rate-limited | Ends the scan. The saved position has passed nothing unread, so the next scan retries from there |
| RPC returns error `-32014` near the newest block | Waits briefly and retries; Arc’s main RPC can return this for the latest blocks ([RPC endpoints](https://docs.arc.io/arc/references/rpc-endpoints)) |
| RPC refuses a block range (`-32012`) | Halves the chunk and retries |
| WebSocket closes or goes quiet | Reconnects with a growing delay; the timer keeps scanning meanwhile |
| RPC endpoint is on another network | Refuses to activate |
| n8n crashes, or fails to create the run, after the payment was recorded | That payment gets no run. Replay from block recovers it |
| The workflow is deactivated during a scan | Stops before recording or handing over the next payment |
| Replay from block is left set | Applies it once, and again only when its value changes |
| A workflow holds a second Arc Payment Trigger | Cannot detect it; the doc and the node’s description forbid it |
| A look-alike token reaches the watched address | Ignores it |
| Workflow fails on a payment from the trigger | The run stays in n8n’s execution list to be retried; the trigger does not start it again |
| Send priced under Arc’s fee floor | Never happens by design: the node reads the current gas price and sets the maximum fee at or above 20 Gwei, because Arc silently drops anything lower |
| Send with too little balance | Refuses before signing. A USDC send needs the amount plus the maximum fee; a EURC send needs the amount in EURC and the maximum fee in USDC |
| Send to the zero address | Refuses before signing; Arc reverts such transfers |
| Send to a blocklisted address | Reports the revert; the transaction still costs gas |
| Send from a blocklisted address | Arc’s RPC refuses the transaction when it is submitted, and the node reports that error. If the address is blocked after submission, the send is reported as unknown |
| Send with no receipt in time | Rebroadcasts the same bytes, then reports unknown with the transaction hash |
| Payment reference already sent | Returns the earlier transfer and signs nothing |
| Gateway rejects a payment for any reason | Looks the nonce up. Answers 402 again with the reason only if Circle has no record of it; otherwise replies that the signature was already used and does not run |
| Gateway settle times out or errors | Resends the same signature in the same request. If Circle then reports it used, looks it up and runs only if payer, recipient and amount match and the status means paid. Never asks the payer to sign a new one |
| The nonce lookup before settle fails | Does not settle. Replies `503` with `Retry-After`; the payer retries with the same signature |
| An already-used signature has a `failed` or unknown status | Treats it as not paid and does not run |
| Workflow fails after payment | The payment stays settled. The transfer ID and payer are in the trigger output, so an error branch in the same workflow can refund with Arc Send. n8n’s separate error workflow does not receive them |
| Pay-to-Run workflow runs past 100 seconds on n8n Cloud | In receipt mode the payer already holds a receipt. In wait mode the payer gets a timeout while the workflow runs on and the payment stays settled; nothing refunds it by itself |
| The same payment is presented twice | The lookup before settle finds it: replies that the signature was already used and does not run |
| One signature is sent to two workflows at the same instant, with a timeout at that moment | Can give one extra run at the same price (known limit) |

Fee and revert behaviour is from Arc’s [gas and fees](https://docs.arc.io/arc/references/gas-and-fees) and [EVM differences](https://docs.arc.io/arc/references/evm-differences) pages.

## Code layout

One shared folder inside the package holds the network table, the money module, the RPC client (retries and paced range reads), log decoding, and the signer. It imports nothing from n8n. The three nodes only handle n8n’s inputs and outputs. A separate package waits until a second JavaScript tool needs it.

Arc and Circle Gateway ship as one package, as one company’s payment stack. The Gateway client lives in `src/gateway` with Pay-to-Run and Arc Send’s two Gateway operations, so they can move to a second package if n8n’s review asks for that.

## Testing and release

The package is built in TypeScript with n8n’s `n8n-node` tool. The triggers use the programmatic style, which n8n requires for trigger nodes.

1. **Unit tests** (Vitest, since n8n’s lint rejects Node’s built-in test runner in TypeScript tests), against a fake RPC, a scripted chain and a fake Gateway that fail on demand:
    - decoding recorded testnet logs (an 18-decimal native transfer, an ERC-20 call that emits both logs, an EURC transfer and a memo transfer), and fabricated logs for a look-alike token and two memos in one transaction
    - the trigger: a restart during catch-up, a dropped socket and a rate-limited RPC, with the position recorded before each run, Replay from block, and any repeat carrying the same `paymentKey`
    - sending: a lost reply, a timeout, a nonce clash, a reused payment reference and balances at the exact limit
    - signatures checked against viem and ethers
    - a test for every row of the failure table, and for “Listen for test event”
2. **Continuous integration.** Every push runs the tests on Node 20 to 26 (on Node 20 the Payment Trigger runs in compatibility mode), lint, build and n8n’s scanner on the local build. Publishing requires all of them.
3. **Testnet run before each release.** A script runs the built package in n8n in Docker against testnet: payments by native send, ERC-20 call and memo; a payment while n8n is down; a Pay-to-Run purchase with the client from Circle’s [buyer quickstart](https://developers.circle.com/gateway/nanopayments/quickstarts/buyer); the order workflows; and a withdrawal. Testnet USDC comes from the Circle faucet.
4. **Mainnet.** Repeat with small real payments on chain 5042 and record the demo.
5. **Publish.** Release to npm from a GitHub Action with a provenance statement, under the MIT licence, with an English README and example workflows.
6. **Verification.** Run `npx @n8n/scan-community-package` on the published package and submit to n8n for review.

n8n’s [verification guidelines](https://docs.n8n.io/connect/create-nodes/build-your-node/reference/verification-guidelines) set four limits that shape the design: no external dependencies, no environment or file access, one third-party service per package, and publication from a GitHub Action with provenance. An unverified package can still be installed on self-hosted n8n, which is the fallback if review stalls.

## What to add after n8n

Later tools share this design but not its code: Make cannot load libraries, and WooCommerce, Odoo and WHMCS are not JavaScript. Build order:

1. **Make.** The closest match to n8n, so most of the design carries over. Make’s [custom code](https://developers.make.com/custom-apps-documentation/app-components/iml-functions) cannot load libraries, so the Make app starts with noticing payments and leaves sending out. A search on 30 December 2026 found no Arc connector.
2. **WooCommerce.** No dedicated Arc plugin was found, but it is only worth building once real stores are lined up to use it.
3. **Odoo and WHMCS.** Business invoicing and web-hosting billing. Blokbay already sells stablecoin modules for both ([Blokbay](https://blokbay.com/accept-crypto-payments)), but the networks it lists for its WooCommerce plugin do not include Arc ([GitHub](https://github.com/blokbay/woocommerce-crypto-payments)). Its network list for these two modules is not yet confirmed.

Zapier is left out because its [publishing rules](https://docs.zapier.com/integrations/publish/integration-publishing-requirements) bar public integrations that process payments, crypto included.

## Open questions

These need an answer from n8n before release.

- **One service or two.** n8n’s guidelines say each package should integrate one third-party service. If review treats Arc and Circle Gateway as two, Pay-to-Run and the Gateway operations move to a second package.
- **Streaming trigger.** Confirm that n8n will verify a trigger that holds a WebSocket open. If not, compatibility mode becomes the default.

## Sources

Pages were read on 30 December 2026.

Arc

- [Connect to Arc](https://docs.arc.io/arc/references/connect-to-arc)
- [Contract addresses](https://docs.arc.io/arc/references/contract-addresses)
- [EVM differences](https://docs.arc.io/arc/references/evm-differences)
- [Gas and fees](https://docs.arc.io/arc/references/gas-and-fees)
- [USDC system events](https://docs.arc.io/arc/references/usdc-system-events)
- [Monitoring USDC deposits](https://docs.arc.io/integrate/exchanges/deposits)
- [Transaction memos](https://docs.arc.io/arc/concepts/transaction-memos)
- [RPC endpoints](https://docs.arc.io/arc/references/rpc-endpoints)

Circle

- [Gateway Nanopayments overview](https://developers.circle.com/gateway/nanopayments)
- [Seller quickstart](https://developers.circle.com/gateway/nanopayments/quickstarts/seller)
- [Add nanopayments to an x402 seller](https://developers.circle.com/gateway/nanopayments/howtos/x402-seller)
- [Facilitator integration](https://developers.circle.com/gateway/nanopayments/howtos/facilitator-integration)
- [Gateway Nanopayments API reference](https://developers.circle.com/openapi/gateway-nanopayments.yaml), read on 31 December 2026
- [Reconcile nanopayments as a seller](https://developers.circle.com/gateway-nanopayments/howtos/x402-seller-reconciliation), read on 31 December 2026
- [How batched settlement works](https://developers.circle.com/gateway-nanopayments/concepts/batched-settlement), read on 31 December 2026
- [Gateway forwarding service](https://developers.circle.com/gateway/references/forwarding-service)
- [Gateway fees](https://developers.circle.com/gateway/references/fees)

n8n

- [Verification guidelines for community nodes](https://docs.n8n.io/connect/create-nodes/build-your-node/reference/verification-guidelines)
- [Choose a node type](https://docs.n8n.io/connect/create-nodes/plan-your-node/choose-a-node-type)
- [Webhook node common issues](https://docs.n8n.io/integrations/builtin/core-nodes/n8n-nodes-base.webhook/common-issues)

Other tools

- [Make custom code](https://developers.make.com/custom-apps-documentation/app-components/iml-functions)
- [Zapier publishing requirements](https://docs.zapier.com/integrations/publish/integration-publishing-requirements)
- [Blokbay](https://blokbay.com/accept-crypto-payments)