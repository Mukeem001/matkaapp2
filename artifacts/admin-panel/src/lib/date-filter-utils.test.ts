import { test } from "node:test";
import assert from "node:assert/strict";
import { toIsoDateBoundary } from "./date-filter-utils.js";
import { getDateRangeIST, getTodayDateIST } from "../../../../src/lib/date-utils.js";
import { GetBidsQueryParams, GetUsersQueryParams } from "../../../../lib/api-zod/src/generated/api.js";

test("custom date filters include the complete selected IST day", () => {
  assert.equal(toIsoDateBoundary("2025-01-03", "start"), "2025-01-02T18:30:00.000Z");
  assert.equal(toIsoDateBoundary("2025-01-03", "end"), "2025-01-03T18:29:59.999Z");
});

test("predefined date ranges use full IST calendar-day boundaries", () => {
  const today = getDateRangeIST("today");
  const todayDate = getTodayDateIST();

  assert.ok(today);
  assert.equal(today.from.toISOString(), new Date(`${todayDate}T00:00:00+05:30`).toISOString());
  assert.equal(today.to.getTime() - today.from.getTime(), 24 * 60 * 60 * 1000 - 1);
  const last3days = getDateRangeIST("last3days");
  assert.ok(last3days);
  assert.equal(last3days.to.getTime() - last3days.from.getTime(), 3 * 24 * 60 * 60 * 1000 - 1);
  assert.equal(getDateRangeIST("invalid"), null);
});

test("user and bid query schemas accept ISO date boundaries and filters", () => {
  const users = GetUsersQueryParams.safeParse({
    page: "2",
    search: "user",
    minBalance: "0.01",
    joinedAfter: "2025-01-02T18:30:00.000Z",
    joinedBefore: "2025-01-03T18:29:59.999Z",
  });
  const bids = GetBidsQueryParams.safeParse({
    page: "2",
    limit: "20",
    status: "won",
    marketName: "Kalyan",
    userName: "User",
    userPhone: "987",
    createdAfter: "2025-01-02T18:30:00.000Z",
    createdBefore: "2025-01-03T18:29:59.999Z",
  });

  assert.equal(users.success, true);
  assert.equal(bids.success, true);
});
