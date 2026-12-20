// One-command demo: bootstraps everything on Stellar testnet and proves
// AgentVault end-to-end —
//   1. a two-agent team buys research from two providers out of ONE shared
//      on-chain task budget (autonomous research procurement),
//   2. duplicate purchase blocked (merchant 409 + contract #17),
//   3. shared-budget overflow rejected (#16) even inside per-agent caps,
//   4. legacy session policy rejections with exact codes (#8/#10/#9/#4),
//   5. automatic balance reconciliation (vault + merchants, to the stroop).
// Rejections are RPC-simulation rejections by the deployed contract: the
// RPC simulation returns the contract error before submission, so they
// have no tx hash by design. RPC/network failures abort as a distinct
// DEMO FAILURE — they are never counted as rejections.
//   npm run demo
// Writes evidence.json with contract ID + tx hashes for README/submission.
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import {
  NATIVE_SAC,
  assertContractRejection,
  deployVault,
  explorerContract,
  explorerTx,
  friendbotFund,
  invokeContract,
  loadOrCreateKey,
  readContract,
  scAddress,
  scAddressVec,
  scI128,
  scU64,
  stroopsToXlm,
  tokenBalance,
  xlmToStroops,
} from "./stellar.js";
import { createResearchMarketplace } from "./research-providers.js";
import { runResearchProcurement } from "./research-agent.js";
import { attemptPayment, attemptTaskPayment } from "./agent.js";

const here = path.dirname(fileURLToPath(import.meta.url));
const EVIDENCE_PATH = path.join(here, "..", "..", "evidence.json");
const STATE_PATH = path.join(here, "..", ".keys", "deployment.json");

const PER_TX_CAP_XLM = "2";
const DAILY_CAP_XLM = "5";
const DEPOSIT_XLM = "100";
const TASK_ID = 1;
const TASK_BUDGET_XLM = "3"; // purchases 0.5 + 0.8 = 1.3; remaining 1.7

function log(step, msg) {
  console.log(`\n[${step}] ${msg}`);
}
function assertEq(actual, expected, label) {
  if (String(actual) !== String(expected)) {
    throw new Error(`DEMO FAILURE (reconciliation) at ${label}: expected ${expected}, got ${actual}`);
  }
}

