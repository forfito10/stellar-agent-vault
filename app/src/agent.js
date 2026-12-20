// Buyer agent: discovers a paid API, pays through its AgentVault session,
// and claims the resource. The agent holds no spendable balance of its own —
// every payment is authorized and bounded by the vault contract on-chain.
import {
  invokeContract,
  scAddress,
  scI128,
  scString,
  explorerTx,
} from "./stellar.js";

export async function buyBrief({ baseUrl, agentKeypair, vaultContractId, topic = "stellar-network" }) {
  const challengeRes = await fetch(`${baseUrl}/api/brief?topic=${encodeURIComponent(topic)}`);
  if (challengeRes.status !== 402) {
    throw new Error(`expected 402 challenge, got ${challengeRes.status}`);
  }
  const { payment } = await challengeRes.json();

  const pay = await invokeContract({
    source: agentKeypair,
    contractId: vaultContractId,
    method: "pay",
    args: [
      scAddress(agentKeypair.publicKey()),
      scAddress(payment.merchant),
      scI128(payment.amount_stroops),
      scString(payment.memo),
    ],
  });

  const claimRes = await fetch(`${baseUrl}/api/brief/claim`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ invoice_id: payment.invoice_id, tx_hash: pay.hash }),
  });
  const claimed = await claimRes.json();
  if (!claimRes.ok) {
    throw new Error(`claim failed ${claimRes.status}: ${JSON.stringify(claimed)}`);
  }
  return { payment, txHash: pay.hash, explorer: explorerTx(pay.hash), ...claimed };
}

/** Attempt a payment the policy should reject. Returns the contract error. */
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
    return { rejected: true, error: String(e.message || e).slice(0, 400), txHash: e.hash || null };
  }
}
