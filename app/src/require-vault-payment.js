// requireVaultPayment — reusable merchant middleware for AgentVault.
//
// Any Express merchant can sell a resource for vault-settled payment in
// three lines:
//
//   app.get("/api/thing", requireVaultPayment(cfg), handler);
//   app.post("/api/thing/claim", requireVaultPayment(cfg), handler);
//
// Flow (x402-style): a request without payment proof gets HTTP 402 with
// payment terms and a fresh single-claim invoice (memo = invoice id). The
// buyer pays through AgentVault (`pay` or shared-budget `pay_task`), then
// retries with {invoice_id, tx_hash}; the middleware verifies the vault's
// pay event on-chain via Soroban RPC and only then calls next(). Invoices
// are single-claim, so payment proofs cannot be replayed.
//
// `verifyFn` is injectable for tests; production uses verifyPaymentTx.
import crypto from "node:crypto";
import { verifyPaymentTx } from "./stellar.js";

export function requireVaultPayment({
  vaultContractId,
  merchantPublicKey,
  amountStroops,
  amountXlm,
  label = "resource",
  verifyFn = verifyPaymentTx,
  invoices = new Map(),
}) {
  const price = BigInt(amountStroops);
  const sales = [];

  const middleware = async (req, res, next) => {
    const txHash = req.body?.tx_hash || req.headers["x-vault-tx-hash"];
    const invoiceId = req.body?.invoice_id || req.query?.invoice_id;

    if (!txHash) {
      const id = `inv-${crypto.randomBytes(4).toString("hex")}`;
      invoices.set(id, { claimed: false, createdAt: Date.now(), label });
      return res.status(402).json({
        error: "payment_required",
        payment: {
          scheme: "agent-vault",
          network: "stellar:testnet",
          vault_contract: vaultContractId,
          merchant: merchantPublicKey,
          amount_xlm: amountXlm,
          amount_stroops: price.toString(),
          invoice_id: id,
          memo: id,
          claim: "POST claim {invoice_id, tx_hash} after paying the vault (pay or pay_task)",
        },
      });
    }

    const invoice = invoices.get(invoiceId);
    if (!invoice) return res.status(404).json({ error: "unknown_invoice" });
    if (invoice.claimed) return res.status(409).json({ error: "invoice_already_claimed" });

    const verdict = await verifyFn({
      txHash,
      contractId: vaultContractId,
      merchant: merchantPublicKey,
      amountStroops: price,
      memo: invoiceId,
    });
    if (!verdict.ok) {
      return res.status(402).json({ error: "payment_not_verified", reason: verdict.reason });
    }
    invoice.claimed = true;
    invoice.txHash = txHash;
    req.vaultPayment = { invoice_id: invoiceId, tx_hash: txHash, verdict };
    sales.push({ invoice_id: invoiceId, tx_hash: txHash, at: new Date().toISOString() });
    return next();
  };

  middleware.invoices = invoices;
  middleware.sales = sales;
  return middleware;
}
