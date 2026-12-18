// node --experimental-strip-types --test scripts/lead-appointments.test.mjs
import assert from "node:assert/strict";
import test from "node:test";
import { appointmentQueues, isLeadAppointmentDue } from "../src/lib/lead-appointments.ts";

const day = "2026-12-18";

function lead(id, fields = {}) {
  return {
    id, lead_status: "in_progress", appointment_at: day, appointment_time: null,
    appointment_confirmed_at: null, showed_at: null, client_id: null,
    created_at: "2026-12-17T10:00:00Z", ...fields,
  };
}

test("today's questionnaires and funnel include the same pending visits", () => {
  const rows = [
    lead("linked", { client_id: "client", appointment_time: "15:00" }),
    lead("untimed"),
    lead("confirmed", { appointment_confirmed_at: "2026-12-17T15:00:00Z", appointment_time: "09:00" }),
    lead("yesterday", { appointment_at: "2026-12-17" }),
    lead("tomorrow", { appointment_at: "2026-12-19", appointment_time: "08:00" }),
    lead("cancelled", { appointment_at: null }),
    lead("arrived", { showed_at: "2026-12-18T09:00:00Z" }),
    lead("closed", { lead_status: "converted" }),
    lead("lost", { lead_status: "unqualified" }),
  ];
  const { today, upcoming } = appointmentQueues(rows, day);
  assert.deepEqual(today.map(row => row.id), ["confirmed", "linked", "untimed"]);
  assert.deepEqual(upcoming.map(row => row.id), ["confirmed", "linked", "untimed", "tomorrow"]);
  assert.deepEqual(new Set(today), new Set(rows.filter(row => isLeadAppointmentDue(row, day))));
});

test("rescheduling, Moscow date rollover and arrival update both queues", () => {
  const item = lead("one");
  assert.equal(appointmentQueues([item], day).today.length, 1);
  item.appointment_at = "2026-12-19";
  assert.equal(appointmentQueues([item], day).today.length, 0);
  assert.equal(appointmentQueues([item], "2026-12-19").today.length, 1);
  item.showed_at = "2026-12-19T10:00:00Z";
  assert.deepEqual(appointmentQueues([item], "2026-12-19"), { today: [], upcoming: [] });
});