async function main() {
  const evidence = {
    network: "stellar:testnet",
    pitch: "AgentVault gives a team of autonomous AI agents one shared, on-chain spending budget for each task.",
    started_at: new Date().toISOString(),
    steps: {},
  };

  log("1/9", "Keys (testnet throwaway, stored 0600 in app/.keys)");
  const owner = loadOrCreateKey("owner");
  const scout = loadOrCreateKey("agent");
  const analyst = loadOrCreateKey("agent2");
  const merchantA = loadOrCreateKey("merchant");
  const merchantB = loadOrCreateKey("merchant2");
  const stranger = loadOrCreateKey("stranger");
  for (const [name, kp] of [["owner", owner], ["scout", scout], ["analyst", analyst], ["merchantA", merchantA], ["merchantB", merchantB], ["stranger", stranger]]) {
    console.log(`  ${name}: ${kp.publicKey()} (${await friendbotFund(kp.publicKey())})`);
  }
  evidence.accounts = {
    owner: owner.publicKey(),
    scout: scout.publicKey(),
    analyst: analyst.publicKey(),
    merchantA_snapshot_co: merchantA.publicKey(),
    merchantB_feescope: merchantB.publicKey(),
    stranger: stranger.publicKey(),
  };

  log("2/9", "Deploy AgentVault contract (fresh deploy of current WASM)");
  let deployment = null;
  if (fs.existsSync(STATE_PATH) && process.env.REUSE_DEPLOYMENT) {
    deployment = JSON.parse(fs.readFileSync(STATE_PATH, "utf8"));
    console.log(`  reusing ${deployment.contractId}`);
  } else {
    deployment = await deployVault(owner);
    fs.writeFileSync(STATE_PATH, JSON.stringify(deployment, null, 2), { mode: 0o600 });
    console.log(`  deployed ${deployment.contractId}`);
  }
  const vault = deployment.contractId;
  evidence.contract_id = vault;
  evidence.contract_explorer = explorerContract(vault);
  evidence.native_sac = NATIVE_SAC;
  evidence.steps.deploy = deployment;

  log("3/9", "Init vault + deposit 100 XLM + register two agent sessions");
  try {
    const init = await invokeContract({
      source: owner,
      contractId: vault,
      method: "init",
      args: [scAddress(owner.publicKey()), scAddress(NATIVE_SAC)],
    });
    evidence.steps.init = init.hash;
    console.log(`  init tx ${init.hash}`);
  } catch (e) {
    if (!String(e.message).includes("Error(Contract, #2)")) throw e;
    console.log("  already initialized");
  }
  const vaultBefore = await readContract({ contractId: vault, method: "balance" });
  const deposit = await invokeContract({
    source: owner,
    contractId: vault,
    method: "deposit",
    args: [scAddress(owner.publicKey()), scI128(xlmToStroops(DEPOSIT_XLM))],
  });
  evidence.steps.deposit = deposit.hash;
  console.log(`  deposit ${DEPOSIT_XLM} XLM tx ${deposit.hash}`);

  const expiry = Math.floor(Date.now() / 1000) + 7 * 86_400;
  evidence.steps.set_agents = {};
  for (const [name, kp] of [["scout", scout], ["analyst", analyst]]) {
    const setAgent = await invokeContract({
      source: owner,
      contractId: vault,
      method: "set_agent",
      args: [
        scAddress(kp.publicKey()),
        scI128(xlmToStroops(PER_TX_CAP_XLM)),
        scI128(xlmToStroops(DAILY_CAP_XLM)),
        scU64(expiry),
        scAddressVec([merchantA.publicKey(), merchantB.publicKey()]),
      ],
    });
    evidence.steps.set_agents[name] = setAgent.hash;
    console.log(`  ${name} policy: per-tx ≤ ${PER_TX_CAP_XLM} XLM, daily ≤ ${DAILY_CAP_XLM} XLM per UTC day until expiry/revocation`);
  }

  log("4/9", `Create shared task budget: task ${TASK_ID}, ${TASK_BUDGET_XLM} XLM for scout+analyst`);
  const createTask = await invokeContract({
    source: owner,
    contractId: vault,
    method: "create_task",
    args: [
      scU64(TASK_ID),
      scI128(xlmToStroops(TASK_BUDGET_XLM)),
      scU64(expiry),
      scAddressVec([scout.publicKey(), analyst.publicKey()]),
      scAddressVec([merchantA.publicKey(), merchantB.publicKey()]),
    ],
  });
  evidence.steps.create_task = createTask.hash;
  console.log(`  create_task tx ${createTask.hash}`);

  const merchantABefore = await tokenBalance(merchantA.publicKey());
  const merchantBBefore = await tokenBalance(merchantB.publicKey());

  log("5/9", "Start research marketplace (two providers, requireVaultPayment)");
  const app = createResearchMarketplace({
    vaultContractId: vault,
    merchantA: merchantA.publicKey(),
    merchantB: merchantB.publicKey(),
    taskId: TASK_ID,
    agentPublicKeys: [scout.publicKey(), analyst.publicKey()],
  });
  const server = await new Promise((resolve) => {
    const s = app.listen(0, () => resolve(s));
  });
  const baseUrl = `http://127.0.0.1:${server.address().port}`;
  console.log(`  marketplace at ${baseUrl}`);

  try {
    log("6/9", "Autonomous research procurement (scout buys A, analyst buys B, one shared budget)");
    const { report, purchases, firstClaim } = await runResearchProcurement({
      baseUrl,
      scoutKeypair: scout,
      analystKeypair: analyst,
      vaultContractId: vault,
      taskId: TASK_ID,
    });
    for (const p of purchases) {
      console.log(`  ${p.buyer} bought ${p.product} from ${p.provider} for ${p.cost_xlm} XLM — tx ${p.tx_hash}`);
    }
    console.log(`  report verdict: ${report.answer.verdict}`);
    console.log(`  task spent ${report.procurement.task_spent_xlm} / ${report.procurement.task_budget_xlm} XLM, remaining ${report.procurement.task_remaining_xlm} XLM`);
    assertEq(report.procurement.total_cost_xlm, "1.3", "research total cost");
    assertEq(report.procurement.task_spent_xlm, "1.3", "task spent after procurement");
    assertEq(report.procurement.task_remaining_xlm, "1.7", "task remaining after procurement");
    evidence.steps.research_procurement = {
      question: report.question,
      purchases,
      report_answer: report.answer,
      total_cost_xlm: report.procurement.total_cost_xlm,
      task_budget_xlm: report.procurement.task_budget_xlm,
      task_spent_xlm: report.procurement.task_spent_xlm,
      task_remaining_xlm: report.procurement.task_remaining_xlm,
    };

    log("7/9", "Duplicate purchase blocked twice (merchant 409 + contract #17)");
    const dupClaim = await fetch(firstClaim.claimUrl, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ invoice_id: firstClaim.invoice_id, tx_hash: firstClaim.tx_hash }),
    });
    const dupClaimBody = await dupClaim.json();
    console.log(`  re-claim same invoice: HTTP ${dupClaim.status} ${dupClaimBody.error}`);
    if (dupClaim.status !== 409) throw new Error(`DEMO FAILURE: duplicate claim expected 409, got ${dupClaim.status}`);
    const dupPay = await attemptTaskPayment({
      agentKeypair: scout,
      vaultContractId: vault,
      taskId: TASK_ID,
      merchant: merchantA.publicKey(),
      amountStroops: xlmToStroops("0.5"),
      memo: firstClaim.invoice_id,
    });
    assertContractRejection(dupPay, 17, "duplicate invoice memo");
    console.log(`  re-pay same memo: RPC-simulation rejection Error(Contract, #17) DuplicateInvoice`);
    evidence.steps.duplicate_blocked = {
      merchant_reclaim_http: dupClaim.status,
      contract_repay: dupPay,
    };

    log("8/9", "Shared-budget overflow + session policy rejections (exact codes asserted)");
    const overTask = await attemptTaskPayment({
      agentKeypair: analyst,
      vaultContractId: vault,
      taskId: TASK_ID,
      merchant: merchantB.publicKey(),
      amountStroops: xlmToStroops("2"), // fits analyst caps (2/tx, 0.8+2 ≤ 5/day) but not shared remaining 1.7
      memo: "inv-over-task",
    });
    assertContractRejection(overTask, 16, "shared task budget exceeded");
    console.log(`  analyst pays 2 XLM vs 1.7 remaining: Error(Contract, #16) TaskBudgetExceeded`);
    evidence.steps.shared_budget_rejection = overTask;

    const overCap = await attemptPayment({
      agentKeypair: scout,
      vaultContractId: vault,
      merchant: merchantA.publicKey(),
      amountStroops: xlmToStroops("3"),
      memo: "inv-overcap",
    });
    assertContractRejection(overCap, 8, "per-tx cap");
    console.log(`  over per-tx cap (3 XLM): Error(Contract, #8) PerTxCapExceeded`);

    const badMerchant = await attemptPayment({
      agentKeypair: scout,
      vaultContractId: vault,
      merchant: stranger.publicKey(),
      amountStroops: xlmToStroops("0.5"),
      memo: "inv-stranger",
    });
    assertContractRejection(badMerchant, 10, "non-allowlisted merchant");
    console.log(`  non-allowlisted merchant: Error(Contract, #10) MerchantNotAllowed`);

    // Daily cap (scout): spent_today 0.5 via task. Two 2-XLM session fills
    // reach 4.5; the next 2 would reach 6.5 > 5 and must reject #9.
    const fill1 = await attemptPayment({
      agentKeypair: scout, vaultContractId: vault, merchant: merchantA.publicKey(),
      amountStroops: xlmToStroops("2"), memo: "inv-fill-1",
    });
    const fill2 = await attemptPayment({
      agentKeypair: scout, vaultContractId: vault, merchant: merchantA.publicKey(),
      amountStroops: xlmToStroops("2"), memo: "inv-fill-2",
    });
    if (fill1.rejected || fill1.networkError || fill2.rejected || fill2.networkError) {
      throw new Error(`DEMO FAILURE: daily-cap fills should be accepted: ${JSON.stringify([fill1, fill2])}`);
    }
    const overDaily = await attemptPayment({
      agentKeypair: scout, vaultContractId: vault, merchant: merchantA.publicKey(),
      amountStroops: xlmToStroops("2"), memo: "inv-overdaily",
    });
    assertContractRejection(overDaily, 9, "daily cap");
    console.log(`  over daily cap: Error(Contract, #9) DailyCapExceeded`);
    evidence.steps.rejections = { over_cap: overCap, non_allowlisted: badMerchant };
    evidence.steps.daily_cap = { fill1, fill2, over_daily: overDaily };

    log("9/9", "Revoke scout -> #4; automatic balance reconciliation");
    const revoke = await invokeContract({
      source: owner,
      contractId: vault,
      method: "revoke",
      args: [scAddress(scout.publicKey())],
    });
    evidence.steps.revoke = revoke.hash;
    const afterRevoke = await attemptPayment({
      agentKeypair: scout,
      vaultContractId: vault,
      merchant: merchantA.publicKey(),
      amountStroops: xlmToStroops("0.5"),
      memo: "inv-after-revoke",
    });
    assertContractRejection(afterRevoke, 4, "revoked agent");
    console.log(`  after revoke: Error(Contract, #4) AgentNotFound`);
    evidence.steps.rejections.after_revoke = afterRevoke;

    const [vaultAfter, task, remaining, merchantAAfter, merchantBAfter] = await Promise.all([
      readContract({ contractId: vault, method: "balance" }),
      readContract({ contractId: vault, method: "get_task", args: [scU64(TASK_ID)] }),
      readContract({ contractId: vault, method: "task_remaining", args: [scU64(TASK_ID)] }),
      tokenBalance(merchantA.publicKey()),
      tokenBalance(merchantB.publicKey()),
    ]);
    const expectedPaid = xlmToStroops("1.3") + xlmToStroops("4"); // research 1.3 + daily fills 4
    assertEq(BigInt(vaultBefore) + xlmToStroops(DEPOSIT_XLM) - BigInt(vaultAfter), expectedPaid, "vault outflow");
    assertEq(merchantAAfter - merchantABefore, xlmToStroops("0.5") + xlmToStroops("4"), "merchantA inflow");
    assertEq(merchantBAfter - merchantBBefore, xlmToStroops("0.8"), "merchantB inflow");
    assertEq(task.spent, xlmToStroops("1.3"), "final task spent");
    assertEq(remaining, xlmToStroops("1.7"), "final task remaining");
    evidence.reconciliation = {
      vault_balance_xlm: stroopsToXlm(vaultAfter),
      vault_outflow_xlm: stroopsToXlm(expectedPaid),
      merchantA_inflow_xlm: stroopsToXlm(merchantAAfter - merchantABefore),
      merchantB_inflow_xlm: stroopsToXlm(merchantBAfter - merchantBBefore),
      task_spent_xlm: stroopsToXlm(task.spent),
      task_remaining_xlm: stroopsToXlm(remaining),
      verdict: "reconciled to the stroop: vault outflow = merchant inflows = task spend + session fills",
    };
    evidence.vault_balance_xlm = stroopsToXlm(vaultAfter);
    console.log(`  vault balance ${evidence.vault_balance_xlm} XLM; outflow ${evidence.reconciliation.vault_outflow_xlm} = A ${evidence.reconciliation.merchantA_inflow_xlm} + B ${evidence.reconciliation.merchantB_inflow_xlm} ✓`);
  } finally {
    server.close();
  }

  evidence.finished_at = new Date().toISOString();
  evidence.verdict =
    "PASS: two agents procured research from two providers out of one shared on-chain task budget (1.3/3 XLM, 1.7 remaining); duplicate purchase blocked (409 + #17); shared-budget overflow #16; session rejections #8/#10/#9/#4 asserted exactly; balances reconciled to the stroop. All rejections are RPC-simulation rejections by the deployed contract.";
  fs.writeFileSync(EVIDENCE_PATH, JSON.stringify(evidence, null, 2));
  console.log(`\nDEMO PASS. Evidence written to evidence.json`);
  console.log(`Contract: ${explorerContract(vault)}`);
  for (const p of evidence.steps.research_procurement.purchases) {
    console.log(`${p.buyer} -> ${p.provider}: ${p.explorer}`);
  }
}

main().catch((e) => {
  console.error("\nDEMO FAILED:", e.message || e);
  process.exit(1);
});
