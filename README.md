# AgentVault — shared on-chain task budgets for AI agent teams on Stellar

**Built for Stellar Hacks: Full Orbit (DoraHacks), December 2026. Stellar testnet, no real funds.**

**AgentVault gives a team of autonomous AI agents one shared, on-chain spending budget for each task.**

AI agents are getting wallets, and agent *teams* are getting budgets. The usual setup gives every agent its own allowance in client code — so the owner cannot answer the simplest question: "what did this task cost in total, and how much is left?" Client-side limits can also be bypassed by whoever holds an agent's key.

AgentVault moves both answers into a Soroban contract. The owner funds a **task** with one total budget and registers the agents allowed to spend against it. Every `pay_task` call draws down the same shared remaining budget, enforced on-chain across all agents, and emits a receipt with the team's running task total. Per-agent session policy still applies on top: a per-transaction cap, a daily cap **per UTC day until expiry or revocation**, an expiry, and a merchant allowlist. The owner can pause or revoke any session, or close the task, instantly. A stolen agent key is worth at most the daily cap per UTC day until expiry or revocation. Every task payment is subject to both the shared task budget and the agent's session policy. Standalone session payments are governed separately.

## What runs today (verified on testnet)

- **Soroban vault contract** (`contracts/agent_vault`): deposit/withdraw, agent session policies, **shared task budgets** (`create_task` / `pay_task` / `close_task` / `task_remaining`), duplicate-invoice rejection on-chain, pause/revoke, receipt events. 11 unit tests pass (`cargo test`).
- **Autonomous research procurement** (`app/src/research-agent.js`): a two-agent team (scout + analyst) answers one research question by buying complementary data products from two providers, paying from the one shared task budget, and combining them into a final report with per-purchase cost, total, and remaining budget.
- **Two research providers** (`app/src/research-providers.js`): Snapshot Co (0.5 XLM, live network snapshot) and FeeScope (0.8 XLM, fee/capacity analytics over recent ledgers) — different outputs, different merchant accounts, both gated by the same middleware.
- **Reusable merchant middleware** (`app/src/require-vault-payment.js`): `requireVaultPayment` turns any Express route into an x402-style paid resource — 402 challenge with a single-claim invoice, on-chain `pay`/`pay_task` event verification via Soroban RPC `getEvents`, replay protection. The standalone seller and both research providers use it unchanged.
- **One-command demo** (`app/src/demo.js`): bootstraps keys, Friendbot funding, fresh contract deployment, two agent sessions, a 3 XLM shared task budget, the research procurement, duplicate/shared-budget/session rejections with exact error codes asserted, and automatic balance reconciliation to the stroop — then writes `evidence.json`.

### On-chain evidence (Stellar testnet, latest run 2026-12-20)

