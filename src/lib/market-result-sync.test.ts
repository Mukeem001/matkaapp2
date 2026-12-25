import { test } from "node:test";
import assert from "node:assert/strict";
import {
  getFinalResultMismatchMessage,
  hasCompleteMarketResult,
  shouldMarkMarketResultFinal,
  shouldFetchFinalMarketResult,
  shouldFetchLiveMarketResult,
} from "./market-result-sync.js";

test("requires complete numeric panna and jodi fields before treating a result as complete", () => {
  assert.equal(hasCompleteMarketResult({
    openResult: "340",
    jodiResult: "34",
    closeResult: "120",
  }), true);
  assert.equal(hasCompleteMarketResult({
    openResult: "XX",
    jodiResult: "34",
    closeResult: "120",
  }), false);
  assert.equal(hasCompleteMarketResult({
    openResult: "340",
    jodiResult: "XX",
    closeResult: "120",
  }), false);
  assert.equal(hasCompleteMarketResult(undefined), false);
});

test("does not refetch complete live results, but keeps closed results eligible until finalized", () => {
  const liveResult = {
    openResult: "340",
    jodiResult: "34",
    closeResult: "120",
    isFinal: false,
  };
  assert.equal(shouldFetchLiveMarketResult(liveResult), false);
  assert.equal(shouldFetchFinalMarketResult(liveResult), true);
  assert.equal(shouldFetchFinalMarketResult({ ...liveResult, isFinal: true }), false);
  assert.equal(shouldFetchFinalMarketResult(undefined), true);
  assert.equal(shouldMarkMarketResultFinal(false, liveResult), false);
  assert.equal(shouldMarkMarketResultFinal(true, liveResult), true);
});

test("reports a final-vs-live discrepancy while accepting the final result", () => {
  const liveResult = { openResult: "120", jodiResult: "12", closeResult: "340" };
  const finalResult = { openResult: "340", jodiResult: "34", closeResult: "120" };
  assert.match(
    getFinalResultMismatchMessage(liveResult, finalResult) ?? "",
    /authoritative final result applied/,
  );
  assert.equal(getFinalResultMismatchMessage(liveResult, liveResult), undefined);
  assert.equal(getFinalResultMismatchMessage(undefined, finalResult), undefined);
});
