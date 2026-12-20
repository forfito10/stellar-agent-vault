// One-command demo: bootstraps everything on Stellar testnet and proves the
// policy on-chain — success path plus three rejection paths.
//   npm run demo
// Writes evidence.json with contract ID + tx hashes for the README/submission.
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import {
  NATIVE_SAC,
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
  xlmToStroops,
} from "./stellar.js";
import { createSeller, PRICE_XLM } from "./seller.js";
import { attemptPayment, buyBrief } from "./agent.js";

const here = path.dirname(fileURLToPath(import.meta.url));
const EVIDENCE_PATH = path.join(here, "..", "..", "evidence.json");
const STATE_PATH = path.join(here, "..", ".keys", "deployment.json");

const PER_TX_CAP_XLM = "2";
const DAILY_CAP_XLM = "5";
const DEPOSIT_XLM = "100";

function log(step, msg) {
  console.log(`\n[${step}] ${msg}`);
}

async function main() {
  const evidence = { network: "stellar:testnet", started_at: new Date().toISOString(), steps: {} };

  log("1/7", "Keys (testnet throwaway, stored 0600 in app/.keys)");
  const owner = loadOrCreateKey("owner");
  const agent = loadOrCreateKey("agent");
  const merchant = loadOrCreateKey("merchant");
  const stranger = loadOrCreateKey("stranger");
  for (const [name, kp] of [["owner", owner], ["agent", agent], ["merchant", merchant], ["stranger", stranger]]) {
    console.log(`  ${name}: ${kp.publicKey()} (${await friendbotFund(kp.publicKey())})`);
  }
  evidence.accounts = {
    owner: owner.publicKey(),
    agent: agent.publicKey(),
    merchant: merchant.publicKey(),
    stranger: stranger.publicKey(),
  };

  log("2/7", "Deploy AgentVault contract");
  let deployment = null;
  if (fs.existsSync(STATE_PATH) && !process.env.FRESH_DEPLOY) {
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

  log("3/7", "Init vault + deposit + register agent policy");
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
    if (!String(e.message).includes("AlreadyInitialized") && !String(e.message).includes("Error(Contract, #2)")) throw e;
    console.log("  already initialized");
  }
  const deposit = await invokeContract({
    source: owner,
    contractId: vault,
    method: "deposit",
    args: [scAddress(owner.publicKey()), scI128(xlmToStroops(DEPOSIT_XLM))],
  });
  evidence.steps.deposit = deposit.hash;
  console.log(`  deposit ${DEPOSIT_XLM} XLM tx ${deposit.hash}`);

  const expiry = Math.floor(Date.now() / 1000) + 7 * 86_400;
  const setAgent = await invokeContract({
    source: owner,
    contractId: vault,
    method: "set_agent",
    args: [
      scAddress(agent.publicKey()),
      scI128(xlmToStroops(PER_TX_CAP_XLM)),
      scI128(xlmToStroops(DAILY_CAP_XLM)),
      scU64(expiry),
      scAddressVec([merchant.publicKey()]),
    ],
  });
  evidence.steps.set_agent = setAgent.hash;
  console.log(
    `  policy: per-tx ≤ ${PER_TX_CAP_XLM} XLM, daily ≤ ${DAILY_CAP_XLM} XLM, merchants=[merchant], expiry=${new Date(expiry * 1000).toISOString()}`
  );

  log("4/7", "Start seller API (paid brief, x402-style 402 challenge)");
  const app = createSeller({
    vaultContractId: vault,
    merchantPublicKey: merchant.publicKey(),
    agentPublicKey: agent.publicKey(),
  });
  const server = await new Promise((resolve) => {
    const s = app.listen(0, () => resolve(s));
  });
  const baseUrl = `http://127.0.0.1:${server.address().port}`;
  console.log(`  seller at ${baseUrl} (price ${PRICE_XLM} XLM/brief)`);

  try {
    log("5/7", "Agent buys a brief (402 -> vault pay -> on-chain verify -> resource)");
    const purchase = await buyBrief({ baseUrl, agentKeypair: agent, vaultContractId: vault });
    evidence.steps.purchase = { tx_hash: purchase.txHash, explorer: purchase.explorer, brief: purchase.brief };
    console.log(`  pay tx ${purchase.txHash}`);
    console.log(`  brief: ledger ${purchase.brief.latest_ledger}, base fee ${purchase.brief.base_fee_stroops} stroops`);

    log("6/7", "Policy rejections (must all be rejected ON-CHAIN)");
    const overCap = await attemptPayment({
      agentKeypair: agent,
      vaultContractId: vault,
      merchant: merchant.publicKey(),
      amountStroops: xlmToStroops("3"), // > per-tx cap 2
      memo: "inv-overcap",
    });
    console.log(`  over per-tx cap (3 XLM): rejected=${overCap.rejected}`);
    const badMerchant = await attemptPayment({
      agentKeypair: agent,
      vaultContractId: vault,
      merchant: stranger.publicKey(),
      amountStroops: xlmToStroops("0.5"),
      memo: "inv-stranger",
    });
    console.log(`  non-allowlisted merchant: rejected=${badMerchant.rejected}`);
    evidence.steps.rejections = { over_cap: overCap, non_allowlisted: badMerchant };
    if (!overCap.rejected || !badMerchant.rejected) {
      throw new Error("POLICY FAILURE: a forbidden payment was accepted");
    }

    // Daily cap: spent so far 0.5 XLM. Two 2-XLM payments fit (4.5 total),
    // the next 2-XLM payment would reach 6.5 > 5 daily cap and must reject.
    const fill1 = await attemptPayment({
      agentKeypair: agent, vaultContractId: vault, merchant: merchant.publicKey(),
      amountStroops: xlmToStroops("2"), memo: "inv-fill-1",
    });
    const fill2 = await attemptPayment({
      agentKeypair: agent, vaultContractId: vault, merchant: merchant.publicKey(),
      amountStroops: xlmToStroops("2"), memo: "inv-fill-2",
    });
    const overDaily = await attemptPayment({
      agentKeypair: agent, vaultContractId: vault, merchant: merchant.publicKey(),
      amountStroops: xlmToStroops("2"), memo: "inv-overdaily",
    });
    console.log(`  daily-cap fill payments accepted: ${!fill1.rejected && !fill2.rejected}`);
    console.log(`  over daily cap: rejected=${overDaily.rejected}`);
    evidence.steps.daily_cap = { fill1, fill2, over_daily: overDaily };
    if (fill1.rejected || fill2.rejected || !overDaily.rejected) {
      throw new Error("POLICY FAILURE: daily cap semantics wrong");
    }

    log("7/7", "Owner revokes agent -> further payments rejected");
    const revoke = await invokeContract({
      source: owner,
      contractId: vault,
      method: "revoke",
      args: [scAddress(agent.publicKey())],
    });
    evidence.steps.revoke = revoke.hash;
    const afterRevoke = await attemptPayment({
      agentKeypair: agent,
      vaultContractId: vault,
      merchant: merchant.publicKey(),
      amountStroops: xlmToStroops("0.5"),
      memo: "inv-after-revoke",
    });
    console.log(`  after revoke: rejected=${afterRevoke.rejected}`);
    evidence.steps.rejections.after_revoke = afterRevoke;
    if (!afterRevoke.rejected) throw new Error("POLICY FAILURE: revoked agent paid");

    const balance = await readContract({ contractId: vault, method: "balance" });
    evidence.vault_balance_xlm = stroopsToXlm(balance);
    console.log(`  vault balance: ${evidence.vault_balance_xlm} XLM`);
  } finally {
    server.close();
  }

  evidence.finished_at = new Date().toISOString();
  evidence.verdict = "PASS: purchase settled on-chain; over-cap, non-allowlisted and revoked payments rejected by the contract";
  fs.writeFileSync(EVIDENCE_PATH, JSON.stringify(evidence, null, 2));
  console.log(`\nDEMO PASS. Evidence written to evidence.json`);
  console.log(`Contract: ${explorerContract(vault)}`);
  console.log(`Purchase: ${evidence.steps.purchase.explorer}`);
}

main().catch((e) => {
  console.error("\nDEMO FAILED:", e.message || e);
  process.exit(1);
});
