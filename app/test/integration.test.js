import { test } from "node:test";
import assert from "node:assert/strict";
import express from "express";
import { requireVaultPayment } from "../src/require-vault-payment.js";
import { classifyError, assertContractRejection } from "../src/stellar.js";

// Integration: invoice -> resource through requireVaultPayment with an
// injected verifier (no network). Proves the merchant flow judges run
// against the live chain in `npm run demo`.
function testApp(verifyFn) {
  const app = express();
  app.use(express.json());
  const paywall = requireVaultPayment({
    vaultContractId: "CVAULTTEST",
    merchantPublicKey: "GMERCHANTTEST",
    amountStroops: 5_000_000n,
    amountXlm: "0.5",
    label: "test-resource",
    verifyFn,
  });
  const handler = (req, res) =>
    res.json({ invoice_id: req.vaultPayment.invoice_id, resource: { ok: true, secret: "paid-content" } });
  app.get("/api/thing", paywall, handler);
  app.post("/api/thing/claim", paywall, handler);
  return app;
}

async function withServer(app, fn) {
  const server = await new Promise((resolve) => {
    const s = app.listen(0, () => resolve(s));
  });
  try {
    await fn(`http://127.0.0.1:${server.address().port}`);
  } finally {
    server.close();
  }
}

test("invoice -> resource: 402 challenge, verified claim, duplicate blocked", async () => {
  const verifyFn = async ({ memo }) =>
    memo.startsWith("inv-") ? { ok: true, ledger: 123, event: { memo } } : { ok: false, reason: "bad memo" };
  await withServer(testApp(verifyFn), async (base) => {
    const challenge = await fetch(`${base}/api/thing`);
    assert.equal(challenge.status, 402);
    const { payment } = await challenge.json();
    assert.equal(payment.amount_stroops, "5000000");
    assert.equal(payment.memo, payment.invoice_id);
    assert.equal(payment.vault_contract, "CVAULTTEST");

    const claim = await fetch(`${base}/api/thing/claim`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ invoice_id: payment.invoice_id, tx_hash: "abc123" }),
    });
    assert.equal(claim.status, 200);
    const body = await claim.json();
    assert.equal(body.resource.secret, "paid-content");

    const dup = await fetch(`${base}/api/thing/claim`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ invoice_id: payment.invoice_id, tx_hash: "abc123" }),
    });
    assert.equal(dup.status, 409);
    assert.equal((await dup.json()).error, "invoice_already_claimed");
  });
});

test("unverified payment does not release the resource", async () => {
  const verifyFn = async () => ({ ok: false, reason: "no matching pay/pay_task event" });
  await withServer(testApp(verifyFn), async (base) => {
    const challenge = await fetch(`${base}/api/thing`);
    const { payment } = await challenge.json();
    const claim = await fetch(`${base}/api/thing/claim`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ invoice_id: payment.invoice_id, tx_hash: "forged" }),
    });
    assert.equal(claim.status, 402);
    assert.equal((await claim.json()).error, "payment_not_verified");
  });
});

test("unknown invoice is 404, not a silent pass", async () => {
  const verifyFn = async () => ({ ok: true, ledger: 1, event: {} });
  await withServer(testApp(verifyFn), async (base) => {
    const claim = await fetch(`${base}/api/thing/claim`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ invoice_id: "inv-nope", tx_hash: "abc" }),
    });
    assert.equal(claim.status, 404);
  });
});

test("second merchant reuses the same middleware independently", async () => {
  const verifyFn = async () => ({ ok: true, ledger: 7, event: {} });
  const app = express();
  app.use(express.json());
  const a = requireVaultPayment({ vaultContractId: "CV", merchantPublicKey: "GA", amountStroops: 1n, amountXlm: "0.1", verifyFn });
  const b = requireVaultPayment({ vaultContractId: "CV", merchantPublicKey: "GB", amountStroops: 2n, amountXlm: "0.2", verifyFn });
  app.get("/a", a, (req, res) => res.json({ who: "a" }));
  app.get("/b", b, (req, res) => res.json({ who: "b" }));
  await withServer(app, async (base) => {
    const ca = await (await fetch(`${base}/a`)).json();
    const cb = await (await fetch(`${base}/b`)).json();
    assert.equal(ca.payment.merchant, "GA");
    assert.equal(cb.payment.merchant, "GB");
    assert.notEqual(ca.payment.invoice_id, cb.payment.invoice_id);
  });
});

test("classifyError separates contract rejections from network failures", () => {
  assert.deepEqual(classifyError(new Error("HostError: Error(Contract, #16)")), { kind: "contract", code: 16 });
  assert.equal(classifyError(new Error("fetch failed")).kind, "network");
  assert.equal(classifyError(new Error("getTransaction NOT_FOUND")).kind, "network");
});

test("assertContractRejection demands the exact code", () => {
  const ok = { rejected: true, code: 8, error: "Error(Contract, #8)" };
  assert.equal(assertContractRejection(ok, 8, "cap"), ok);
  assert.throws(() => assertContractRejection(ok, 9, "cap"), /wrong rejection code/);
  assert.throws(
    () => assertContractRejection({ rejected: false, networkError: true, error: "fetch failed" }, 8, "cap"),
    /DEMO FAILURE \(network\/RPC\)/
  );
  assert.throws(
    () => assertContractRejection({ rejected: false, txHash: "x" }, 8, "cap"),
    /POLICY FAILURE/
  );
});
