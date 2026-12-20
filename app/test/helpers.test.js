import { test } from "node:test";
import assert from "node:assert/strict";
import { xlmToStroops, stroopsToXlm, NATIVE_SAC } from "../src/stellar.js";

test("xlm/stroop conversions round-trip", () => {
  assert.equal(xlmToStroops("0.5"), 5_000_000n);
  assert.equal(xlmToStroops("2"), 20_000_000n);
  assert.equal(stroopsToXlm(5_000_000n), "0.5");
  assert.equal(stroopsToXlm(xlmToStroops("95.5")), "95.5");
});

test("native SAC id is the testnet XLM contract", () => {
  assert.equal(NATIVE_SAC, "CDLZFC3SYJYDZT7K67VZ75HPJVIEUVNIXF47ZG2FB2RMQQVU2HHGCYSC");
});
