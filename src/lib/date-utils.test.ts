import { test } from "node:test";
import assert from "node:assert/strict";
import { isMarketClosedForResult } from "./date-utils.js";

test("detects result closure using the market's open and close times", () => {
  const beforeClose = new Date(Date.UTC(2026, 11, 25, 16, 59));
  const atClose = new Date(Date.UTC(2026, 11, 25, 17, 0));
  assert.equal(isMarketClosedForResult("09:00", "17:00", beforeClose), false);
  assert.equal(isMarketClosedForResult("09:00", "17:00", atClose), true);
});

test("handles markets that close after midnight", () => {
  const beforeClose = new Date(Date.UTC(2026, 11, 25, 1, 59));
  const atClose = new Date(Date.UTC(2026, 11, 25, 2, 0));
  const daytime = new Date(Date.UTC(2026, 11, 25, 12, 0));
  assert.equal(isMarketClosedForResult("18:00", "02:00", beforeClose), false);
  assert.equal(isMarketClosedForResult("18:00", "02:00", atClose), true);
  assert.equal(isMarketClosedForResult("18:00", "02:00", daytime), true);
});
