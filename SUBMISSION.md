# DoraHacks submission draft — Stellar Hacks: Full Orbit

**Title:** AgentVault — shared on-chain task budgets for AI agent teams on Stellar

**Tagline:** AgentVault gives a team of autonomous AI agents one shared, on-chain spending budget for each task.

**Description:**

AI agents are getting wallets, and agent teams are getting budgets. The usual setup gives every agent its own allowance in client code — so the owner cannot answer "what did this task cost in total, and how much is left?", and whoever holds an agent's key can bypass the limit.

AgentVault is a Soroban vault that holds funds and enforces spending on-chain at two layers. The owner funds a **task** with one total budget and registers the agents allowed to spend against it; every `pay_task` draws down the same shared remaining budget across all agents, with a receipt event carrying the team's running total. Every task payment is subject to both the shared task budget and the agent's session policy. Standalone session payments are governed separately. Per-agent session policy: per-transaction cap, daily cap per UTC day until expiry or revocation, expiry, merchant allowlist, pause/revoke. Duplicate invoice memos are rejected on-chain, so a task cannot pay the same invoice twice.

The demo is an autonomous research procurement: a two-agent team (scout + analyst) answers one research question by buying complementary data products from two providers — Snapshot Co (live network snapshot, 0.5 XLM) and FeeScope (fee/capacity analytics, 0.8 XLM) — paying from the one shared 3 XLM task budget (1.3 spent, 1.7 remaining) and combining the outputs into a final report with per-purchase cost, total, and remaining budget. Both providers are gated by the same reusable `requireVaultPayment` middleware: x402-style 402 challenge, single-claim invoice, on-chain pay-event verification via Soroban RPC before the resource is released.

Everything is proven on Stellar testnet with one command (`cd app && npm install && npm run demo`): fresh deployment, deposit, two agent sessions, shared task creation, the two research purchases, and rejections with exact codes asserted — duplicate invoice (`Error(Contract, #17)`, plus merchant HTTP 409), shared-budget overflow (`#16`), over per-tx cap (`#8`), non-allowlisted merchant (`#10`), over daily cap (`#9`), post-revoke (`#4`) — finishing with automatic balance reconciliation to the stroop. Rejections are RPC-simulation rejections by the deployed contract (no tx hash by design). CI runs the Rust contract tests (11 tests) and Node.js application tests on every push. The prebuilt WASM can be rebuilt locally from source.

**Repo:** https://github.com/forfito10/stellar-agent-vault
**Live explorer:** https://forfito10.github.io/stellar-agent-vault/
**Demo video (90s):** https://forfito10.github.io/stellar-agent-vault/demo-video.mp4
**Contract (testnet):** CB5UKFDJDJIGU472FLLPJWYTV5QCXGX6FWKXON62DEA6ZLGN7HFTZR2J
**Scout purchase tx:** https://stellar.expert/explorer/testnet/tx/e4e8addb6a09ed09a5b409de70e1623ada5a7406569deef4eabfac4013733c0e
**Analyst purchase tx:** https://stellar.expert/explorer/testnet/tx/9ccf45d31bb152088d8d4d556b11d419114a05875b5691220b86ea3e3fd6cb4c

**Honest scope:** hackathon build, not audited, testnet only. Paid resources are live Horizon data products (real data, simple content) — the product is the shared-budget/policy layer and merchant middleware. The 402 flow is x402-style (challenge → pay → retry with proof) but settles through the vault rather than a facilitator; facilitator compatibility and USDC pricing are next steps.

**Tech:** Soroban (Rust, soroban-sdk 25), native XLM SAC, Node.js + @stellar/stellar-sdk 17, Soroban RPC getEvents verification, Horizon, GitHub Actions CI.

**Team:** solo (KingRadum / forfito10).
