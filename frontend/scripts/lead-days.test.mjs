// node --experimental-strip-types --test scripts/lead-days.test.mjs
import assert from "node:assert/strict";
import test from "node:test";
import { emptyLeadFilters, groupLeadDays, leadDay, matchesLead, processingOf } from "../src/lib/lead-days.ts";

const lead = {
  id: "1", lead_status: "new", created_at: "2026-12-27T21:00:00Z", pool_intake: true, pool_accepted_at: null,
  assigned_manager_id: "A", lead_source: "Сайт", call_attempts: 0,
};
const accepted = { ...lead, id: "2", lead_status: "in_progress", pool_accepted_at: "2026-12-29T05:30:00Z" };
const older = { ...lead, id: "3", created_at: "2026-12-27T20:59:59" };

test("Moscow midnight and acceptance without a call use the intake day", () => {
  assert.equal(leadDay(lead), "2026-12-28");
  assert.equal(leadDay(older), "2026-12-27");
  assert.equal(leadDay({ ...lead, created_at: "2026-12-28T01:00:00+05:00" }), "2026-12-27");
  assert.equal(processingOf({ ...lead, call_attempts: 1 }), "waiting");
  assert.equal(processingOf({ ...accepted, lead_status: "new" }), "waiting");
  assert.equal(processingOf(accepted), "accepted");
  const manual = { ...accepted, pool_intake: false };
  assert.equal(processingOf(manual), "manual");
  assert.deepEqual(groupLeadDays([lead, manual])[0].counts, { total: 1, accepted: 0, waiting: 1, manual: 1 });
});

test("day totals precede pagination and retain queue ordering and target", () => {
  const rows = groupLeadDays([older, lead, accepted]);
  assert.deepEqual(rows.map(row => row.lead.id), ["1", "2", "3"]);
  assert.deepEqual(rows.map(row => row.first), [true, false, true]);
  assert.deepEqual(rows.slice(1, 2)[0].counts, { total: 2, accepted: 1, waiting: 1, manual: 0 });
  assert.equal(groupLeadDays([lead, older], older.id)[0].day, "2026-12-27");
});

test("date range, manager, source and processing are combined", () => {
  const filters = { ...emptyLeadFilters, from: "2026-12-28", to: "2026-12-28", source: "Сайт", manager: "A", processing: "accepted" };
  assert.ok(matchesLead(accepted, filters));
  assert.ok(!matchesLead(lead, filters));
  assert.ok(!matchesLead({ ...accepted, created_at: older.created_at }, filters));
  assert.ok(!matchesLead({ ...accepted, assigned_manager_id: "B" }, filters));
  assert.ok(!matchesLead({ ...accepted, lead_source: null }, filters));
  assert.ok(matchesLead(older, emptyLeadFilters));
});
