// Stellar testnet helpers for AgentVault: keys, funding, contract deploy/invoke, event parsing.
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import * as StellarSdk from "@stellar/stellar-sdk";

export const NETWORK = StellarSdk.Networks.TESTNET;
export const RPC_URL = process.env.SOROBAN_RPC_URL || "https://soroban-testnet.stellar.org";
export const HORIZON_URL = process.env.HORIZON_URL || "https://horizon-testnet.stellar.org";
export const rpc = new StellarSdk.rpc.Server(RPC_URL);
export const horizon = new StellarSdk.Horizon.Server(HORIZON_URL);
export const NATIVE_SAC = StellarSdk.Asset.native().contractId(NETWORK);
export const XLM = 10_000_000n; // stroops per XLM

const appDir = path.dirname(fileURLToPath(import.meta.url));
export const KEYS_DIR = process.env.KEYS_DIR || path.join(appDir, "..", ".keys");
export const WASM_PATH =
  process.env.VAULT_WASM ||
  path.join(appDir, "..", "..", "contracts", "agent_vault.wasm");

export function xlmToStroops(xlm) {
  return BigInt(Math.round(Number(xlm) * 10_000_000));
}
export function stroopsToXlm(stroops) {
  return (Number(BigInt(stroops)) / 10_000_000).toString();
}

/** Load a keypair from .keys/<name>.json or create it (0600). Testnet only. */
export function loadOrCreateKey(name) {
  fs.mkdirSync(KEYS_DIR, { recursive: true, mode: 0o700 });
  const file = path.join(KEYS_DIR, `${name}.json`);
  if (fs.existsSync(file)) {
    const { secret } = JSON.parse(fs.readFileSync(file, "utf8"));
    return StellarSdk.Keypair.fromSecret(secret);
  }
  const kp = StellarSdk.Keypair.random();
  fs.writeFileSync(file, JSON.stringify({ public: kp.publicKey(), secret: kp.secret() }), {
    mode: 0o600,
  });
  return kp;
}

export async function friendbotFund(publicKey) {
  const res = await fetch(`https://friendbot.stellar.org?addr=${encodeURIComponent(publicKey)}`);
  if (!res.ok) {
    const text = await res.text();
    // Already-funded accounts return 400; treat as funded if account exists.
    try {
      await horizon.loadAccount(publicKey);
      return "already-funded";
    } catch {
      throw new Error(`Friendbot failed for ${publicKey}: ${res.status} ${text.slice(0, 200)}`);
    }
  }
  return "funded";
}

async function submitAndWait(tx, signers) {
  const prepared = await rpc.prepareTransaction(tx);
  prepared.sign(...signers);
  const sent = await rpc.sendTransaction(prepared);
  if (sent.status === "ERROR") {
    throw new Error(`sendTransaction ERROR: ${JSON.stringify(sent.errorResult || sent)}`);
  }
  let result = await rpc.getTransaction(sent.hash);
  for (let i = 0; i < 40 && result.status === "NOT_FOUND"; i++) {
    await new Promise((r) => setTimeout(r, 1500));
    result = await rpc.getTransaction(sent.hash);
  }
  return { hash: sent.hash, result };
}

/** Invoke a contract function. Returns {hash, returnValue, result}. Throws with contract error info on failure. */
export async function invokeContract({ source, contractId, method, args = [], signers = [] }) {
  const account = await rpc.getAccount(source.publicKey());
  const contract = new StellarSdk.Contract(contractId);
  const tx = new StellarSdk.TransactionBuilder(account, {
    fee: StellarSdk.BASE_FEE,
    networkPassphrase: NETWORK,
  })
    .addOperation(contract.call(method, ...args))
    .setTimeout(120)
    .build();
  const { hash, result } = await submitAndWait(tx, [source, ...signers]);
  if (result.status !== "SUCCESS") {
    const events = parseContractEvents(result);
    const err = new Error(
      `invoke ${method} failed status=${result.status} hash=${hash} events=${JSON.stringify(events).slice(0, 500)}`
    );
    err.hash = hash;
    err.result = result;
    throw err;
  }
  let returnValue = null;
  try {
    returnValue = StellarSdk.scValToNative(result.returnValue);
  } catch {
    returnValue = null;
  }
  return { hash, returnValue, result };
}