| Artifact | Value |
| --- | --- |
| AgentVault contract | [`CB5UKFDJDJIGU472FLLPJWYTV5QCXGX6FWKXON62DEA6ZLGN7HFTZR2J`](https://stellar.expert/explorer/testnet/contract/CB5UKFDJDJIGU472FLLPJWYTV5QCXGX6FWKXON62DEA6ZLGN7HFTZR2J) |
| Native XLM SAC | `CDLZFC3SYJYDZT7K67VZ75HPJVIEUVNIXF47ZG2FB2RMQQVU2HHGCYSC` |
| WASM upload tx | [`34dc904e…b6e42`](https://stellar.expert/explorer/testnet/tx/34dc904e11ec6d0c6add34d1649ed6755cfe4b15afbad1507e56c44df82b6e42) |
| Contract create tx | [`2d36d64e…2826b`](https://stellar.expert/explorer/testnet/tx/2d36d64e5d5a819c4c3fca6c4daca0873aa7d737c1f7dfa83af66b757602826b) |
| Deposit 100 XLM | [`d3c90020…54cd4`](https://stellar.expert/explorer/testnet/tx/d3c9002041cf56503832faff73de07a6f03cacf645804465ad5bba1676d54cd4) |
| Create shared task (3 XLM, scout+analyst) | [`ccc682eb…55e00`](https://stellar.expert/explorer/testnet/tx/ccc682eb1f67d360eda37787490bb836ed42b9ee5e85221d43b210c4c5355e00) |
| Scout buys snapshot (0.5 XLM, task) | [`e4e8addb…33c0e`](https://stellar.expert/explorer/testnet/tx/e4e8addb6a09ed09a5b409de70e1623ada5a7406569deef4eabfac4013733c0e) |
| Analyst buys fee analytics (0.8 XLM, task) | [`9ccf45d3…6cb4c`](https://stellar.expert/explorer/testnet/tx/9ccf45d31bb152088d8d4d556b11d419114a05875b5691220b86ea3e3fd6cb4c) |
| Daily-cap fill payments | [`2b006a2f…d3880`](https://stellar.expert/explorer/testnet/tx/2b006a2f55323238815abce3407cd2d59e6aa6f00555aab0b20ccfb9875d3880), [`46f75642…9191d`](https://stellar.expert/explorer/testnet/tx/46f756422e5a29a02c146174eb8c714fedac4113fce7d942c27bc9712879191d) |
| Revoke scout tx | [`27ff1b60…eb29f`](https://stellar.expert/explorer/testnet/tx/27ff1b60d638cae0fbd5c695b0ea5796c92d9c8fdca98970dbb91bde9eaeb29f) |

Research outcome in that run: task spent **1.3 / 3 XLM, 1.7 XLM remaining**; final report answered *"Is Stellar testnet congested right now?"* with live Horizon data (latest ledger 6353806, fee p50 9994 stroops, p99 30903542 stroops). Final vault balance **94.7 XLM**, reconciled to the stroop: vault outflow 5.3 XLM = Snapshot Co inflow 4.5 + FeeScope inflow 0.8.

Rejections are **RPC-simulation rejections by the deployed contract**: the Soroban RPC simulation returns the contract error before submission, so rejected payments never reach the ledger and have no tx hash by design — the asserted error codes are the receipt. The demo asserts each code exactly, and treats RPC/network failures as a distinct demo failure, never as a rejection:

- duplicate invoice memo under the same task → `Error(Contract, #17)` (plus merchant HTTP 409 on re-claim)
- payment beyond the shared remaining task budget → `#16`
- over per-tx cap → `#8` · non-allowlisted merchant → `#10` · over daily cap → `#9` · revoked agent → `#4`

Full machine-readable evidence: [`evidence.json`](./evidence.json). WASM sha256: `aadf18f0bd728ff5fb6cc623278011d037bd2acb9bbdea3fad3218b143cda4b6` (prebuilt at `contracts/agent_vault.wasm`; the prebuilt WASM can be rebuilt locally from source).

Demo policy used above: per-tx cap 2 XLM, daily cap 5 XLM per UTC day, merchant allowlist = [Snapshot Co, FeeScope], 7-day expiry; task budget 3 XLM shared by scout+analyst.

## How to run

Prerequisites: Node.js 20+. No Rust needed for the demo (prebuilt WASM included); no API keys; testnet only.

```bash
cd app
npm install
npm run demo
```

That single command: generates throwaway testnet keys in `app/.keys/` (0600, gitignored), funds them via Friendbot, deploys a fresh vault from the committed WASM, deposits 100 testnet XLM, registers two agent sessions, creates the shared task budget, starts the research marketplace, runs the two-agent procurement, proves the rejections above, revokes the scout, reconciles balances, and writes `evidence.json`. Expect `DEMO PASS` in about a minute.

Tests (also run in GitHub Actions on every push):

```bash
cd contracts/agent_vault && cargo test   # 11 contract unit tests
cd app && npm test                       # app unit + invoice->resource integration tests
```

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
                   │ AgentVault  │        per-tx cap · daily cap/UTC day · expiry · allowlist
Owner ─create_task▶│  (Soroban)  │        ONE shared budget for the whole agent team
Scout ──pay_task─▶ │             │──transfer──▶ Snapshot Co (0.5 XLM)
Analyst ─pay_task▶ │             │──transfer──▶ FeeScope    (0.8 XLM)
                   └─────────────┘
                          │ PayTask event (agent, merchant, amount, memo, task_spent, task_remaining)
Provider ──402 challenge──▶ Agent ──pay tx hash──▶ requireVaultPayment verifies event via RPC ──▶ resource
```

- `pay_task` checks, in order: task exists → not closed → not expired → agent is on the task → merchant allowed by the task → invoice memo not already paid under this task → amount fits the **shared remaining budget** → the agent's own session policy (paused/expiry/per-tx cap/allowlist/daily cap per UTC day) → SAC transfer → task + daily counters update → `PayTask` event with the team's running total and remaining budget.
- `pay` (plain session payment) enforces the same session policy without a task.
- Merchants never trust the client's claim: `requireVaultPayment` re-reads the transaction's `pay`/`pay_task` event from Soroban RPC and matches contract, merchant, amount, and invoice memo before delivering. Each invoice can be claimed once, and the contract additionally rejects a second task payment with the same memo.
- Amounts are i128 stroops end-to-end; the demo prices in native XLM via the SAC so no trustlines are needed.

## Honest scope

- This is a hackathon build, **not audited**. Do not use with real funds.
- The paid resources are live Horizon data products (network snapshot; fee/capacity analytics) — real data, deliberately simple content; the product is the shared-budget + policy layer and the merchant middleware, not the data itself.
- Daily-cap buckets reset on UTC day boundaries (ledger timestamp / 86400); the cap applies per UTC day until expiry or revocation.
- The 402 flow follows the x402 shape (challenge → pay → retry with proof) and is labeled **x402-style**: it settles through the vault contract rather than a facilitator and is not wire-compatible with `@x402/stellar` facilitators today. MPP/x402 facilitator compatibility is the obvious next step, along with USDC pricing and session-key delegation.
- Duplicate-invoice memos are stored per task on-chain (a Vec in the task record) — right for task-scale invoice counts, not a global invoice registry.
- Testnet state resets periodically; rerun `npm run demo` to regenerate fresh evidence.

## Layout

```
contracts/agent_vault/      Soroban contract (Rust) + 11 unit tests
contracts/agent_vault.wasm  prebuilt WASM used by the demo
app/src/stellar.js          testnet helpers: keys, deploy, invoke, event verification, error classification
app/src/require-vault-payment.js  reusable merchant middleware (402 + on-chain verify)
app/src/research-providers.js     Snapshot Co + FeeScope marketplace (two merchants, one middleware)
app/src/research-agent.js         two-agent autonomous research procurement
app/src/seller.js           standalone paid API + dashboard (same middleware)
app/src/agent.js            buyer agents (pay / pay_task)
app/src/demo.js             one-command end-to-end proof with reconciliation
app/test/                   unit + invoice->resource integration tests
.github/workflows/ci.yml    CI runs the Rust contract tests and Node.js application tests on every push. The prebuilt WASM can be rebuilt locally from source.
evidence.json               latest verified testnet run
docs/index.html             live testnet explorer (GitHub Pages)
docs/demo-video.mp4         90-second demo walkthrough
```

## License

MIT
