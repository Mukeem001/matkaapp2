import { test } from "node:test";
import assert from "node:assert/strict";
import { formatTime12Hour, parseTimeTo24Hour } from "./time-utils.js";

test("market form time values normalize to native time-input values", () => {
  assert.equal(parseTimeTo24Hour("12:00 AM"), "00:00");
  assert.equal(parseTimeTo24Hour("12:00 PM"), "12:00");
  assert.equal(parseTimeTo24Hour("9:05 PM"), "21:05");
  assert.equal(parseTimeTo24Hour("21:05"), "21:05");
});

test("market times remain readable in the market list", () => {
  assert.equal(formatTime12Hour("00:00"), "12:00 AM");
  assert.equal(formatTime12Hour("12:00"), "12:00 PM");
  assert.equal(formatTime12Hour("21:05"), "9:05 PM");
});