/** Simulate-only contract call (read). Returns native return value. */
export async function readContract({ contractId, method, args = [] }) {
  const contract = new StellarSdk.Contract(contractId);
  const tx = new StellarSdk.TransactionBuilder(
    new StellarSdk.Account(
      "GAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAWHF",
      "0"
    ),
    { fee: StellarSdk.BASE_FEE, networkPassphrase: NETWORK }
  )
    .addOperation(contract.call(method, ...args))
    .setTimeout(60)
    .build();
  const sim = await rpc.simulateTransaction(tx);
  if (StellarSdk.rpc.Api.isSimulationError(sim)) {
    throw new Error(`simulate ${method} error: ${sim.error}`);
  }
  return StellarSdk.scValToNative(sim.result.retval);
}

/** Deploy the vault WASM. Returns {contractId, uploadHash, createHash}. */
export async function deployVault(deployer) {
  const wasm = fs.readFileSync(WASM_PATH);
  const account1 = await rpc.getAccount(deployer.publicKey());
  const uploadTx = new StellarSdk.TransactionBuilder(account1, {
    fee: StellarSdk.BASE_FEE,
    networkPassphrase: NETWORK,
  })
    .addOperation(StellarSdk.Operation.uploadContractWasm({ wasm }))
    .setTimeout(120)
    .build();
  const up = await submitAndWait(uploadTx, [deployer]);
  if (up.result.status !== "SUCCESS") throw new Error(`wasm upload failed: ${up.hash}`);
  const wasmHash = StellarSdk.scValToNative(up.result.returnValue);

  const account2 = await rpc.getAccount(deployer.publicKey());
  const createTx = new StellarSdk.TransactionBuilder(account2, {
    fee: StellarSdk.BASE_FEE,
    networkPassphrase: NETWORK,
  })
    .addOperation(
      StellarSdk.Operation.createCustomContract({
        address: new StellarSdk.Address(deployer.publicKey()),
        wasmHash: Buffer.from(wasmHash),
        salt: StellarSdk.hash(Buffer.from(`agent-vault-${Date.now()}`)),
      })
    )
    .setTimeout(120)
    .build();
  const created = await submitAndWait(createTx, [deployer]);
  if (created.result.status !== "SUCCESS") throw new Error(`contract create failed: ${created.hash}`);
  const contractId = StellarSdk.Address.fromScVal(created.result.returnValue).toString();
  return { contractId, uploadHash: up.hash, createHash: created.hash };
}

/** Parse contract events from a getTransaction result into plain objects. */
export function parseContractEvents(result) {
  const events = [];
  // SDK >= 14 / Protocol 29: getTransaction returns parsed `events`.
  const parsed = result?.events?.contractEventsXdr;
  if (Array.isArray(parsed)) {
    for (const opEvents of parsed) {
      for (const ev of opEvents || []) {
        const body = ev.body?.v0 || {};
        const topics = (body.topics || []).map(scValJsonToNative);
        events.push({
          contractId: ev.contract_id || null,
          topics,
          data: scValJsonToNative(body.data),
        });
      }
    }
    return events;
  }
  // Fallback: raw XDR meta (older SDK / protocol).
  try {
    const meta = result.resultMetaXdr;
    const sorobanMeta = meta.v3().sorobanMeta();
    for (const ev of sorobanMeta.events()) {
      const body = ev.body().v0();
      const topics = body.topics().map((t) => {
        try {
          return StellarSdk.scValToNative(t);
        } catch {
          return t.toXDR("base64");
        }
      });
      let data = null;
      try {
        data = StellarSdk.scValToNative(body.data());
      } catch {
        data = null;
      }
      events.push({
        contractId: ev.contractId() ? StellarSdk.StrKey.encodeContract(ev.contractId()) : null,
        topics: topics.map((t) => (typeof t === "bigint" ? t.toString() : t)),
        data: JSON.parse(JSON.stringify(data, (_, v) => (typeof v === "bigint" ? v.toString() : v))),
      });
    }
  } catch {
    // No soroban meta (failed tx or classic tx) — return what we have.
  }
  return events;
}

/** Convert the RPC's JSON ScVal encoding ({symbol}, {address}, {i128}, {map}...) to plain JS. */
function scValJsonToNative(v) {
  if (v == null || typeof v !== "object") return v;
  if ("symbol" in v) return v.symbol;
  if ("string" in v) return v.string;
  if ("address" in v) return v.address;
  if ("i128" in v) return v.i128;
  if ("u64" in v) return v.u64;
  if ("bool" in v) return v.bool;
  if ("map" in v) {
    const out = {};
    for (const { key, val } of v.map) out[scValJsonToNative(key)] = scValJsonToNative(val);
    return out;
  }
  if ("vec" in v) return v.vec.map(scValJsonToNative);
  return v;
}

