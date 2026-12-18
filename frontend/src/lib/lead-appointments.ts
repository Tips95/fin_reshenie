import type { QuestionnaireBrief } from "./types";

type Visit = Pick<QuestionnaireBrief, "appointment_at" | "showed_at" | "lead_status">;

export function hasOpenAppointment(item: Visit): boolean {
  return Boolean(item.appointment_at) && !item.showed_at &&
    item.lead_status !== "converted" && item.lead_status !== "unqualified";
}

export function isLeadAppointmentDue(item: Visit, today: string): boolean {
  return hasOpenAppointment(item) && item.appointment_at?.slice(0, 10) === today;
}

export function appointmentQueues(items: QuestionnaireBrief[], today: string) {
  const upcoming = items.filter(item => hasOpenAppointment(item) && item.appointment_at!.slice(0, 10) >= today);
  upcoming.sort((a, b) =>
    a.appointment_at!.localeCompare(b.appointment_at!) ||
    (a.appointment_time || "99:99").localeCompare(b.appointment_time || "99:99") ||
    b.created_at.localeCompare(a.created_at));
  return { upcoming, today: upcoming.filter(item => isLeadAppointmentDue(item, today)) };
}
