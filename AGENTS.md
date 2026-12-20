# AgentVault — run instructions for judges and agents

## One command

```bash
cd app && npm install && npm run demo
```

Expected: `DEMO PASS` plus a fresh `evidence.json` at the repo root with the deployed contract ID and transaction hashes. The demo deploys a fresh vault from the prebuilt `contracts/agent_vault.wasm`, funds throwaway testnet accounts via Friendbot, and proves: (1) a two-agent team procures research from two providers out of ONE shared on-chain task budget (3 XLM budget, 1.3 spent, 1.7 remaining), (2) duplicate purchase blocked (merchant HTTP 409 + contract `Error(Contract, #17)`), (3) shared-budget overflow rejected (`#16`) even inside per-agent caps, (4) session rejections with exact codes (`#8` per-tx, `#10` allowlist, `#9` daily, `#4` revoked), (5) automatic balance reconciliation to the stroop. Rejections are RPC-simulation rejections by the deployed contract — simulation rejects them before submission, so they have no tx hash by design; RPC/network failures abort as a distinct DEMO FAILURE, never as a rejection.

## Requirements

- Node.js 20+, internet access to Stellar testnet (Friendbot, Soroban RPC, Horizon).
- No secrets, no API keys, no mainnet funds. Keys are generated into `app/.keys/` (0600, gitignored).
- Optional env: `SOROBAN_RPC_URL`, `HORIZON_URL`, `PRICE_XLM`, `REUSE_DEPLOYMENT=1` (reuse last deployment instead of fresh deploy), `VAULT_CONTRACT_ID` (for `npm run seller`).

## Tests

```bash
cd contracts/agent_vault && cargo test   # 11 contract unit tests
cd app && npm test                       # app unit + invoice->resource integration tests
```

CI runs the Rust contract tests and Node.js application tests on every push. The prebuilt WASM can be rebuilt locally from source.

## What to verify on-chain

- Contract and tx hashes in `README.md` / `evidence.json` on https://stellar.expert/explorer/testnet (latest contract `CB5UKFDJDJIGU472FLLPJWYTV5QCXGX6FWKXON62DEA6ZLGN7HFTZR2J`).
- The two research purchase txs contain `pay_task` events with topics (agent, merchant) and data {amount, memo, task_id, task_spent, task_remaining, spent_today} — task_spent ends at 1.3 XLM, task_remaining at 1.7 XLM.
- Vault balance after the demo run: 94.7 XLM (100 deposit − 1.3 research − 4 daily-cap fills); merchant inflows reconcile to the stroop in `evidence.json`.