/** Find a vault `pay` event in a transaction matching memo+amount+merchant.
 * Uses the RPC getEvents API (stable XDR-base64 topics/values) rather than
 * SDK-version-specific transaction-meta parsing. */
export async function verifyPaymentTx({ txHash, contractId, merchant, amountStroops, memo }) {
  const result = await rpc.getTransaction(txHash);
  if (result.status !== "SUCCESS") return { ok: false, reason: `tx status ${result.status}` };
  const { events } = await rpc.getEvents({
    startLedger: result.ledger,
    endLedger: result.ledger + 1,
    filters: [{ type: "contract", contractIds: [contractId] }],
    limit: 50,
  });
  for (const ev of events) {
    if (ev.txHash !== txHash) continue;
    const toNative = (v) =>
      StellarSdk.scValToNative(typeof v === "string" ? StellarSdk.xdr.ScVal.fromXDR(v, "base64") : v);
    const topics = (ev.topic || []).map(toNative);
    if (topics[0] !== "pay" && topics[0] !== "pay_task") continue;
    const data = toNative(ev.value);
    const evMerchant = topics[2]?.toString();
    if (
      String(data?.amount) === String(amountStroops) &&
      data?.memo === memo &&
      evMerchant === merchant
    ) {
      return {
        ok: true,
        ledger: result.ledger,
        event: {
          kind: topics[0],
          topics: topics.map(String),
          amount: String(data.amount),
          memo: data.memo,
          spent_today: String(data.spent_today),
          task_id: data.task_id !== undefined ? String(data.task_id) : null,
          task_spent: data.task_spent !== undefined ? String(data.task_spent) : null,
          task_remaining: data.task_remaining !== undefined ? String(data.task_remaining) : null,
        },
      };
    }
  }
  return { ok: false, reason: "no matching pay/pay_task event" };
}

/** Classify a payment failure. Only a contract error counts as a policy
 * rejection; RPC/network failures are a distinct demo failure, never a
 * silent "rejected". */
export function classifyError(e) {
  const msg = String(e?.message || e || "");
  const contract = msg.match(/Error\(Contract, #(\d+)\)/);
  if (contract) return { kind: "contract", code: Number(contract[1]) };
  if (/fetch failed|ECONNREFUSED|ECONNRESET|ETIMEDOUT|ENOTFOUND|EAI_AGAIN|socket|network|timeout|timed out|502|503|504|NOT_FOUND|sendTransaction ERROR|getTransaction|simulate .* error: (?!.*Error\(Contract)/i.test(msg)) {
    return { kind: "network" };
  }
  return { kind: "unknown" };
}

/** Assert an attempted payment was rejected by the deployed contract with
 * exactly `expectedCode`. Throws a distinct DEMO FAILURE for network/RPC
 * errors or wrong codes, and POLICY FAILURE if the payment went through. */
export function assertContractRejection(result, expectedCode, label) {
  if (result?.networkError) {
    throw new Error(`DEMO FAILURE (network/RPC) at ${label}: ${result.error}`);
  }
  if (!result?.rejected) {
    throw new Error(`POLICY FAILURE at ${label}: forbidden payment was accepted (tx ${result?.txHash})`);
  }
  if (result.code !== expectedCode) {
    throw new Error(
      `DEMO FAILURE (wrong rejection code) at ${label}: expected Error(Contract, #${expectedCode}), got ${result.error}`
    );
  }
  return result;
}

/** Native-XLM SAC balance of any address, in stroops (BigInt). */
export async function tokenBalance(address) {
  const bal = await readContract({
    contractId: NATIVE_SAC,
    method: "balance",
    args: [scAddress(address)],
  });
  return BigInt(bal);
}

export const scAddress = (addr) => StellarSdk.Address.fromString(addr).toScVal();
export const scI128 = (n) => StellarSdk.nativeToScVal(BigInt(n), { type: "i128" });
export const scU64 = (n) => StellarSdk.nativeToScVal(BigInt(n), { type: "u64" });
export const scString = (s) => StellarSdk.nativeToScVal(s, { type: "string" });
export const scAddressVec = (addrs) =>
  StellarSdk.nativeToScVal(addrs.map((a) => StellarSdk.Address.fromString(a)), {
    type: "vec",
  });
export const explorerTx = (hash) => `https://stellar.expert/explorer/testnet/tx/${hash}`;
export const explorerContract = (id) => `https://stellar.expert/explorer/testnet/contract/${id}`;
