# Decision log

Choices made and facts checked while building Jorvel. One entry each: the date, what was decided or found, why, and its sources. Newest entries go at the bottom.

## 2026-12-31: Is the built-in WebSocket client on by default in Node 20, 22 and 24?

**Finding: not on Node 20, yes on Node 22 and 24.**

| Node | Global `WebSocket` |
| --- | --- |
| 20 (from 20.10) | Experimental; only with `--experimental-websocket` |
| 22 | On by default since 22.0.0; no longer experimental since 22.4.0 |
| 24 | On by default |

Confirmed by running `typeof WebSocket`: `undefined` on Node 20.20.2 (`function` with the flag), and `function` on 22.24.0, 24.24.0 and 26.7.0.

**Why it matters:** on Node 20 the Payment Trigger has to fall back to compatibility mode, as the design says. The newest n8n 2.x requires Node 24 or later. Early 2.x releases (2.0.0 and 2.8.4, checked) still list Node 20.19 to 24, and were not installed on Node 20 here. n8n 1.123.113 lists Node 20.19 to 24 in `engines`, but it depends on `isolated-vm` 6, which asks for Node 22, and installing that n8n version on Node 20.20.2 failed here.

**Sources:** Node's documentation for [20](https://nodejs.org/docs/latest-v20.x/api/globals.html#websocket), [22](https://nodejs.org/docs/latest-v22.x/api/globals.html#class-websocket) and [24](https://nodejs.org/docs/latest-v24.x/api/globals.html#class-websocket); the `engines` and `dependencies` fields of `n8n` and `isolated-vm` on npm.

## 2026-12-31: Does n8n save a trigger's static data when the trigger hands a run over?

The design relies on this (Payment trigger, step 4).

**Finding: only loosely, and not in manual test runs.** In production, `emit()` starts a save, but does not wait for it, and does so before any run exists. So the design's conclusion, "the saved position never passes a payment that has not been handed over", does not hold: the position can be saved for a payment that then never gets a run.

Checked in n8n's source at tags 2.49.9 (stable), 2.50.22 and 1.123.113, with test scripts that ran the published `n8n-workflow` and n8n's own `emit()` and save code against a fake database. No live server was crashed or failed over.

| Mode | Does the assumption hold? | Why |
| --- | --- | --- |
| Regular (one main process) | Loosely | `emit()` starts the save without waiting for it |
| Queue mode | Loosely | The same path on the main process; workers also write static data when a run ends |
| Multi-main | Loosely | The same path on the leader; followers and workers can write the same data |
| Manual test run ("Listen for test event", "Execute step") | No | `emit` is replaced, and nothing is saved |

Where static data is saved for a trigger:

