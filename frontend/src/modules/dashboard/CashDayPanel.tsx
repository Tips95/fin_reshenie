"use client";

import Link from "next/link";
import { useSearchParams } from "next/navigation";
import { Suspense, useEffect, useRef, useState } from "react";

import { Button, Input } from "@/components/ui";
import { ApiRequestError, dashboardApi } from "@/lib/api-client";
import { formatDate, formatDateTime, paymentMethods as methods, todayIsoDate } from "@/lib/format";
import { watchReceipts } from "@/lib/receipt-events";
import type { CashDayLine, CashDayReport, CashDaySnapshot, CashDayVersion } from "@/lib/types";

const rubles = new Intl.NumberFormat("ru-RU", {
  style: "currency",
  currency: "RUB",
  minimumFractionDigits: 0,
  maximumFractionDigits: 2,
});
const money = (value: string | number) => rubles.format(Number(value));

function lineHref(line: CashDayLine): string | null {
  if (line.civil_case_id) return `/civil-cases/${line.civil_case_id}`;
  if (line.client_id) return `/clients/${line.client_id}`;
  return null;
}

function describe(line: CashDayLine) {
  return [
    line.title,
    line.kind_label,
    money(line.amount),
    line.period_month?.slice(0, 7),
    methods[line.payment_method],
    line.comment,
  ]
    .filter(Boolean)
    .join(" · ");
}

function Balances({ data }: { data: CashDaySnapshot }) {
  return (
    <div className="space-y-1 text-sm tabular-nums">
      <p>
        На начало {money(data.opening_balance)} · Расход {money(data.expense_total)} · Итог{" "}
        {money(data.closing_balance)}
      </p>
      <p className="type-hint">
        {(Object.keys(methods) as CashDayLine["payment_method"][])
          .map((key) => `${methods[key]} ${money(data.by_method[key])}`)
          .join(" · ")}
      </p>
    </div>
  );
}

function Version({ item }: { item: CashDayVersion }) {
  return (
    <div className="space-y-1 border-t border-border pt-2 text-sm">
      <p className="type-hint">
        № {item.version} · {formatDateTime(item.checked_at)} · {item.checked_by_name || "Автор неизвестен"}
      </p>
      <p className="tabular-nums">
        Факт {money(item.counted_amount)}
        {item.system_total != null && item.difference != null
          ? ` · Система ${money(item.system_total)} · Разница ${money(item.difference)}`
          : " · В старой сверке сумма системы не сохранялась"}
      </p>
      {item.reason && <p className="break-words">Причина: {item.reason}</p>}
      {item.note && <p className="break-words">{item.note}</p>}
      {item.snapshot && (
        <details>
          <summary className="cursor-pointer text-muted">Операции на момент сверки</summary>
          <Balances data={item.snapshot} />
          {[...item.snapshot.lines, ...item.snapshot.expenses].map((line) => (
            <p className="break-words" key={line.id}>
              {describe(line)}
            </p>
          ))}
        </details>
      )}
    </div>
  );
}

