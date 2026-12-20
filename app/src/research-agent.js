// Autonomous research procurement: a two-agent team answers one research
// question by buying complementary data products from two providers,
// paying from ONE shared on-chain task budget.
//
// Choice logic (deterministic, documented): the question needs
// [latest_ledger, fee_p50, fee_p99, fee_distribution, congestion_signal,
// inclusion_guidance]. The scout agent buys the cheapest product covering
// the snapshot fields (Provider A). The analyst agent then buys the only
// product covering the remaining analytics fields (Provider B). Neither
// purchase is duplicated: invoices are single-claim at the merchant and
// the task contract rejects a second payment with the same memo.
import { buyPaidResource } from "./agent.js";
import { readContract, scU64, stroopsToXlm } from "./stellar.js";

export const RESEARCH_QUESTION = "Is Stellar testnet congested right now, and what fee should a time-sensitive transaction budget?";
const REQUIRED_FIELDS = ["latest_ledger", "fee_p50", "fee_p99", "fee_distribution", "congestion_signal", "inclusion_guidance"];

export async function runResearchProcurement({ baseUrl, scoutKeypair, analystKeypair, vaultContractId, taskId }) {
  const catalogRes = await fetch(`${baseUrl}/catalog`);
  if (!catalogRes.ok) throw new Error(`catalog failed ${catalogRes.status}`);
  const catalog = await catalogRes.json();

  const covers = (p, fields) => fields.every((f) => p.covers.includes(f));
  const snapshotFields = ["latest_ledger", "fee_p50", "fee_p99"];
  const analyticsFields = ["fee_distribution", "congestion_signal", "inclusion_guidance"];
  const providerA = catalog.providers
    .filter((p) => covers(p, snapshotFields))
    .sort((a, b) => Number(a.price_xlm) - Number(b.price_xlm))[0];
  const providerB = catalog.providers.filter((p) => covers(p, analyticsFields))[0];
  if (!providerA || !providerB) throw new Error("catalog does not cover required fields");

  const purchases = [];

  const a = await buyPaidResource({
    challengeUrl: `${baseUrl}${providerA.challenge.replace("GET ", "")}`,
    claimUrl: `${baseUrl}${providerA.claim.replace("POST ", "")}`,
    agentKeypair: scoutKeypair,
    vaultContractId,
    taskId,
  });
  purchases.push({
    buyer: "scout",
    buyer_address: scoutKeypair.publicKey(),
    provider: providerA.id,
    product: providerA.product,
    cost_xlm: providerA.price_xlm,
    invoice_id: a.payment.invoice_id,
    tx_hash: a.txHash,
    explorer: a.explorer,
    rationale: `cheapest product covering ${snapshotFields.join(", ")}`,
  });

  const b = await buyPaidResource({
    challengeUrl: `${baseUrl}${providerB.challenge.replace("GET ", "")}`,
    claimUrl: `${baseUrl}${providerB.claim.replace("POST ", "")}`,
    agentKeypair: analystKeypair,
    vaultContractId,
    taskId,
  });
  purchases.push({
    buyer: "analyst",
    buyer_address: analystKeypair.publicKey(),
    provider: providerB.id,
    product: providerB.product,
    cost_xlm: providerB.price_xlm,
    invoice_id: b.payment.invoice_id,
    tx_hash: b.txHash,
    explorer: b.explorer,
    rationale: `only product covering ${analyticsFields.join(", ")}`,
  });

  const [task, remaining] = await Promise.all([
    readContract({ contractId: vaultContractId, method: "get_task", args: [scU64(taskId)] }),
    readContract({ contractId: vaultContractId, method: "task_remaining", args: [scU64(taskId)] }),
  ]);
  const totalCost = purchases.reduce((s, p) => s + Number(p.cost_xlm), 0);

  const snap = a.resource;
  const ana = b.resource;
  const report = {
    question: RESEARCH_QUESTION,
    generated_at: new Date().toISOString(),
    answer: {
      latest_ledger: snap.latest_ledger,
      ledger_closed_at: snap.ledger_closed_at,
      fee_p50_stroops: snap.fee_charged_p50_stroops,
      fee_p99_stroops: snap.fee_charged_p99_stroops,
      congestion_signal: ana.congestion_signal,
      inclusion_guidance: ana.inclusion_guidance,
      avg_tx_per_ledger: ana.avg_tx_per_ledger,
      avg_capacity_usage: ana.avg_capacity_usage,
      verdict:
        ana.congestion_signal === "calm"
          ? `Not congested: p99 fee ${snap.fee_charged_p99_stroops} stroops vs p50 ${snap.fee_charged_p50_stroops}; budget ~${snap.fee_charged_p99_stroops} stroops for reliable inclusion.`
          : `Tail-fee spike: p99 ${snap.fee_charged_p99_stroops} stroops is >10x p50 ${snap.fee_charged_p50_stroops}; budget surge fees.`,
    },
    sources: [
      { provider: providerA.id, product: providerA.product, data: snap },
      { provider: providerB.id, product: providerB.product, data: ana },
    ],
    procurement: {
      required_fields: REQUIRED_FIELDS,
      purchases,
      total_cost_xlm: totalCost.toString(),
      task_budget_xlm: stroopsToXlm(task.budget),
      task_spent_xlm: stroopsToXlm(task.spent),
      task_remaining_xlm: stroopsToXlm(remaining),
      note: "Two agents, one shared on-chain task budget. Duplicate purchase is blocked twice: merchant invoices are single-claim (HTTP 409) and the task contract rejects a reused memo (Error(Contract, #17)).",
    },
  };
  return { report, purchases, providerA, providerB, firstClaim: { invoice_id: a.payment.invoice_id, tx_hash: a.txHash, claimUrl: `${baseUrl}${providerA.claim.replace("POST ", "")}` } };
}
