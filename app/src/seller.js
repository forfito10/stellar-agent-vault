// Seller: a paid API in the x402 style. Unpaid requests get HTTP 402 with
// payment terms; the resource is released only after the seller verifies
// the AgentVault `pay` event on-chain. No accounts, no API keys.
import express from "express";
import crypto from "node:crypto";
import {
  horizon,
  readContract,
  verifyPaymentTx,
  stroopsToXlm,
  explorerTx,
  explorerContract,
} from "./stellar.js";

export const PRICE_XLM = process.env.PRICE_XLM || "0.5";
const PRICE_STROOPS = BigInt(Math.round(Number(PRICE_XLM) * 10_000_000));

export function createSeller({ vaultContractId, merchantPublicKey, agentPublicKey }) {
  const app = express();
  app.use(express.json());
  const invoices = new Map(); // invoice_id -> {topic, amount, memo, claimed}
  const sales = [];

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
          args: [(await import("./stellar.js")).scAddress(agentPublicKey)],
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
        sales,
      });
    } catch (e) {
      res.status(500).json({ error: String(e.message || e) });
    }
  });

  // The paid resource: a live Stellar network snapshot brief.
  app.get("/api/brief", (req, res) => {
    const topic = String(req.query.topic || "stellar-network");
    const invoiceId = `inv-${crypto.randomBytes(4).toString("hex")}`;
    invoices.set(invoiceId, { topic, claimed: false, createdAt: Date.now() });
    res.status(402).json({
      error: "payment_required",
      payment: {
        scheme: "agent-vault",
        network: "stellar:testnet",
        vault_contract: vaultContractId,
        merchant: merchantPublicKey,
        amount_xlm: PRICE_XLM,
        amount_stroops: PRICE_STROOPS.toString(),
        invoice_id: invoiceId,
        memo: invoiceId,
        claim: "POST /api/brief/claim {invoice_id, tx_hash}",
      },
    });
  });

  app.post("/api/brief/claim", async (req, res) => {
    const { invoice_id, tx_hash } = req.body || {};
    const invoice = invoices.get(invoice_id);
    if (!invoice) return res.status(404).json({ error: "unknown_invoice" });
    if (invoice.claimed) return res.status(409).json({ error: "invoice_already_claimed" });
    if (!tx_hash) return res.status(400).json({ error: "tx_hash_required" });

    const verdict = await verifyPaymentTx({
      txHash: tx_hash,
      contractId: vaultContractId,
      merchant: merchantPublicKey,
      amountStroops: PRICE_STROOPS,
      memo: invoice_id,
    });
    if (!verdict.ok) {
      return res.status(402).json({ error: "payment_not_verified", reason: verdict.reason });
    }
    invoice.claimed = true;
    const brief = await buildBrief(invoice.topic);
    sales.push({
      invoice_id,
      tx_hash,
      explorer: explorerTx(tx_hash),
      ledger: verdict.ledger,
      at: new Date().toISOString(),
    });
    res.json({ invoice_id, payment: { tx_hash, explorer: explorerTx(tx_hash) }, brief });
  });

  return app;
}

async function buildBrief(topic) {
  const ledgers = await horizon.ledgers().order("desc").limit(1).call();
  const latest = ledgers.records[0];
  const feeStats = await horizon.feeStats();
  return {
    topic,
    generated_at: new Date().toISOString(),
    network: "stellar:testnet",
    latest_ledger: latest.sequence,
    ledger_closed_at: latest.closed_at,
    base_fee_stroops: latest.base_fee_in_stroops,
    base_reserve_xlm: latest.base_reserve_in_xlm,
    capacity_usage: latest.capacity_usage,
    fee_charged_p50_stroops: feeStats.fee_charged.p50,
    fee_charged_p99_stroops: feeStats.fee_charged.p99,
    note: "Live Horizon data, fetched after on-chain payment verification.",
  };
}

function dashboardHtml(vaultContractId) {
  return `<!doctype html>
<html><head><meta charset="utf-8"><title>AgentVault — on-chain spending policy for AI agents</title>
<style>body{font-family:ui-monospace,monospace;background:#0b1020;color:#e6e9f5;margin:2rem auto;max-width:860px;padding:0 1rem}h1{font-size:1.4rem}a{color:#7dd3fc}.card{background:#141a33;border:1px solid #26305c;border-radius:10px;padding:1rem;margin:1rem 0}pre{white-space:pre-wrap;word-break:break-all}button{background:#2563eb;color:#fff;border:0;padding:.6rem 1rem;border-radius:8px;cursor:pointer}</style></head>
<body>
<h1>AgentVault</h1>
<p>On-chain spending policy for AI agents on Stellar. The vault contract enforces per-tx caps, daily caps, merchant allowlists, expiry and revocation — client code cannot bypass it.</p>
<div class="card"><b>Vault contract (testnet):</b> <a href="${explorerContract(vaultContractId)}">${vaultContractId}</a></div>
<div class="card"><button onclick="buy()">Buy a network brief (agent pays via vault)</button><pre id="out">…</pre></div>
<div class="card"><b>Live state</b><pre id="state">loading…</pre></div>
<script>
async function load(){const r=await fetch('/api/state');document.getElementById('state').textContent=JSON.stringify(await r.json(),null,2)}
async function buy(){document.getElementById('out').textContent='The autonomous agent runs from the CLI: npm run demo (this page is read-only for judges).';}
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
