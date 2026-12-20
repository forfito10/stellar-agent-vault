# AgentVault — on-chain spending policy for AI agents on Stellar

**Built for Stellar Hacks: Full Orbit (DoraHacks), December 2026. Stellar testnet, no real funds.**

AI agents are getting wallets. The open question is who stops an agent — buggy, prompt-injected, or key-compromised — from draining them. Most agent-payment stacks put spend limits in client code. Client code can be bypassed by whoever holds the agent's key.

AgentVault moves the limit into a Soroban contract. The vault holds the funds; the owner registers agent sessions with a **per-transaction cap, a daily cap, an expiry, and a merchant allowlist**; the agent can only pay through the contract's `pay` function, which enforces the policy on-chain and emits a receipt event. The owner can pause or revoke a session instantly. A stolen agent key is worth at most one day's cap, to allowlisted merchants only, until expiry.

## What runs today (verified on testnet)

- **Soroban vault contract** (`contracts/agent_vault`): deposit/withdraw, agent session policies, policy-enforced `pay`, pause/revoke, receipt events. 8 unit tests pass (`cargo test`).
- **Paid API seller** (`app/src/seller.js`): x402-style flow — unpaid requests get `HTTP 402` with payment terms; the resource (a live Stellar network snapshot from Horizon) is released only after the seller verifies the vault's `pay` event on-chain via Soroban RPC `getEvents`. Invoices are single-claim (replay-protected).
- **Buyer agent** (`app/src/agent.js`): reads the 402 challenge, pays through its vault session, claims the resource. The agent holds no spendable balance of its own.
- **One-command demo** (`app/src/demo.js`): bootstraps keys, Friendbot funding, contract deployment, policy setup, a real purchase, and four policy rejections — then writes `evidence.json`.

### On-chain evidence (Stellar testnet)

