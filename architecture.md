# Jorvel architecture

Jorvel is a set of [n8n](https://n8n.io) community nodes for USDC and EURC payments on
[Arc](https://docs.arc.io). A payment can start a workflow, pay for a run, or be sent by one.

It runs inside the user's own n8n. There is no Jorvel server, database or account, and no Jorvel
contract on-chain. Private keys stay in n8n's encrypted credential store.

**Status:** tested on Arc testnet. Not published to npm, and it has not moved real money on mainnet.

- [Circle products](#circle-products)
- [The system](#the-system)
- [Code layout](#code-layout)
- [Flows](#flows): [payment trigger](#1-a-payment-starts-a-workflow), [Pay-to-Run](#2-pay-to-run-x402-on-circle-gateway), [send](#3-sending-never-twice), [withdraw](#4-withdrawing-earnings), [order example](#5-order-pay-deliver)
- [Technical decisions](#technical-decisions)
- [Testing](#testing)
- [Known limits](#known-limits)
- [Code screenshots](#code-screenshots)

## Circle products

| Product | What Jorvel uses it for | Where in the code |
| --- | --- | --- |
| **USDC** | Incoming payments, per-run charges, sends and refunds. It is also Arc's gas coin. | [src/core/logs.ts](src/core/logs.ts), [src/core/send.ts](src/core/send.ts), [src/core/money.ts](src/core/money.ts) |
| **EURC** | Incoming payments, sends and refunds | [src/core/network.ts](src/core/network.ts), [src/core/logs.ts](src/core/logs.ts), [src/core/send.ts](src/core/send.ts) |
| **Arc** | The chain: RPC and WebSocket, native USDC events, transaction memos | [src/core/network.ts](src/core/network.ts), [src/core/rpc.ts](src/core/rpc.ts), [PaymentMonitor.ts](nodes/ArcPaymentTrigger/PaymentMonitor.ts), [src/core/signer.ts](src/core/signer.ts) |
| **Gateway Nanopayments** (x402) | Charging USDC before a workflow runs | [src/gateway/x402.ts](src/gateway/x402.ts), [take-payment.ts](src/gateway/take-payment.ts), [gateway-client.ts](src/gateway/gateway-client.ts), [ArcPayToRun.node.ts](src/gateway/ArcPayToRun/ArcPayToRun.node.ts) |
| **Gateway** | Reading the earnings balance and withdrawing it with a signed burn intent | [src/gateway/withdraw.ts](src/gateway/withdraw.ts), [burn-intent.ts](src/gateway/burn-intent.ts), [gateway-client.ts](src/gateway/gateway-client.ts) |
| **Gateway Forwarding Service** | Circle submits the mint of a withdrawal, so the owner pays no gas | [src/gateway/gateway-client.ts](src/gateway/gateway-client.ts) (`enableForwarder=true`) |
| **x402 buyer SDK** (`@circle-fin/x402-batching`) | Development and tests only: the buyer's side of Pay-to-Run. Not shipped in the package. | [scripts/testnet/buyer.mjs](scripts/testnet/buyer.mjs), [circle-client.test.ts](src/gateway/ArcPayToRun/circle-client.test.ts) |

Not used: Circle Wallets and CCTP. The `cctpDomain` value in the network settings is the number
Gateway uses for Arc; no CCTP call is made.

The code for each product is shown under [Code screenshots](#code-screenshots).

## The system

```mermaid
flowchart TB
    customer["Customer<br/>any Arc wallet"]
    buyer["Buyer or AI agent<br/>x402 client"]

    subgraph n8n["The owner's n8n"]
        trigger["Arc Payment Trigger"]
        payrun["Arc Pay-to-Run"]
        flow["The rest of the workflow"]
        send["Arc Send"]
        trigger --> flow
        payrun --> flow
        flow --> send
    end

    gateway["Circle Gateway API"]

    subgraph arc["Arc"]
        tokens["USDC and EURC"]
        memo["Memo contract"]
        minter["Gateway Wallet and Minter"]
    end

    customer -- "transfer, read from Arc's logs" --> trigger
    buyer -- "HTTPS with a signed payment" --> payrun
    payrun -- "look up and settle" --> gateway
    send -- "balance, burn intent" --> gateway
    send -- "signed transactions" --> tokens
    send -- "payments with a reference" --> memo
    gateway -- "mints the withdrawal" --> minter
```

[This diagram as PNG](docs/architecture/diagrams/1-system.png)

## Code layout

Three layers, with the direction of imports enforced by lint
([eslint.extra.config.mjs](eslint.extra.config.mjs)).

```mermaid
flowchart TD
    subgraph nodes["nodes/ : n8n nodes"]
        t["ArcPaymentTrigger<br/>monitor, saved position, settings"]
        s["ArcSend<br/>send, balances, transaction"]
    end
    subgraph gw["src/gateway/ : everything that talks to Circle Gateway"]
        p["ArcPayToRun node"]
        x["x402 messages, take-payment"]
        w["withdraw, burn intent"]
        c["Gateway HTTP client"]
    end
    subgraph core["src/core/ : no n8n, no dependencies"]
        rpc["JSON-RPC client"]
        logs["log decoding, money"]
        snd["sending"]
        sign["signer, EIP-712, RLP, ABI"]
        vendor["vendored secp256k1 and Keccak"]
    end
    cred["credentials/ : Arc Account API"]

    t --> rpc
    t --> logs
    s --> snd
    s -- "Gateway operations" --> w
    p --> x
    x --> c
    w --> c
    x --> sign
    w --> sign
    snd --> rpc
    snd --> sign
    sign --> vendor
    t -. reads .-> cred
    s -. reads .-> cred
    p -. reads .-> cred
```

[This diagram as PNG](docs/architecture/diagrams/2-code-layout.png)

- `src/core/` imports only itself, so its logic is tested without n8n.
- `src/gateway/` is kept apart so it could become a second package if n8n's review asks for that.
- The core and the Gateway client do no I/O of their own: the nodes pass in n8n's request helper.

## Flows

### 1. A payment starts a workflow

The WebSocket is only a hint. One function, the scan, starts runs and moves the saved position, so a
dropped connection delays a payment instead of losing it.

```mermaid
sequenceDiagram
    participant C as Customer
    participant A as Arc
    participant M as PaymentMonitor
    participant W as Workflow

    M->>A: eth_subscribe to transfers to the address, and new blocks
    C->>A: transfer USDC or EURC
    A-->>M: a matching log, or a 60 second timer
    M->>A: eth_getLogs from the saved position to latest minus 1
    M->>A: eth_getLogs of the Memo contract
    M->>M: decode, filter by amount, mint and memo
    M->>M: save the position, block and log index
    M->>W: one run per payment, with its paymentKey
```

[This diagram as PNG](docs/architecture/diagrams/3-payment-trigger.png)

- No new block for 10 seconds means the socket is dead: it reconnects with a growing delay.
- After a restart, the scan reads everything since the saved position.
- `paymentKey` is `transactionHash:logIndex`, the same on a replay.
- Without a WebSocket (Node 20, or a proxy) it checks once a minute over HTTP.

### 2. Pay-to-Run: x402 on Circle Gateway

```mermaid
sequenceDiagram
    participant B as Buyer
    participant N as Arc Pay-to-Run
    participant G as Circle Gateway
    participant W as Workflow

    B->>N: POST the webhook
    N-->>B: 402 with price, address and network
    B->>B: sign an EIP-3009 authorization, off-chain
    B->>N: POST again with PAYMENT-SIGNATURE
    N->>N: check network, token, recipient, signature and amount
    N->>G: has this payer and nonce been used?
    G-->>N: no
    N->>G: settle
    G-->>N: success and transfer ID
    N->>W: run, with payer, amount and body
    N-->>B: 200 with a receipt, or the workflow's result
```

[This diagram as PNG](docs/architecture/diagrams/4-pay-to-run.png)

The checks in the node cost no call to Circle, so a forged request is turned away at once. The
signature must be recovered to the payer it names.

**One signature, one run.** A lost reply is the hard case: the node must not run twice, and must not
make the buyer pay twice.

```mermaid
flowchart TD
    start["Signed payment"] --> local{"Passes the local checks?"}
    local -- no --> r402["402: refused, with the reason"]
    local -- yes --> busy{"Already being handled?"}
    busy -- yes --> r409a["409: in progress"]
    busy -- no --> used{"Gateway has a record of it?"}
    used -- yes --> r409["409: already used, no run"]
    used -- "cannot ask" --> r503["503: retry with the same signature"]
    used -- no --> settle["Settle"]
    settle -- success --> run["Run the workflow"]
    settle -- "no answer" --> second["Send the same signature once more, then look it up"]
    settle -- refused --> again{"Look it up again"}
    again -- "no record" --> r402
    again -- "record found" --> r409
    again -- "nonce used" --> norecord["502: used, but<br/>no record of it"]
    second -- "paid, and matches" --> run
    second -- "cannot tell" --> r502["502: do not sign again"]
```

[This diagram as PNG](docs/architecture/diagrams/5-one-signature-one-run.png)

The node stores no payment records. Circle's are the record.

### 3. Sending, never twice

A payment reference (an order ID, or the `paymentKey` being refunded) is hashed and written on-chain
as a memo ID. Before signing, Arc Send searches for it.

```mermaid
sequenceDiagram
    participant W as Workflow
    participant S as Arc Send
    participant A as Arc

    W->>S: recipient, token, amount, reference
    S->>A: search Memo events for keccak256 of the reference
    alt already on-chain
        S-->>W: already sent, with the earlier hash
    else not found
        S->>A: check blocklist and balance, estimate the fee
        S->>A: read the nonce as of a block, search up to that block
        S->>S: sign an EIP-1559 transaction
        S->>A: broadcast, then wait for the receipt
        S-->>W: sent, or unknown
    end
```

[This diagram as PNG](docs/architecture/diagrams/6-send.png)

- After a broadcast, nothing is thrown unless it is certain that no money moved. An error would let
  a retry pay again, so anything uncertain is reported as `unknown`.
- Every item is checked before the first one is sent.
- Fees are capped at 200 Gwei per gas unless the owner raises the cap.

### 4. Withdrawing earnings

Pay-to-Run earnings collect in the Gateway balance. The owner signs a burn intent and Circle mints
the USDC on Arc.

```mermaid
sequenceDiagram
    participant S as Arc Send
    participant G as Circle Gateway
    participant A as Arc

    opt a reference was given
        S->>G: is this transfer spec hash known?
    end
    S->>G: estimate the fee, with the forwarding service
    S->>G: read the balance
    S->>S: sign the BurnIntent (EIP-712)
    S->>G: transfer
    G->>A: mint to the owner's address
    S->>G: poll until confirmed
```

[This diagram as PNG](docs/architecture/diagrams/7-withdraw.png)

A reference becomes the intent's `salt`, so the same withdrawal always has the same hash, and
Gateway refuses it the second time. Nothing is signed if the quoted fee is above the maximum.

### 5. Order, pay, deliver

The two [example workflows](examples/) turn the nodes into a small shop.

```mermaid
flowchart LR
    form["Order form"] --> amount["Give the order<br/>its own amount"]
    amount --> table[("orders table")]
    pay["Customer pays"] --> trig["Arc Payment Trigger"]
    trig --> match{"Matches an<br/>open order?"}
    table -.-> match
    match -- yes --> paid["Mark paid"] --> deliver["Deliver"]
    match -- no --> refund{"Buyer's refund<br/>wallet known?"}
    refund -- yes --> back["Arc Send refunds,<br/>referenced by paymentKey"]
    refund -- no --> alert["Alert the owner"]
```

[This diagram as PNG](docs/architecture/diagrams/8-order-example.png)

A plain wallet transfer carries no order number, so each order is given a slightly different amount,
such as `0.106535` for a `0.10` item. Orders are matched by memo first, then by exact amount.

## Technical decisions

**No runtime dependencies.** n8n requires this of verified community nodes. The secp256k1 and
Keccak functions are bundled from `@noble/curves` and `@noble/hashes` by
[scripts/vendor/noble.mjs](scripts/vendor/noble.mjs). ABI encoding, RLP, EIP-712 and EIP-1559 are
written in [src/core/](src/core/).

**Money is never a floating-point number.** An amount is a `bigint` count of base units and its
number of decimals.

**USDC is counted once.** USDC is Arc's native coin (18 decimals) and also an ERC-20 (6 decimals),
and one movement can log both. Jorvel reads only Arc's system event, which covers every movement.

**Arc's RPC limits are handled.** Log ranges the node refuses are halved, rate limits and timeouts
back off, and the scan stays one block behind the newest.

**Nothing from a payer is trusted.** The price, recipient and resource come from the node's settings.
Only the authorization and signature are passed on to Circle.

**Keys are contained.** The private key lives inside the signer and appears in no log or error.
Receiving payments needs no key at all. Arc Send refuses token and system contract addresses as
recipients, and recipients on the token's blocklist.

## Testing

- 900 tests, with 98.85% statement coverage at the last run.
- A fake Arc chain and a fake Circle Gateway check the signatures and transactions with
  [viem](https://viem.sh), so the code is not checked against itself.
- A test signs a payment with Circle's own buyer library and the node must accept it.
- CI runs lint, build, tests and an audit on Node 20, 22, 24 and 26.
- Security review notes: [docs/security-review/findings.md](docs/security-review/findings.md).

## Known limits

- Testnet only so far.
- Pay-to-Run must run on one main n8n process.
- A payment signature is not tied to one workflow: an unused one works on another with the same
  price and receiving address.
- Only ordinary wallets can pay, not smart-contract wallets.
- Buyers deposit into Gateway with Circle's tools. Jorvel has no deposit step.
- A payment is missed only if n8n crashes, or fails to create the run, after recording it. Replaying
  from a block recovers it.

## Code screenshots

Where each Circle product is integrated. Each caption links to the same lines in the source.

### Gateway Nanopayments (x402)

The 402 payment requirements a buyer is asked to pay: [src/gateway/x402.ts, lines 82–114](src/gateway/x402.ts#L82-L114)

![The 402 payment requirements a buyer is asked to pay](docs/architecture/code/01-gateway-nanopayments-1.png)

Looking a signature up, then settling it with Circle: [src/gateway/take-payment.ts, lines 112–137](src/gateway/take-payment.ts#L112-L137)

![Looking a signature up, then settling it with Circle](docs/architecture/code/02-gateway-nanopayments-2.png)

### Gateway

The withdrawal the owner signs: [src/gateway/withdraw.ts, lines 113–134](src/gateway/withdraw.ts#L113-L134)

![The withdrawal the owner signs](docs/architecture/code/03-gateway-1.png)

Signing the burn intent: [src/gateway/burn-intent.ts, lines 121–136](src/gateway/burn-intent.ts#L121-L136)

![Signing the burn intent](docs/architecture/code/04-gateway-2.png)

### Gateway Forwarding Service

Circle submits the mint, so the owner needs no gas: [src/gateway/gateway-client.ts, lines 227–254](src/gateway/gateway-client.ts#L227-L254)

![Circle submits the mint, so the owner needs no gas](docs/architecture/code/05-gateway-forwarding-service.png)

### USDC

Reading USDC from Arc's system event: [src/core/logs.ts, lines 53–82](src/core/logs.ts#L53-L82)

![Reading USDC from Arc's system event](docs/architecture/code/06-usdc-1.png)

Building a USDC or EURC transfer: [src/core/send.ts, lines 360–378](src/core/send.ts#L360-L378)

![Building a USDC or EURC transfer](docs/architecture/code/07-usdc-eurc-send.png)

### EURC

Checking balances: EURC for the payment, USDC for the fee: [src/core/send.ts, lines 336–357](src/core/send.ts#L336-L357)

![Checking balances: EURC for the payment, USDC for the fee](docs/architecture/code/08-eurc.png)

### Arc

Chain IDs, endpoints and contract addresses: [src/core/network.ts, lines 26–55](src/core/network.ts#L26-L55)

![Chain IDs, endpoints and contract addresses](docs/architecture/code/09-arc-1.png)

Subscribing to Arc over WebSocket: [nodes/ArcPaymentTrigger/PaymentMonitor.ts, lines 158–195](nodes/ArcPaymentTrigger/PaymentMonitor.ts#L158-L195)

![Subscribing to Arc over WebSocket](docs/architecture/code/10-arc-2.png)

### x402 buyer SDK (development only)

Creating Circle's client for Arc testnet: [scripts/testnet/buyer.mjs, lines 12–21](scripts/testnet/buyer.mjs#L12-L21)

![Creating Circle's client for Arc testnet](docs/architecture/code/11-x402-buyer-sdk-1.png)

Depositing into Gateway and paying a webhook: [scripts/testnet/buyer.mjs, lines 50–63](scripts/testnet/buyer.mjs#L50-L63)

![Depositing into Gateway and paying a webhook](docs/architecture/code/12-x402-buyer-sdk-2.png)