- n8n 2.x: `emit()` calls `void ...saveStaticData(workflow)` (line 218 in both 2.x tags), then starts the run: [trigger-execution-context.factory.ts, lines 211–255](https://github.com/n8n-io/n8n/blob/n8n@2.49.9/packages/cli/src/workflows/triggers/trigger-execution-context.factory.ts#L211-L255).
- n8n 1.x does the same: [active-workflow-manager.ts, lines 383–398](https://github.com/n8n-io/n8n/blob/n8n@1.123.113/packages/cli/src/active-workflow-manager.ts#L383-L398).
- The save writes all of the workflow's static data, only if a change flag is set, and only logs an error: [workflow-static-data.service.ts, lines 27–45](https://github.com/n8n-io/n8n/blob/n8n@2.49.9/packages/cli/src/workflows/workflow-static-data.service.ts#L27-L45).
- A manual test run replaces `emit` with a function that saves nothing: [triggers-and-pollers.ts, lines 99–123](https://github.com/n8n-io/n8n/blob/n8n@2.49.9/packages/core/src/execution-engine/triggers-and-pollers.ts#L99-L123).

What this means for the Payment Trigger:

1. **A payment can be skipped.** If the run fails to start after the save began (the execution cannot be created, say), only a log line remains, and the trigger resumes past that payment. A crash in that window does the same: [lines 243–279](https://github.com/n8n-io/n8n/blob/n8n@2.49.9/packages/cli/src/workflows/triggers/trigger-execution-context.factory.ts#L243-L279).
2. **Skipped after deactivation, on 2.x.** If the trigger's scanning loop carries on after deactivation, it still moves the saved position, but no run starts, because there is no published version any more.
3. **Changes can be silently lost.** The change flag is set for top-level assignments and for changes inside objects and arrays that were loaded from the database, but not inside ones created while running. A later `data.keys.push(key)` on a new array is never written. Replace the whole value instead: [observable-object.ts, lines 54–73](https://github.com/n8n-io/n8n/blob/n8n@2.49.9/packages/workflow/src/observable-object.ts#L54-L73).
4. **Other writers overwrite the position.** Each writer replaces all the static data with its own copy. A run that writes static data (from a Code node, say) saves its older copy when it ends, so a restart before the trigger's next save repeats payments: [execution-lifecycle-hooks.ts, lines 714–718](https://github.com/n8n-io/n8n/blob/n8n@2.49.9/packages/cli/src/execution-lifecycle/execution-lifecycle-hooks.ts#L714-L718). On 2.x, two trigger nodes in one workflow can also erase each other's keys.

No code or design change has been made for this.

## 2026-12-31: Payment trigger delivery

**Decision:** Hand over a run first, advance the saved position after. No payment is ever missed; after a crash one can rarely arrive twice. Every run carries `paymentKey` (transaction hash + ":" + log index), and the order workflows skip recorded ones. Static data uses flat top-level keys. Manual test runs never move the position. This replaces the exactly-once claim.

**Reason:** n8n starts saving static data without awaiting it and before the run exists, and does not save new nested values. Open questions in the design cover what this does not yet guarantee.

**Source:** [2.x emit](https://github.com/n8n-io/n8n/blob/n8n@2.49.9/packages/cli/src/workflows/triggers/trigger-execution-context.factory.ts#L211-L255), [1.x emit](https://github.com/n8n-io/n8n/blob/n8n@1.123.113/packages/cli/src/active-workflow-manager.ts#L383-L398), [change tracking](https://github.com/n8n-io/n8n/blob/n8n@2.49.9/packages/workflow/src/observable-object.ts#L54-L73), [manual runs](https://github.com/n8n-io/n8n/blob/n8n@2.49.9/packages/core/src/execution-engine/triggers-and-pollers.ts#L99-L123); the static data entry above.

## 2026-12-31: Minted USDC starts no run by default

**Decision:** Setting “Ignore minted USDC”, on by default. Every run outputs `kind`: `transfer` or `mint`.

**Reason:** The owner’s own Gateway withdrawal arrives as a transfer from the zero address and would look like a payment. Bridge arrivals do too.

**Source:** [Arc USDC system events](https://docs.arc.io/arc/references/usdc-system-events).

## 2026-12-31: Pay-to-Run binds a payment to its workflow

**Decision:** Each 402 names the webhook URL as `resource`, and the payload sent to Gateway includes `paymentPayload.resource`. The nonce is saved in static data before settle. A used signature counts as paid only if this workflow saved its nonce and Circle’s lookup matches payer, recipient and amount.

**Reason:** A signature names no workflow, and Gateway’s verify endpoint rejects a payload without `resource`. See the open questions on saving the nonce and on replay.

**Source:** [Gateway OpenAPI](https://developers.circle.com/openapi/gateway-nanopayments.yaml) and a live verify call; [when webhook static data is saved](https://github.com/n8n-io/n8n/blob/n8n@2.49.9/packages/cli/src/webhooks/live-webhooks.ts#L211-L218).

## 2026-12-31: Look the nonce up before answering a rejection

**Decision:** On any settle rejection, look the nonce up first. Answer a fresh 402 only if Circle has no record of it; otherwise follow the already-used path.

**Reason:** Circle’s pages disagree on the error for a reused signature, and a fresh 402 could make the buyer pay twice.

**Source:** [EIP-3009 signing](https://developers.circle.com/gateway-nanopayments/howtos/eip-3009-signing), [Gateway OpenAPI](https://developers.circle.com/openapi/gateway-nanopayments.yaml).

## 2026-12-31: Arc only in the first release

**Decision:** “Accepted networks” is removed. Widening is planned later.

**Reason:** A payment from another network stays in that network’s Gateway balance, so it would not settle on Arc.

**Source:** [Batched settlement](https://developers.circle.com/gateway-nanopayments/concepts/batched-settlement).

## 2026-12-31: Show the Gateway withdrawal fee

**Decision:** Arc Send shows the fee and refuses a withdrawal smaller than it.

**Reason:** The fee comes out of the Gateway balance on top of the amount.

**Source:** [Gateway fees](https://developers.circle.com/gateway/references/fees); `POST /v1/estimate?enableForwarder=true` for Arc to Arc returned 0.019828 USDC on mainnet and 0.112699 on testnet on 2026-12-31.

## 2026-12-31: Check the blocklist before signing

**Decision:** Check the recipient against the token’s blocklist before signing, if USDC and EURC expose a read for it. To be confirmed in phase 3.

**Reason:** A send to a blocklisted address should be refused before it costs gas.

**Source:** [Arc EVM differences](https://docs.arc.io/arc/references/evm-differences).

## 2026-12-31: Read memos from logs

**Decision:** Read `Memo` and `BeforeMemo` with `eth_getLogs` on the Memo contract over the same block range, not from receipts.

**Reason:** Old receipts are often missing on Arc’s public RPC while logs are still returned.

**Source:** Read-only calls to `https://rpc.testnet.arc.io` and `https://rpc.mainnet.arc.io` on 2026-12-31.

## 2026-12-31: Smart-contract wallets cannot pay

**Decision:** List it as a payer limit.

**Reason:** Gateway Nanopayments accepts only EOA signatures, not ERC-1271.

**Source:** [Gateway Nanopayments](https://developers.circle.com/gateway-nanopayments).

## 2026-12-31: Arc Send is not an AI tool in the first release

**Decision:** `usableAsTool` is off. It is written as `undefined`, since n8n’s type does not accept `false`. Agent sending with per-run spending caps is a later milestone.

**Reason:** An agent should not be able to move money without spending limits.

**Source:** `usableAsTool?: true | UsableAsToolDescription` in `n8n-workflow`; n8n’s `node-usable-as-tool` lint rule, which requires only that the property is present.

## 2026-12-31: The Gateway client lives in src/gateway

**Decision:** It sits with Pay-to-Run and Arc Send’s Gateway operations, not in the shared folder.

**Reason:** Everything that talks to Gateway can then move to a second package.

**Source:** The “Code layout” section of the design.

## 2026-12-31: Record the payment, then emit

**Decision:** The trigger records a payment’s position and `paymentKey` in static data, then starts its run. A payment is missed only if n8n crashes between that save and the run being created. A new setting, “Replay from block” (empty by default), makes the next scan start from a given block. This replaces “start a run first, advance the position after” and its claim that no payment is ever missed.

**Reason:** n8n saves static data at emit time, so this is the only order that survives restarts. Replays are safe because every run carries `paymentKey` and the example workflows skip keys already in the Data Table.

**Source:** The static-data entry above.

## 2026-12-31: Look the nonce up at Circle before the first settle

**Decision:** The node saves no nonces. Before the first settle it looks the nonce up at Circle; a known nonce does not run the workflow, and the reply says the signature was already used. If settle times out or errors, the node resends the same signature in the same request; if Circle then reports it used, it runs only when payer, recipient and amount match. The webhook URL stays the x402 `resource`. This replaces saving the nonce in static data before settle.

**Reason:** A saved nonce can be lost or overwritten, and does not show whether a run already started. Known limit: a payer who sends one signature to two workflows at the same instant, with a timeout at the same moment, can get one extra run at the same price.

**Source:** `GET /v1/x402/transfers?nonce=…` (`SearchX402Transfers`) in Circle’s [Gateway Nanopayments API reference](https://developers.circle.com/openapi/gateway-nanopayments.yaml), and [Reconcile nanopayments as a seller](https://developers.circle.com/gateway-nanopayments/howtos/x402-seller-reconciliation), which looks a payment up by nonce. Read on 2026-12-31.

## 2026-12-31: The delivery guarantee and its protections

**Decision:** A payment is missed only if n8n crashes, or fails to create the run, after the payment was recorded. Replay from block recovers it. Deactivation sets a stopped flag that a running scan checks before recording and before handing over each payment. A workflow may hold only one Arc Payment Trigger; this is a documented rule, not a check.

**Reason:** A run can fail to be created without a crash. n8n does not expose a workflow’s nodes to a trigger, so a second trigger cannot be detected through the public interface.

**Source:** `getWorkflow()` returns only ID, name and active flag; `getChildNodes` and `getParentNodes` start from a named node: `node-execution-context.ts` at [2.49.9](https://github.com/n8n-io/n8n/blob/n8n@2.49.9/packages/core/src/execution-engine/node-execution-context/node-execution-context.ts#L97-L170) and [1.123.113](https://github.com/n8n-io/n8n/blob/n8n@1.123.113/packages/core/src/execution-engine/node-execution-context/node-execution-context.ts#L86-L158), and `FunctionsBase` in `n8n-workflow`.

## 2026-12-31: A replay value is applied once

**Decision:** The trigger saves the Replay from block value it has applied, and applies the setting again only when the value changes.

**Reason:** A node cannot clear its own setting, so a value left in place would replay after every restart.

**Source:** Design review of 2026-12-31.

## 2026-12-31: A failed lookup before settle means no settle

**Decision:** Reply `503` with `Retry-After` and tell the payer to retry with the same signature.

**Reason:** Without the lookup the node cannot tell whether the signature was used.

**Source:** Design review of 2026-12-31.

## 2026-12-31: Which Circle statuses mean paid

**Decision:** `received`, `batched`, `confirmed` and `completed` are paid. `failed` and any unknown value are not paid.

**Reason:** Gateway locks the payer’s funds when it accepts an authorization, and a `failed` transfer is never charged. Circle advises waiting for `confirmed` before accounting credit; the node runs on acceptance, as it already does when settle returns success.

**Source:** The status list in the [Gateway Nanopayments API spec](https://developers.circle.com/openapi/gateway-nanopayments.yaml), [How batched settlement works](https://developers.circle.com/gateway-nanopayments/concepts/batched-settlement) and [Reconcile nanopayments as a seller](https://developers.circle.com/gateway-nanopayments/howtos/x402-seller-reconciliation). Read on 2026-12-31.

## 2026-12-31: The credential has an optional WebSocket URL

**Decision:** Empty means the public Arc endpoint, or the custom RPC URL over `ws`/`wss` when one is set.

**Reason:** The trigger needs a WebSocket address, and a custom RPC URL should not be paired with another provider’s socket.

**Source:** Phase 2 build.
