import { test } from "node:test";
import assert from "node:assert/strict";
import {
  calculateInstantDepositBonusAmount,
  isConfirmedGatewayOrder,
} from "./payment-gateway.js";

test("calculates deposit bonus using cents and expected rounding", () => {
  assert.equal(calculateInstantDepositBonusAmount(10, 5), "0.50");
  assert.equal(calculateInstantDepositBonusAmount(1.34, 5), "0.07");
  assert.equal(calculateInstantDepositBonusAmount(10, 0), "0.00");
});

test("rejects invalid bonus rates and non-cent deposit amounts", () => {
  assert.throws(() => calculateInstantDepositBonusAmount(10, 101), RangeError);
  assert.throws(() => calculateInstantDepositBonusAmount(10.001, 5), RangeError);
});

test("confirms only the matching fulfillable merchant-confirmed order", () => {
  assert.equal(isConfirmedGatewayOrder({
    status: "merchant_confirmed",
    merchantConfirmed: true,
    canFulfill: true,
    merchantOrderId: "TXN123",
    baseAmount: 125.5,
  }, "TXN123", "125.50"), true);
});

test("does not confirm pending or candidate gateway orders", () => {
  for (const status of ["pending", "candidate", "expired"]) {
    assert.equal(isConfirmedGatewayOrder({
      status,
      merchantConfirmed: false,
      canFulfill: false,
      merchantOrderId: "TXN123",
      baseAmount: 125.5,
    }, "TXN123", "125.50"), false);
  }
});

test("rejects confirmations with a different order ID or base amount", () => {
  const confirmedOrder = {
    status: "merchant_confirmed",
    merchantConfirmed: true,
    canFulfill: true,
    merchantOrderId: "TXN123",
    baseAmount: 125.5,
  };

  assert.equal(isConfirmedGatewayOrder(confirmedOrder, "TXN456", "125.50"), false);
  assert.equal(isConfirmedGatewayOrder(confirmedOrder, "TXN123", "125.51"), false);
});