| Artifact | Value |
| --- | --- |
| AgentVault contract | [`CAX3CX2CTBFUOMLT77BNXTJ5VGZZ46XX3G3JSBJFVMUJFKHOXT663FXB`](https://stellar.expert/explorer/testnet/contract/CAX3CX2CTBFUOMLT77BNXTJ5VGZZ46XX3G3JSBJFVMUJFKHOXT663FXB) |
| Native XLM SAC | `CDLZFC3SYJYDZT7K67VZ75HPJVIEUVNIXF47ZG2FB2RMQQVU2HHGCYSC` |
| WASM upload tx | [`87cee1c4…ec11e`](https://stellar.expert/explorer/testnet/tx/87cee1c447f09eb9af702ca4e188f2e0c013b978b0de52511ae234fc0e5ec11e) |
| Contract create tx | [`e7b7dc60…16730`](https://stellar.expert/explorer/testnet/tx/e7b7dc60acd4fe23230b98e24d5cea499504db5e2f4f0377ca9f5590ff516730) |
| Deposit 100 XLM | [`0ad01477…c62a9`](https://stellar.expert/explorer/testnet/tx/0ad01477720348ad917c18848134da01e2d869e38cd73e093fc2c0712f8c62a9) |
| Agent purchase (0.5 XLM brief) | [`64bbb125…e3963`](https://stellar.expert/explorer/testnet/tx/64bbb12598647fda63fbe8c1eb866176962f9e4101a919b4b4e8acfb538e3963) |
| Daily-cap fill payments | [`eb6bdc91…375fa`](https://stellar.expert/explorer/testnet/tx/eb6bdc91b51408cb14c6b6d866963fc8fe54aa8b022a2998c432067e693375fa), [`2e474f3c…8c5b0b`](https://stellar.expert/explorer/testnet/tx/2e474f3cd378438a9ba3a1f0d3dc3be44d1b525a89253e61a9818c5b0b) |
| Revoke tx | [`ef44f7ad…ecdf`](https://stellar.expert/explorer/testnet/tx/ef44f7ad039e0828b77f803cb86a655bf400e04602054a32953ab55ed00aecdf) |

Policy rejections surface as contract errors (the RPC simulation rejects them before submission, so there is no tx hash — the error codes are the receipt): over per-tx cap → `Error(Contract, #8)`, non-allowlisted merchant → `#10`, over daily cap → `#9`, revoked agent → `#4`. Full machine-readable evidence: [`evidence.json`](./evidence.json). WASM sha256: `6828afd4da0f20b43ca4faef26596b1092e9b6c4bac09cebf069b3082c50a9f1` (prebuilt at `contracts/agent_vault.wasm`, rebuildable from source).

Demo policy used above: per-tx cap 2 XLM, daily cap 5 XLM, merchant allowlist = [demo merchant], 7-day expiry. Final vault balance 95.5 XLM = 100 − 0.5 (brief) − 2 − 2 (daily-cap fills).

## How to run

Prerequisites: Node.js 20+. No Rust needed for the demo (prebuilt WASM included); no API keys; testnet only.

```bash
cd app
npm install
npm run demo
```

That single command: generates throwaway testnet keys in `app/.keys/` (0600, gitignored), funds them via Friendbot, deploys the vault, deposits 100 testnet XLM, registers the agent policy, starts the seller, buys a brief, proves the four rejections, revokes the agent, and writes `evidence.json`. Expect `DEMO PASS` in about a minute.

Run the seller standalone afterwards (dashboard at `/`, live state at `/api/state`):

```bash
VAULT_CONTRACT_ID=<from evidence.json> npm run seller   # http://localhost:4021
```

Rebuild the contract from source (optional):

```bash
cd contracts/agent_vault
cargo test
cargo build --target wasm32v1-none --release
cp target/wasm32v1-none/release/agent_vault.wasm ../agent_vault.wasm
```

## How it works

```
Owner ──deposit──▶ ┌─────────────┐ ◀──set_agent(policy)── Owner
                   │ AgentVault  │        per-tx cap · daily cap · expiry · allowlist
Agent ──pay()────▶ │  (Soroban)  │──transfer──▶ Merchant
                   └─────────────┘
                          │ Pay event (agent, merchant, amount, memo, spent_today)
Seller API ──402 challenge──▶ Agent ──pay tx hash──▶ Seller verifies event via RPC getEvents ──▶ resource
```

- `pay` checks, in order: agent exists → not paused → not expired → amount ≤ per-tx cap → merchant allowlisted (empty allowlist = any merchant) → daily counter (UTC day bucket) + amount ≤ daily cap → SAC transfer → counter update → `Pay` event.
- The seller never trusts the client's claim: it re-reads the transaction and its `Pay` event from Soroban RPC and matches contract, merchant, amount, and invoice memo before delivering. Each invoice can be claimed once.
- Amounts are i128 stroops end-to-end; the demo prices in native XLM via the SAC so no trustlines are needed.

## Honest scope

- This is a hackathon build, **not audited**. Do not use with real funds.
- The paid resource is a live Horizon network snapshot — real data, deliberately simple content; the product is the policy layer, not the brief.
- Daily-cap buckets reset on UTC day boundaries (ledger timestamp / 86400).
- The 402 flow follows the x402 shape (challenge → pay → retry with proof) but settles through the vault contract rather than a facilitator; it is not wire-compatible with `@x402/stellar` facilitators today. MPP/x402 facilitator compatibility is the obvious next step, along with USDC pricing and session-key delegation.
- Testnet state resets periodically; rerun `npm run demo` to regenerate fresh evidence.

## Layout

```
contracts/agent_vault/   Soroban contract (Rust) + unit tests
contracts/agent_vault.wasm  prebuilt WASM used by the demo
app/src/stellar.js       testnet helpers: keys, deploy, invoke, event verification
app/src/seller.js        paid API + dashboard
app/src/agent.js         buyer agent
app/src/demo.js          one-command end-to-end proof
evidence.json            latest verified testnet run
```

## License

MIT
