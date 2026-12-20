# AgentVault — run instructions for judges and agents

## One command

```bash
cd app && npm install && npm run demo
```

Expected: `DEMO PASS` plus a fresh `evidence.json` at the repo root with the deployed contract ID and transaction hashes. The demo deploys a fresh vault from the prebuilt `contracts/agent_vault.wasm`, funds throwaway testnet accounts via Friendbot, and proves: (1) a paid-API purchase settled through the vault, (2) over-per-tx-cap rejection, (3) non-allowlisted-merchant rejection, (4) daily-cap rejection, (5) post-revoke rejection. Rejections appear as `Error(Contract, #8/#10/#9/#4)` — simulation rejects them before submission, so they have no tx hash by design.

## Requirements

- Node.js 20+, internet access to Stellar testnet (Friendbot, Soroban RPC, Horizon).
- No secrets, no API keys, no mainnet funds. Keys are generated into `app/.keys/` (0600, gitignored).
- Optional env: `SOROBAN_RPC_URL`, `HORIZON_URL`, `PRICE_XLM`, `FRESH_DEPLOY=1` (force redeploy), `VAULT_CONTRACT_ID` (for `npm run seller`).

## Tests

```bash
cd contracts/agent_vault && cargo test   # 8 contract unit tests
cd app && npm test                       # app unit tests
```

## What to verify on-chain

- Contract and tx hashes in `README.md` / `evidence.json` on https://stellar.expert/explorer/testnet
- The purchase tx contains a `pay` contract event from the vault with topics (agent, merchant) and data {amount, memo, spent_today}.
- Vault balance after the demo run: 95.5 XLM (100 deposit − 0.5 brief − 2 − 2 daily-cap fills).
