// Seller: a paid API in the x402 style, built on the reusable
// requireVaultPayment middleware. Unpaid requests get HTTP 402 with
// payment terms; the resource is released only after the middleware
// verifies the AgentVault pay event on-chain. No accounts, no API keys.
import express from "express";
import {
  readContract,
  stroopsToXlm,
  explorerTx,
  explorerContract,
  scAddress,
} from "./stellar.js";
import { requireVaultPayment } from "./require-vault-payment.js";
import { buildSnapshot } from "./research-providers.js";

export const PRICE_XLM = process.env.PRICE_XLM || "0.5";
const PRICE_STROOPS = BigInt(Math.round(Number(PRICE_XLM) * 10_000_000));

export function createSeller({ vaultContractId, merchantPublicKey, agentPublicKey }) {
  const app = express();
  app.use(express.json());

  const paywall = requireVaultPayment({
    vaultContractId,
    merchantPublicKey,
    amountStroops: PRICE_STROOPS,
    amountXlm: PRICE_XLM,
    label: "network-brief",
  });

  app.get("/", (req, res) => {
    res.type("html").send(dashboardHtml(vaultContractId));
  });

  app.get("/api/state", async (req, res) => {
    try {
      const [balance, policy] = await Promise.all([
        readContract({ contractId: vaultContractId, method: "balance" }),
        readContract({
          contractId: vaultContractId,
          method: "get_policy",
          args: [scAddress(agentPublicKey)],
        }),
      ]);
      res.json({
        vault: vaultContractId,
        vaultExplorer: explorerContract(vaultContractId),
        merchant: merchantPublicKey,
        agent: agentPublicKey,
        priceXlm: PRICE_XLM,
        vaultBalanceXlm: stroopsToXlm(balance),
        policy: policy
          ? {
              perTxCapXlm: stroopsToXlm(policy.per_tx_cap),
              dailyCapXlm: stroopsToXlm(policy.daily_cap),
              spentTodayXlm: stroopsToXlm(policy.spent_today),
              expiry: new Date(Number(policy.expiry) * 1000).toISOString(),
              paused: policy.paused,
              merchants: policy.merchants,
            }
          : null,
        sales: paywall.sales,
      });
    } catch (e) {
      res.status(500).json({ error: String(e.message || e) });
    }
  });

  const briefHandler = async (req, res) => {
    const brief = await buildSnapshot();
    res.json({
      invoice_id: req.vaultPayment.invoice_id,
      payment: { tx_hash: req.vaultPayment.tx_hash, explorer: explorerTx(req.vaultPayment.tx_hash) },
      brief: { topic: "stellar-network", ...brief },
    });
  };
  app.get("/api/brief", paywall, briefHandler);
  app.post("/api/brief/claim", paywall, briefHandler);

  return app;
}

function dashboardHtml(vaultContractId) {
  return `<!doctype html>
<html><head><meta charset="utf-8"><title>AgentVault — shared task budgets for AI agent teams</title>
<style>body{font-family:ui-monospace,monospace;background:#0b1020;color:#e6e9f5;margin:2rem auto;max-width:860px;padding:0 1rem}h1{font-size:1.4rem}a{color:#7dd3fc}.card{background:#141a33;border:1px solid #26305c;border-radius:10px;padding:1rem;margin:1rem 0}pre{white-space:pre-wrap;word-break:break-all}</style></head>
<body>
<h1>AgentVault</h1>
<p>AgentVault gives a team of autonomous AI agents one shared, on-chain spending budget for each task. Per-agent caps apply per UTC day until expiry or revocation — client code cannot bypass either layer.</p>
<div class="card"><b>Vault contract (testnet):</b> <a href="${explorerContract(vaultContractId)}">${vaultContractId}</a></div>
<div class="card"><b>Live state</b><pre id="state">loading…</pre></div>
<script>
async function load(){const r=await fetch('/api/state');document.getElementById('state').textContent=JSON.stringify(await r.json(),null,2)}
load();setInterval(load,8000);
</script></body></html>`;
}

if (import.meta.url === `file://${process.argv[1]}`) {
  const { loadOrCreateKey } = await import("./stellar.js");
  const vaultContractId = process.env.VAULT_CONTRACT_ID;
  if (!vaultContractId) {
    console.error("Set VAULT_CONTRACT_ID (run npm run demo once to deploy).");
    process.exit(1);
  }
  const merchant = loadOrCreateKey("merchant");
  const agent = loadOrCreateKey("agent");
  const port = Number(process.env.PORT || 4021);
  createSeller({
    vaultContractId,
    merchantPublicKey: merchant.publicKey(),
    agentPublicKey: agent.publicKey(),
  }).listen(port, () => console.log(`Seller listening on http://localhost:${port}`));
}