function DayReport({
  day,
  saving,
  setSaving,
  expanded,
}: {
  day: string;
  saving: boolean;
  setSaving: (value: boolean) => void;
  expanded: boolean;
}) {
  const [report, setReport] = useState<CashDayReport | null>(null);
  const [counted, setCounted] = useState("");
  const [note, setNote] = useState("");
  const [reason, setReason] = useState("");
  const [recheck, setRecheck] = useState(false);
  const [reload, setReload] = useState(0);
  const pending = useRef(false);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => watchReceipts(() => {
    if (!pending.current) setReload(n => n + 1);
  }), []);

  useEffect(() => {
    let active = true;
    dashboardApi
      .cashDay(day)
      .then((data) => {
        if (!active || pending.current) return;
        if (data.day !== day) throw new Error();
        setReport(data);
      })
      .catch((err) => {
        if (active) setError(err instanceof ApiRequestError ? err.message : "Не удалось загрузить сверку");
      });
    return () => {
      active = false;
    };
  }, [day, reload]);

  function reset() {
    setCounted("");
    setReason("");
    setNote("");
    setRecheck(false);
    setError(null);
  }

  const last = report?.versions[0];
  const amount = counted.replace(/\s/g, "").replace(",", ".");
  const valid = /^-?\d{1,10}(\.\d{1,2})?$/.test(amount);
  const difference =
    valid && report ? Math.round((Number(amount) - Number(report.system_total)) * 100) / 100 : null;
  const explain = !last && difference !== null && difference !== 0;
  const canSave = valid && !saving && (!explain || !!note.trim()) && (!last || (recheck && !!reason.trim()));
  async function save() {
    if (pending.current || !canSave || !report || report.day !== day) return;
    pending.current = true;
    setSaving(true);
    setError(null);
    try {
      const data = await dashboardApi.saveCashDay({
        day,
        token: report.token,
        counted_amount: amount,
        note: note.trim() || null,
        action: last ? "recheck" : "close",
        reason: reason.trim() || null,
      });
      setReport(data);
      reset();
    } catch (err) {
      if (err instanceof ApiRequestError && err.status === 409) setReport(null);
      setError(err instanceof ApiRequestError ? err.message : "Не удалось записать сверку");
    } finally {
      pending.current = false;
      setSaving(false);
    }
  }

  if (!report)
    return error ? (
      <div className="space-y-2">
        <p className="alert-danger">{error}</p>
        <Button
          onClick={() => {
            reset();
            setReload((n) => n + 1);
          }}
        >
          Обновить сверку
        </Button>
      </div>
    ) : (
      <p className="type-hint">Загрузка…</p>
    );

  const matched = difference === 0;
  const previousOpening = last?.snapshot?.opening_balance;
  const openingChanged = previousOpening != null && previousOpening !== report.opening_balance;
  const movements = [...report.lines, ...report.expenses];
  const changed = openingChanged || report.changes.length > 0;
  const discrepancy = last?.difference != null && Number(last.difference) !== 0 ? last.difference : null;

  return (
    <>
      <div className="flex flex-wrap items-center gap-x-4 gap-y-1 text-[13px] tabular-nums max-lg:row-start-2">
        <span>
          Приход <strong>{money(report.system_total)}</strong>
        </span>
        <span>
          Расход <strong>{money(report.expense_total)}</strong>
        </span>
        {changed && <strong className="text-status-danger-text">Изменения после сверки</strong>}
        {discrepancy && <strong className="text-status-danger-text">Расхождение {money(discrepancy)}</strong>}
        {!changed && !discrepancy && (
          <span className={last ? "text-status-success-text" : "text-muted"}>
            {last ? "День закрыт" : "День открыт"}
          </span>
        )}
      </div>
      <div
        id="cash-day-details"
        hidden={!expanded}
        className="col-span-full space-y-3 border-t border-border pt-3"
      >
        <p className="type-hint">
          Сверяем приход за вычетом возвратов. Расходы и начальный остаток влияют только на итог кассы.
        </p>
        <Balances data={report} />
        {changed && (
          <div className="alert-danger break-words">
            <strong>После сверки изменено</strong>
            {openingChanged && (
              <p>
                На начало: {money(previousOpening)} → {money(report.opening_balance)}
              </p>
            )}
            {report.changes.map(({ before, after, changed_by_name, changed_at }) => (
              <p key={before?.id ?? after?.id}>
                {before && after && `${describe(before)} → ${describe(after)}`}
                {before && !after && `Убрано из дня: ${describe(before)}`}
                {!before && after && `Добавлено: ${describe(after)}`}
                {changed_by_name && changed_at && ` · ${changed_by_name}, ${formatDateTime(changed_at)}`}
              </p>
            ))}
          </div>
        )}
        <div className="overflow-x-auto">
          <table className="data-table table-cards">
            <thead>
              <tr>
                <th>Кто</th>
                <th>Операция</th>
                <th>Комментарий</th>
                <th className="text-right">Сумма</th>
              </tr>
            </thead>
            <tbody>
              {movements.length === 0 && (
                <tr>
                  <td colSpan={4} className="type-hint" data-label="Операции">
                    За {formatDate(report.day)} операций нет.
                  </td>
                </tr>
              )}
              {movements.map((line) => {
                const href = lineHref(line);
                const negative = Number(line.amount) < 0;
                return (
                  <tr key={line.id}>
                    <td data-label="Кто">
                      {href ? (
                        <Link href={href} className="link-brand">
                          {line.title}
                        </Link>
                      ) : (
                        line.title
                      )}
                    </td>
                    <td data-label="Операция" className="text-muted">
                      {line.kind_label}
                      <p className="type-hint">
                        {line.period_month?.slice(0, 7) ?? methods[line.payment_method]}
                      </p>
                    </td>
                    <td data-label="Комментарий" className="text-muted">
                      {line.comment || "—"}
                    </td>
                    <td
                      data-label="Сумма"
                      className={`text-right tabular-nums ${negative ? "text-status-danger-text" : ""}`}
                    >
                      {money(line.amount)}
                    </td>
                  </tr>
                );
              })}
            </tbody>
          </table>
        </div>

        {error && <p className="alert-danger">{error}</p>}
        <fieldset disabled={saving} className="flex flex-wrap items-end gap-3">
          <div className="min-w-[12rem]">
            <p className="type-hint">Приход по системе</p>
            <p className="text-lg font-semibold tabular-nums">{money(report.system_total)}</p>
          </div>
          {last && !recheck ? (
            <>
              <span className="text-sm font-medium">День закрыт</span>
              <Button variant="secondary" onClick={() => setRecheck(true)}>
                Повторная сверка
              </Button>
              <Button
                variant="ghost"
                onClick={() => {
                  setReport(null);
                  setReload((n) => n + 1);
                }}
              >
                Обновить
              </Button>
            </>
          ) : (
            <>
              <label>
                <span className="type-hint">Пересчитали</span>
                <Input
                  inputMode="decimal"
                  value={counted}
                  onChange={(e) => setCounted(e.target.value)}
                  placeholder="0"
                />
              </label>
              <label className="min-w-[12rem] flex-1">
                <span className="type-hint">{explain ? "Причина расхождения *" : "Комментарий"}</span>
                <Input
                  required={explain}
                  maxLength={2000}
                  value={note}
                  onChange={(e) => setNote(e.target.value)}
                />
              </label>
              {last && (
                <label className="min-w-[12rem] flex-1">
                  <span className="type-hint">
                    {difference ? "Причина повторной сверки и расхождения *" : "Причина повторной сверки *"}
                  </span>
                  <Input
                    required
                    maxLength={2000}
                    value={reason}
                    onChange={(e) => setReason(e.target.value)}
                  />
                </label>
              )}
              <Button type="button" onClick={() => void save()} disabled={!canSave}>
                {saving ? "Запись…" : last ? "Сверить повторно" : "Закрыть день"}
              </Button>
              {last && (
                <Button variant="ghost" onClick={reset}>
                  Отмена
                </Button>
              )}
            </>
          )}
          {difference != null && (
            <p
              className={`text-sm font-semibold ${matched ? "text-status-success-text" : "text-status-danger-text"}`}
            >
              {matched
                ? "Суммы сходятся"
                : difference > 0
                  ? `В пересчёте больше на ${money(difference)}`
                  : `В пересчёте меньше на ${money(Math.abs(difference))}`}
            </p>
          )}
        </fieldset>
        {last && <Version item={last} />}
        {report.versions.length > 1 && (
          <details className="space-y-2">
            <summary className="cursor-pointer text-sm">
              Предыдущие сверки ({report.versions.length - 1})
            </summary>
            {report.versions.slice(1).map((item) => (
              <Version key={item.version} item={item} />
            ))}
          </details>
        )}
      </div>
    </>
  );
}

