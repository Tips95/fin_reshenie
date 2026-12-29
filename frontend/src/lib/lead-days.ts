import type { QuestionnaireBrief as Lead } from "./types";

export type LeadFilters = {
  from: string;
  to: string;
  processing: "" | "accepted" | "waiting" | "manual";
  source: string;
  manager: string;
};

export const emptyLeadFilters: LeadFilters = {
  from: "", to: "", processing: "", source: "", manager: "",
};

const moscow = new Intl.DateTimeFormat("sv-SE", {
  timeZone: "Europe/Moscow", year: "numeric", month: "2-digit", day: "2-digit",
});

export function leadDay(lead: Lead) {
  const stamp = lead.created_at;
  // SQLite can return UTC timestamps without an offset.
  return moscow.format(new Date(/(Z|[+-]\d\d:\d\d)$/i.test(stamp) ? stamp : stamp + "Z"));
}

export function processingOf(lead: Lead) {
  if (!lead.pool_intake) return "manual";
  // A supervisor can pin a new lead to a manager without the manager taking it.
  return lead.pool_accepted_at && lead.lead_status !== "new" ? "accepted" : "waiting";
}

export function matchesLead(lead: Lead, filters: LeadFilters) {
  if (filters.source && filters.source !== (lead.lead_source?.trim() || "Без источника")) return false;
  if (filters.manager && filters.manager !== (lead.assigned_manager_id || "none")) return false;
  if (filters.processing && processingOf(lead) !== filters.processing) return false;
  if (!filters.from && !filters.to) return true;
  const day = leadDay(lead);
  return (!filters.from || day >= filters.from) && (!filters.to || day <= filters.to);
}

export type DayCounts = { total: number; accepted: number; waiting: number; manual: number };
export const zeroCounts: DayCounts = { total: 0, accepted: 0, waiting: 0, manual: 0 };

export function countLead(counts: DayCounts, lead: Lead) {
  const state = processingOf(lead);
  if (state !== "manual") counts.total++;
  counts[state]++;
}

// Group before pagination. Keep the queue's deadline order inside each day.
export function groupLeadDays(leads: Lead[], target?: string | null) {
  const days = new Map<string, { counts: DayCounts; leads: Lead[] }>();
  let pinned = "";
  for (const lead of leads) {
    const day = leadDay(lead);
    if (lead.id === target) pinned = day;
    let group = days.get(day);
    if (!group) {
      group = { counts: { ...zeroCounts }, leads: [] };
      days.set(day, group);
    }
    countLead(group.counts, lead);
    group.leads.push(lead);
  }
  return Array.from(days.keys())
    .sort((a, b) => Number(b === pinned) - Number(a === pinned) || b.localeCompare(a))
    .flatMap(day => {
      const group = days.get(day)!;
      return group.leads.map((lead, index) => ({ lead, day, counts: group.counts, first: index === 0 }));
    });
}
