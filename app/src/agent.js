// Buyer agents: discover paid APIs, pay through AgentVault (plain session
// `pay`, or shared task budget `pay_task`), and claim the resource. Agents
// hold no spendable vault balance of their own — every payment is
// authorized and bounded by the vault contract on-chain.
import {
  classifyError,
  invokeContract,
  scAddress,
  scI128,
  scString,
  scU64,
  explorerTx,
} from "./stellar.js";

/**
 * Buy any x402-style paid resource: GET challenge (402) -> vault payment ->
 * POST claim with tx proof. With `taskId` set, payment goes through the
 * shared task budget (`pay_task`); otherwise the agent's plain session.
 */
export async function buyPaidResource({
  challengeUrl,
  claimUrl,
  agentKeypair,
  vaultContractId,
  taskId = null,
}) {
  const challengeRes = await fetch(challengeUrl);
  if (challengeRes.status !== 402) {
    throw new Error(`expected 402 challenge, got ${challengeRes.status}`);
  }
  const { payment } = await challengeRes.json();

  const pay =
    taskId === null
      ? await invokeContract({
          source: agentKeypair,
          contractId: vaultContractId,
          method: "pay",
          args: [
            scAddress(agentKeypair.publicKey()),
            scAddress(payment.merchant),
            scI128(payment.amount_stroops),
            scString(payment.memo),
          ],
        })
      : await invokeContract({
          source: agentKeypair,
          contractId: vaultContractId,
          method: "pay_task",
          args: [
            scAddress(agentKeypair.publicKey()),
            scU64(taskId),
            scAddress(payment.merchant),
            scI128(payment.amount_stroops),
            scString(payment.memo),
          ],
        });

  const claimRes = await fetch(claimUrl, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ invoice_id: payment.invoice_id, tx_hash: pay.hash }),
  });
  const claimed = await claimRes.json();
  if (!claimRes.ok) {
    throw new Error(`claim failed ${claimRes.status}: ${JSON.stringify(claimed)}`);
  }
  // Spread claimed first: its `payment` field (tx proof) must not overwrite
  // the challenge `payment` terms (invoice_id, memo, merchant, amount).
  return { ...claimed, payment, txHash: pay.hash, explorer: explorerTx(pay.hash) };
}

export async function buyBrief({ baseUrl, agentKeypair, vaultContractId, topic = "stellar-network", taskId = null }) {
  const out = await buyPaidResource({
    challengeUrl: `${baseUrl}/api/brief?topic=${encodeURIComponent(topic)}`,
    claimUrl: `${baseUrl}/api/brief/claim`,
    agentKeypair,
    vaultContractId,
    taskId,
  });
  return out;
}

function rejectionResult(e) {
  const cls = classifyError(e);
  if (cls.kind === "contract") {
    return {
      rejected: true,
      code: cls.code,
      error: `Error(Contract, #${cls.code})`,
      detail: String(e.message || e).slice(0, 400),
      txHash: e.hash || null,
      kind: "rpc-simulation-rejection",
    };
  }
  // Network/RPC/unknown failures are NOT policy rejections.
  return {
    rejected: false,
    networkError: true,
    code: null,
    error: String(e.message || e).slice(0, 400),
    txHash: e.hash || null,
    kind: cls.kind,
  };
}

/** Attempt a session payment the policy should reject. */
export async function attemptPayment({ agentKeypair, vaultContractId, merchant, amountStroops, memo }) {
  try {
    const res = await invokeContract({
      source: agentKeypair,
      contractId: vaultContractId,
      method: "pay",
      args: [
        scAddress(agentKeypair.publicKey()),
        scAddress(merchant),
        scI128(amountStroops),
        scString(memo),
      ],
    });
    return { rejected: false, txHash: res.hash, explorer: explorerTx(res.hash) };
  } catch (e) {
    return rejectionResult(e);
  }
}

/** Attempt a task-budget payment the contract should reject. */
export async function attemptTaskPayment({ agentKeypair, vaultContractId, taskId, merchant, amountStroops, memo }) {
  try {
    const res = await invokeContract({
      source: agentKeypair,
      contractId: vaultContractId,
      method: "pay_task",
      args: [
        scAddress(agentKeypair.publicKey()),
        scU64(taskId),
        scAddress(merchant),
        scI128(amountStroops),
        scString(memo),
      ],
    });
    return { rejected: false, txHash: res.hash, explorer: explorerTx(res.hash) };
  } catch (e) {
    return rejectionResult(e);
  }
}

/** Pay a task invoice directly (no HTTP claim) — used for duplicate-invoice
 * and shared-budget probes where the memo is chosen by the caller. */
export async function payTaskInvoice({ agentKeypair, vaultContractId, taskId, merchant, amountStroops, memo }) {
  return attemptTaskPayment({ agentKeypair, vaultContractId, taskId, merchant, amountStroops, memo });
}
