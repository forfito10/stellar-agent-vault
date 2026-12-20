// Two independent research providers selling different outputs, both
// gated by the same requireVaultPayment middleware (second-merchant proof
// that the component is reusable, not seller-specific glue).
//
// Provider A "Snapshot Co" (0.5 XLM): live network snapshot — latest
//   ledger, base fee, fee p50/p99. Answers "what is the network doing now?"
// Provider B "FeeScope" (0.8 XLM): fee & capacity analytics over recent
//   ledgers — fee distribution detail, tx volume trend, capacity usage.
//   Answers "is the network congesting, and what will inclusion cost?"
import express from "express";
import { explorerContract, explorerTx, horizon, readContract, scAddress, stroopsToXlm } from "./stellar.js";
import { requireVaultPayment } from "./require-vault-payment.js";

export const PROVIDER_A_PRICE_XLM = "0.5";
export const PROVIDER_B_PRICE_XLM = "0.8";
const toStroops = (xlm) => BigInt(Math.round(Number(xlm) * 10_000_000));

export async function buildSnapshot() {
  const ledgers = await horizon.ledgers().order("desc").limit(1).call();
  const latest = ledgers.records[0];
  const feeStats = await horizon.feeStats();
  return {
    provider: "snapshot-co",
    product: "network-snapshot",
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

export async function buildFeeAnalytics() {
  const [ledgers, feeStats] = await Promise.all([
    horizon.ledgers().order("desc").limit(10).call(),
    horizon.feeStats(),
  ]);
  const recs = ledgers.records;
  const txCounts = recs.map((r) => r.successful_transaction_count + r.failed_transaction_count);
  const avgTx = txCounts.reduce((a, b) => a + b, 0) / txCounts.length;
  const capacity = recs.map((r) => Number(r.capacity_usage || 0));
  const avgCapacity = capacity.reduce((a, b) => a + b, 0) / capacity.length;
  const p50 = Number(feeStats.fee_charged.p50);
  const p99 = Number(feeStats.fee_charged.p99);
  return {
    provider: "feescope",
    product: "fee-capacity-analytics",
    generated_at: new Date().toISOString(),
    network: "stellar:testnet",
    window_ledgers: recs.length,
    latest_ledger: recs[0].sequence,
    fee_charged: feeStats.fee_charged,
    fee_bid: feeStats.fee_bid,
    avg_tx_per_ledger: Math.round(avgTx * 100) / 100,
    avg_capacity_usage: Math.round(avgCapacity * 10000) / 10000,
    congestion_signal: p99 > p50 * 10 ? "tail-fee-spike" : "calm",
    inclusion_guidance:
      p99 > p50 * 10
        ? "p99 fee is >10x p50: budget surge fees for time-sensitive txs"
        : "p99 fee is close to p50: base-fee inclusion is reliable right now",
    note: "Live Horizon data over the last 10 ledgers, fetched after on-chain payment verification.",
  };
}

/**
 * Research marketplace: catalog + two paid providers + task state.
 * merchantA/merchantB are distinct Stellar accounts; each provider's
 * payments settle to its own merchant via the shared task budget.
 */
export function createResearchMarketplace({ vaultContractId, merchantA, merchantB, taskId = 1, agentPublicKeys = [] }) {
  const app = express();
  app.use(express.json());

  const payA = requireVaultPayment({
    vaultContractId,
    merchantPublicKey: merchantA,
    amountStroops: toStroops(PROVIDER_A_PRICE_XLM),
    amountXlm: PROVIDER_A_PRICE_XLM,
    label: "network-snapshot",
  });
  const payB = requireVaultPayment({
    vaultContractId,
    merchantPublicKey: merchantB,
    amountStroops: toStroops(PROVIDER_B_PRICE_XLM),
    amountXlm: PROVIDER_B_PRICE_XLM,
    label: "fee-capacity-analytics",
  });

  app.get("/catalog", (req, res) => {
    res.json({
      task_id: taskId,
      vault_contract: vaultContractId,
      providers: [
        {
          id: "snapshot-co",
          merchant: merchantA,
          price_xlm: PROVIDER_A_PRICE_XLM,
          product: "network-snapshot",
          covers: ["latest_ledger", "base_fee", "fee_p50", "fee_p99"],
          challenge: "GET /provider-a/snapshot",
          claim: "POST /provider-a/snapshot/claim",
        },
        {
          id: "feescope",
          merchant: merchantB,
          price_xlm: PROVIDER_B_PRICE_XLM,
          product: "fee-capacity-analytics",
          covers: ["fee_distribution", "tx_volume_trend", "capacity_usage", "congestion_signal", "inclusion_guidance"],
          challenge: "GET /provider-b/analytics",
          claim: "POST /provider-b/analytics/claim",
        },
      ],
    });
  });

  const snapshotHandler = async (req, res) => {
    const snapshot = await buildSnapshot();
    res.json({
      invoice_id: req.vaultPayment.invoice_id,
      payment: { tx_hash: req.vaultPayment.tx_hash, explorer: explorerTx(req.vaultPayment.tx_hash), event: req.vaultPayment.verdict.event },
      resource: snapshot,
    });
  };
  app.get("/provider-a/snapshot", payA, snapshotHandler);
  app.post("/provider-a/snapshot/claim", payA, snapshotHandler);

  const analyticsHandler = async (req, res) => {
    const analytics = await buildFeeAnalytics();
    res.json({
      invoice_id: req.vaultPayment.invoice_id,
      payment: { tx_hash: req.vaultPayment.tx_hash, explorer: explorerTx(req.vaultPayment.tx_hash), event: req.vaultPayment.verdict.event },
      resource: analytics,
    });
  };
  app.get("/provider-b/analytics", payB, analyticsHandler);
  app.post("/provider-b/analytics/claim", payB, analyticsHandler);

  app.get("/api/state", async (req, res) => {
    try {
      const [balance, task, remaining] = await Promise.all([
        readContract({ contractId: vaultContractId, method: "balance" }),
        readContract({ contractId: vaultContractId, method: "get_task", args: [(await import("./stellar.js")).scU64(taskId)] }),
        readContract({ contractId: vaultContractId, method: "task_remaining", args: [(await import("./stellar.js")).scU64(taskId)] }),
      ]);
      const policies = {};
      for (const pk of agentPublicKeys) {
        const p = await readContract({ contractId: vaultContractId, method: "get_policy", args: [scAddress(pk)] });
        policies[pk] = p
          ? { perTxCapXlm: stroopsToXlm(p.per_tx_cap), dailyCapXlm: stroopsToXlm(p.daily_cap), spentTodayXlm: stroopsToXlm(p.spent_today), paused: p.paused }
          : null;
      }
      res.json({
        vault: vaultContractId,
        vaultExplorer: explorerContract(vaultContractId),
        vaultBalanceXlm: stroopsToXlm(balance),
        task: task
          ? {
              task_id: taskId,
              budgetXlm: stroopsToXlm(task.budget),
              spentXlm: stroopsToXlm(task.spent),
              remainingXlm: stroopsToXlm(remaining),
              closed: task.closed,
              agents: task.agents,
              merchants: task.merchants,
              paid_memos: task.paid_memos,
            }
          : null,
        policies,
        sales: { providerA: payA.sales, providerB: payB.sales },
      });
    } catch (e) {
      res.status(500).json({ error: String(e.message || e) });
    }
  });

  app.get("/", (req, res) => {
    res.type("html").send(`<!doctype html><html><head><meta charset="utf-8"><title>AgentVault research marketplace</title><style>body{font-family:ui-monospace,monospace;background:#0b1020;color:#e6e9f5;margin:2rem auto;max-width:860px;padding:0 1rem}a{color:#7dd3fc}.card{background:#141a33;border:1px solid #26305c;border-radius:10px;padding:1rem;margin:1rem 0}pre{white-space:pre-wrap;word-break:break-all}</style></head><body><h1>AgentVault — shared task budgets for agent teams</h1><p>AgentVault gives a team of autonomous AI agents one shared, on-chain spending budget for each task. Two research providers sell different outputs; agents pay from the same task budget through the vault.</p><div class="card"><b>Vault:</b> <a href="${explorerContract(vaultContractId)}">${vaultContractId}</a></div><div class="card"><b>Live task state</b><pre id="s">loading…</pre></div><script>async function l(){const r=await fetch('/api/state');document.getElementById('s').textContent=JSON.stringify(await r.json(),null,2)}l();setInterval(l,8000)</script></body></html>`);
  });

  return app;
}
