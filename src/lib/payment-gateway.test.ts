import { test } from "node:test";
import assert from "node:assert/strict";
import { isConfirmedGatewayOrder } from "./payment-gateway.js";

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
