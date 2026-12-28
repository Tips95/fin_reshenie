"use client";

import { useEffect, useRef, useState } from "react";
import { useRouter } from "next/navigation";

import { Button, Modal, Toast } from "@/components/ui";
import { AcceptLeadForm } from "@/modules/questionnaires/AcceptLeadForm";
import { ApiRequestError, questionnairesApi } from "@/lib/api-client";
import { formatRemaining, remainingMs } from "@/lib/lead-clock";
import { formatPhoneDisplay, phoneToTelHref } from "@/lib/phone";
import type { PoolLeadAccept } from "@/lib/types";
import { useAuth } from "@/modules/auth/AuthProvider";
import { LeadRefreshError, notifyLeadChange, useLeadPool } from "./useLeadPool";

const SNOOZE_MS = 45_000;

function ding() {
  const AudioCtx = window.AudioContext || (window as Window & { webkitAudioContext?: typeof AudioContext }).webkitAudioContext;
  if (!AudioCtx) return;
  const ctx = new AudioCtx();
  const osc = ctx.createOscillator();
  const gain = ctx.createGain();
  osc.frequency.value = 880;
  gain.gain.setValueAtTime(0.05, ctx.currentTime);
  gain.gain.exponentialRampToValueAtTime(0.001, ctx.currentTime + 0.18);
  osc.connect(gain);
  gain.connect(ctx.destination);
  osc.start();
  osc.stop(ctx.currentTime + 0.18);
  osc.onended = () => void ctx.close();
}

export function LeadArrivalAlert() {
  const router = useRouter();
  const { user } = useAuth();
  const [error, setError] = useState<{ id: string; message: string } | null>(null);
  const [now, setNow] = useState(() => Date.now());
  const [hiddenUntil, setHiddenUntil] = useState(0);
  const [accepted, setAccepted] = useState("");
  const [busy, setBusy] = useState(false);
  const seen = useRef<Set<string>>(new Set());
  const role = user?.role;
  const watches = role === "manager" || role === "head_manager" || role === "owner";

  const pool = useLeadPool(watches);
  const pending = (pool.data ?? []).filter(
    (row) => row.pool_intake && row.assigned_manager_id === user?.id &&
      !row.pool_accepted_at && !row.appointment_at && !row.showed_at,
  );

  useEffect(() => {
    if (pending.length === 0) return;
    setNow(Date.now());
    const tick = window.setInterval(() => setNow(Date.now()), 1000);
    return () => window.clearInterval(tick);
  }, [pending.length]);

  const current = pending.sort((left, right) => {
    const leftAt = left.pool_accept_deadline ? new Date(left.pool_accept_deadline).getTime() : Number.MAX_SAFE_INTEGER;
    const rightAt = right.pool_accept_deadline ? new Date(right.pool_accept_deadline).getTime() : Number.MAX_SAFE_INTEGER;
    return leftAt - rightAt;
  })[0];

  useEffect(() => {
    if (!current || now < hiddenUntil) return;
    if (seen.current.has(current.id)) return;
    seen.current.add(current.id);
    try {
      ding();
    } catch {
      /* звук недоступен, пока страница не получила жест пользователя */
    }
  }, [current, hiddenUntil, now]);

  if (!current || now < hiddenUntil) {
    return accepted ? <Toast tone="success" message={accepted + " · Лид закреплён за вами"} onClose={() => setAccepted("")} /> : null;
  }

  async function accept(result?: PoolLeadAccept) {
    if (busy) return;
    setBusy(true);
    setError(null);
    try {
      const updated = result
        ? await questionnairesApi.acceptPool(current.id, result)
        : await questionnairesApi.pinPool(current.id);
      pool.updateLead(updated);
      seen.current.delete(current.id);
      setAccepted(current.full_name || current.phone);
    } catch (reason) {
      setError({
        id: current.id,
        message: reason instanceof ApiRequestError ? reason.message : "Не удалось принять лид",
      });
    } finally {
      setBusy(false);
      notifyLeadChange();
    }
  }

  const tel = phoneToTelHref(current.phone);
  const left = current.pool_accept_deadline
    ? formatRemaining(current.pool_accept_deadline, now)
    : null;
  const urgent = remainingMs(current.pool_accept_deadline, now);
  const others = pending.length - 1;

  return (
    <Modal
      open
      title="Новый лид"
      description={
        left
          ? "Примите лид за 20 минут. Таймер остановится, а итог звонка можно будет записать позже во «Входящих»."
          : "Лид передан вам. Возьмите его в работу."
      }
      onClose={() => { if (!busy) setHiddenUntil(Date.now() + SNOOZE_MS); }}
    >
      <p className="text-base font-semibold text-foreground">{current.full_name}</p>
      <LeadRefreshError query={pool} />
      {error?.id === current.id ? <p className="alert-danger">{error.message}</p> : null}
      {current.lead_source ? <p className="text-xs text-muted">Источник: {current.lead_source}</p> : null}
      <p className="mt-1 text-sm">
        {tel ? (
          <a href={tel} className="text-brand-700 hover:underline">
            Позвонить · {formatPhoneDisplay(current.phone)}
          </a>
        ) : (
          formatPhoneDisplay(current.phone)
        )}
      </p>
      {current.notes ? <p className="mt-2 text-sm text-muted">{current.notes}</p> : null}
      {left ? (
        <p className={`mt-3 text-sm font-semibold tabular-nums ${urgent !== null && urgent < 5 * 60 * 1000 ? "text-danger" : "text-foreground"}`}>
          Осталось {left}
        </p>
      ) : null}
      {others > 0 ? <p className="mt-1 text-xs text-muted">Ещё без принятия: {others}</p> : null}
      <div className="mt-4">
        <Button type="button" className="w-full" disabled={busy} onClick={() => void accept()}>
          {busy ? "Сохраняем…" : "Принять в работу"}
        </Button>
        <details key={current.id} className="mt-3 text-sm">
          <summary className="cursor-pointer font-medium text-brand-700">Уже позвонили? Записать итог</summary>
          <div className="mt-2">
            <AcceptLeadForm busy={busy} onSubmit={payload => void accept(payload)} />
          </div>
        </details>
        <Button
          className="mt-2"
          disabled={busy}
          variant="ghost"
          onClick={() => {
            setHiddenUntil(Date.now() + SNOOZE_MS);
            router.push(`/leads?lead_id=${current.id}`);
          }}
        >
          Открыть лиды
        </Button>
      </div>
    </Modal>
  );
}