export function CashDayPanel() {
  return (
    <Suspense fallback={null}>
      <CashDaySelection />
    </Suspense>
  );
}

function CashDaySelection() {
  const target = useSearchParams().get("cash_day");
  const selected = target && /^\d{4}-\d{2}-\d{2}$/.test(target) ? target : null;
  const [day, setDay] = useState(() => selected ?? todayIsoDate());
  const [saving, setSaving] = useState(false);
  const [expanded, setExpanded] = useState(Boolean(selected));
  useEffect(() => {
    if (!selected) return;
    setDay(selected);
    setExpanded(true);
    document.getElementById("dash-cash-day")?.scrollIntoView({ block: "start" });
  }, [selected]);

  return (
    <section
      id="dash-cash-day"
      className="panel grid grid-cols-1 items-center gap-x-5 gap-y-2 px-4 py-3 lg:grid-cols-[auto_minmax(0,1fr)_auto]"
    >
      <div className="flex flex-wrap items-center justify-between gap-2">
        <h2 className="text-[15px] font-semibold tracking-tight">Сверка за день</h2>
        <Input
          type="date"
          aria-label="День сверки"
          value={day}
          disabled={saving}
          onChange={(event) => setDay(event.target.value)}
          className="w-40 max-lg:[&>[role=dialog]]:left-auto max-lg:[&>[role=dialog]]:right-0"
        />
      </div>
      <Button
        type="button"
        variant="secondary"
        className="lg:col-start-3 lg:row-start-1"
        aria-expanded={expanded}
        aria-controls="cash-day-details"
        disabled={saving}
        onClick={() => setExpanded(!expanded)}
      >
        {expanded ? "Свернуть" : "Открыть сверку"}
      </Button>
      {/^\d{4}-\d{2}-\d{2}$/.test(day) ? (
        <DayReport key={day} day={day} saving={saving} setSaving={setSaving} expanded={expanded} />
      ) : (
        <p className="type-hint">Выберите дату</p>
      )}
    </section>
  );
}
