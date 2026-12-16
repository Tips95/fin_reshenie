export function formatRemaining(deadlineIso: string, now: number): string {
  const left = new Date(deadlineIso).getTime() - now;
  if (!Number.isFinite(left) || left <= 0) return "время вышло";
  const total = Math.ceil(left / 1000);
  const minutes = Math.floor(total / 60);
  const seconds = total % 60;
  return `${minutes}:${String(seconds).padStart(2, "0")}`;
}

export function remainingMs(deadlineIso: string | null | undefined, now: number): number | null {
  if (!deadlineIso) return null;
  const left = new Date(deadlineIso).getTime() - now;
  return Number.isFinite(left) ? left : null;
}

export function formatAcceptDelay(assigned?: string | null, accepted?: string | null): string | null {
  if (!assigned || !accepted) return null;
  const ms = new Date(accepted).getTime() - new Date(assigned).getTime();
  if (!Number.isFinite(ms) || ms < 0) return "в работе";
  const minutes = Math.round(ms / 60000);
  if (minutes < 1) return "закреплён меньше чем за минуту";
  return `закреплён за ${minutes} мин`;
}
