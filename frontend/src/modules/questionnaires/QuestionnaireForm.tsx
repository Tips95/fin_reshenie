"use client";

import { useParams } from "next/navigation";
import { useCallback, useEffect, useRef, useState, type ReactNode } from "react";

import { Button, FormField, Input, PhoneInput, Select } from "@/components/ui";
import { apiFetch, ApiRequestError } from "@/lib/api-client";
import { filterDecimalInput, filterPersonName, hasErrors } from "@/lib/validation";
import { addDaysIsoDate, formatDateTime, todayIsoDate } from "@/lib/format";
import { canUseQuestionnaires, isCallOperator, isRemoteAgent } from "@/lib/organization-features";
import { useAuth } from "@/modules/auth/AuthProvider";
import {
  addDebtRow,
  hadRegisteredMarriage,
  hasAnyProperty,
  hasSpouse,
  questionnaireCompleteness,
  removeDebtRow,
  validateQuestionnaireForm,
  type QuestionnaireFormValue,
} from "@/modules/questionnaires/defaults";
import {
  QuestionRow,
  SaveBar,
  SectionCard,
  YesNo,
  fieldClass,
  textareaClass,
} from "@/modules/questionnaires/form-ui";

type DraftStamp = { version: string; updated_at: string };
type Draft = DraftStamp & { data: Partial<QuestionnaireFormValue> };

function DraftBar({ path, value, dirty, saving, restore }: {
  path: string;
  value: QuestionnaireFormValue;
  dirty: boolean;
  saving: boolean;
  restore: (form: QuestionnaireFormValue) => void;
}) {
  const [pending, setPending] = useState<Draft | null>(null);
  const [ready, setReady] = useState(false);
  const [savedAt, setSavedAt] = useState("");
  const [error, setError] = useState("");
  const [reload, setReload] = useState(0);
  const [busy, setBusy] = useState(false);
  const version = useRef<string | null>(null);
  const baseline = useRef(value);
  const skipped = useRef<QuestionnaireFormValue | null>(null);
  const queue = useRef(Promise.resolve());
  const flush = useRef<(() => void) | null>(null);
  const wasDirty = useRef(false);

  useEffect(() => {
    const controller = new AbortController();
    apiFetch<Draft | null>(path, { signal: controller.signal })
      .then((draft) => {
        if (controller.signal.aborted) return;
        version.current = draft?.version ?? null;
        setPending(draft);
        setSavedAt(draft?.updated_at ?? "");
        setReady(true);
        setError("");
      })
      .catch(() => {
        if (!controller.signal.aborted) setError("Не удалось проверить черновик. Автосохранение приостановлено.");
      });
    return () => controller.abort();
  }, [path, reload]);

  // Serialize updates and deletion, including a submit while autosave is in flight.
  const write = useCallback((data: Partial<QuestionnaireFormValue> | null) => {
    setBusy(true);
    const request = queue.current.then(async () => {
      if (data) {
        const stamp = await apiFetch<DraftStamp>(path, {
          method: "PUT",
          body: JSON.stringify({ version: version.current, data }),
        });
        version.current = stamp.version;
        setSavedAt(stamp.updated_at);
      } else if (version.current) {
        await apiFetch(`${path}?version=${version.current}`, { method: "DELETE" });
        version.current = null;
        setSavedAt("");
        setPending(null);
      }
      setError("");
    }).catch((cause) => {
      setReady(false);
      setError(cause instanceof ApiRequestError && cause.status === 409
        ? cause.message : "Не удалось обновить черновик. Изменения остались в форме.");
    }).finally(() => {
      if (queue.current === request) setBusy(false);
    });
    queue.current = request;
  }, [path]);

  useEffect(() => {
    function sendPending() { flush.current?.(); }
    window.addEventListener("pagehide", sendPending);
    return () => {
      window.removeEventListener("pagehide", sendPending);
      sendPending();
    };
  }, []);

  useEffect(() => {
    flush.current = null;
    if (!dirty) {
      baseline.current = value;
      if (wasDirty.current && !pending) write(null);
      wasDirty.current = false;
      return;
    }
    if (!ready || pending || skipped.current === value) return;
    wasDirty.current = true;
    // Only store edited fields. Never restore a stale client link or lead-panel appointment.
    const changes = Object.fromEntries(Object.entries(value).filter(([key, field]) => {
      if (key === "client_id") return false;
      if (!path.endsWith("/new") && key.startsWith("appointment_")) return false;
      return JSON.stringify(field) !== JSON.stringify(baseline.current[key as keyof QuestionnaireFormValue]);
    }));
    flush.current = () => {
      flush.current = null;
      write(Object.keys(changes).length ? changes : null);
    };
    const timer = window.setTimeout(() => flush.current?.(), 700);
    return () => window.clearTimeout(timer);
  }, [dirty, path, pending, ready, value, write]);

  if (!ready && !error) return null;
  if (!error && !dirty && !savedAt && !busy) return null;
  return (
    <div className="flex flex-wrap items-center gap-2 rounded-lg border border-border bg-surface px-3 py-2 text-xs">
      <span role="status" className="mr-auto text-muted">
        {error || (busy ? "Обновляем черновик…" : pending ? `Есть черновик от ${formatDateTime(savedAt)}`
          : savedAt ? `Черновик сохранён ${formatDateTime(savedAt)}` : "Черновик виден только вам")}
      </span>
      {error ? (
        <Button type="button" size="sm" variant="secondary" disabled={busy} onClick={() => setReload((n) => n + 1)}>
          Проверить снова
        </Button>
      ) : (
        <>
          {pending && (
            <Button type="button" size="sm" disabled={saving || busy} onClick={() => {
              if (dirty && !window.confirm("Заменить изменённые поля данными черновика?")) return;
              restore({ ...value, ...pending.data, client_id: value.client_id });
              setPending(null);
            }}>Восстановить</Button>
          )}
          {savedAt && (
            <Button type="button" size="sm" variant="ghost" disabled={saving || busy} onClick={() => {
              if (!window.confirm("Удалить черновик? Заполненные поля останутся в форме.")) return;
              skipped.current = value;
              flush.current = null;
              write(null);
            }}>Удалить черновик</Button>
          )}
        </>
      )}
    </div>
  );
}

export function QuestionnaireForm({
  value,
  onChange,
  onSubmit,
  saving,
  submitLabel,
  extraActions,
  dirty = true,
  onDiscard,
  showAppointmentInContacts = true,
  hideHistoryHint = false,
}: {
  value: QuestionnaireFormValue;
  onChange: (next: QuestionnaireFormValue) => void;
  onSubmit: () => void;
  saving: boolean;
  submitLabel: string;
  extraActions?: ReactNode;
  dirty?: boolean;
  onDiscard?: () => void;
  showAppointmentInContacts?: boolean;
  hideHistoryHint?: boolean;
}) {
  const [errors, setErrors] = useState<Record<string, string>>({});
  const { user } = useAuth();
  const { id } = useParams<{ id?: string }>();
  const draftPath = user && canUseQuestionnaires(user) && !isRemoteAgent(user) && !isCallOperator(user)
    ? `/workspace/drafts/${user.id}/questionnaires/${id ?? "new"}` : null;
  const married = hasSpouse(value);
  const showSpouseProperty = hadRegisteredMarriage(value);
  const showEncumbrance = hasAnyProperty(value);
  const progress = questionnaireCompleteness(value);
  const ready = progress.filled === progress.total;

  function patch(partial: Partial<QuestionnaireFormValue>) {
    const next = { ...value, ...partial };
    onChange(next);
    if (hasErrors(errors)) {
      setErrors(validateQuestionnaireForm(next, showAppointmentInContacts));
    }
  }

  function setMarriage(is_married: boolean) {
    if (is_married) {
      patch({ is_married, was_divorced: null, divorce_info: "" });
      return;
    }
    patch({ is_married, income_spouse: "" });
  }

  function setDebtorProperty(has_property_debtor: boolean) {
    const nextHasAny =
      has_property_debtor || (showSpouseProperty && value.has_property_spouse === true);
    patch({
      has_property_debtor,
      property_debtor: has_property_debtor ? value.property_debtor : "",
      has_property_encumbrance: nextHasAny ? value.has_property_encumbrance : false,
      property_encumbrance_details: nextHasAny ? value.property_encumbrance_details : "",
    });
  }

  function setSpouseProperty(has_property_spouse: boolean) {
    const nextHasAny = value.has_property_debtor === true || has_property_spouse;
    patch({
      has_property_spouse,
      property_spouse: has_property_spouse ? value.property_spouse : "",
      has_property_encumbrance: nextHasAny ? value.has_property_encumbrance : false,
      property_encumbrance_details: nextHasAny ? value.property_encumbrance_details : "",
    });
  }

  function scrollToFirstError(nextErrors: Record<string, string>) {
    const first = Object.keys(nextErrors)[0];
    if (!first) return;
    window.requestAnimationFrame(() => {
      document.querySelector(`[data-field="${first}"]`)?.scrollIntoView({
        behavior: "smooth",
        block: "center",
      });
    });
  }

  return (
    <form
      className="space-y-4 pb-4"
      onSubmit={(event) => {
        event.preventDefault();
        const nextErrors = validateQuestionnaireForm(value, showAppointmentInContacts);
        setErrors(nextErrors);
        if (hasErrors(nextErrors)) {
          scrollToFirstError(nextErrors);
          return;
        }
        onSubmit();
      }}
    >
      {draftPath && (
        <DraftBar key={draftPath} path={draftPath} value={value} dirty={dirty} saving={saving}
          restore={(form) => { setErrors({}); onChange(form); }} />
      )}
      {hasErrors(errors) ? (
        <p className="alert-danger">Проверьте подсвеченные поля — остальное можно оставить пустым.</p>
      ) : null}

      <SectionCard
        id="contacts"
        title="Контакты и основные данные"
        description="Сохранить можно в любой момент — обязателен только телефон."
      >
        <div className="grid gap-x-4 gap-y-3 sm:grid-cols-2 xl:grid-cols-4">
          <div data-field="full_name">
            <FormField label="ФИО" error={errors.full_name}>
              <Input
                className={fieldClass}
                value={value.full_name}
                onChange={(event) => patch({ full_name: filterPersonName(event.target.value) })}
                placeholder="Можно только имя"
              />
            </FormField>
          </div>
          <div data-field="phone">
            <FormField label="Телефон" required error={errors.phone}>
              <PhoneInput
                className={fieldClass}
                value={value.phone}
                onValueChange={(phone) => patch({ phone })}
              />
            </FormField>
          </div>
          <div data-field="service_cost">
            <FormField label="Стоимость" required error={errors.service_cost}>
              <Input
                className={fieldClass}
                inputMode="decimal"
                value={value.service_cost ?? ""}
                onChange={(event) => patch({ service_cost: filterDecimalInput(event.target.value) })}
                placeholder="13000"
              />
            </FormField>
          </div>
          <div data-field="registration_region">
            <FormField label="Регион" required error={errors.registration_region}>
              <Input
                className={fieldClass}
                value={value.registration_region ?? ""}
                onChange={(event) => patch({ registration_region: event.target.value })}
                placeholder="Чеченская Республика"
              />
            </FormField>
          </div>
        </div>

        {showAppointmentInContacts ? (
          <div className="mt-4 grid gap-x-4 gap-y-3 border-t border-border pt-4 sm:grid-cols-[180px_1fr]">
            <FormField label="Дата приёма">
              <Input
                className={fieldClass}
                type="date"
                min={todayIsoDate()}
                value={value.appointment_at ?? ""}
                onChange={(event) => patch(event.target.value
                  ? { appointment_at: event.target.value }
                  : { appointment_at: null, appointment_time: null, appointment_kind: null, appointment_note: "" })}
              />
            </FormField>
            <div className="space-y-2">
              <div className="flex flex-wrap gap-1.5">
                {(
                  [
                    { label: "Завтра", days: 1 },
                    { label: "Через неделю", days: 7 },
                    { label: "Через месяц", days: 30 },
                  ] as const
                ).map((preset) => (
                  <button
                    key={preset.days}
                    type="button"
                    className="rounded-lg border border-border bg-surface px-2.5 py-1.5 text-xs font-medium text-muted hover:border-brand-600 hover:text-brand-700"
                    onClick={() => patch({ appointment_at: addDaysIsoDate(preset.days) })}
                  >
                    {preset.label}
                  </button>
                ))}
                {value.appointment_at ? (
                  <button
                    type="button"
                    className="rounded-lg border border-border bg-surface px-2.5 py-1.5 text-xs font-medium text-muted hover:text-status-danger-text"
                    onClick={() => patch({ appointment_at: null, appointment_time: null, appointment_kind: null, appointment_note: "" })}
                  >
                    Сбросить
                  </button>
                ) : null}
              </div>
              {value.appointment_at && (
                <div className="grid gap-3 md:grid-cols-2">
                  <div data-field="appointment_time">
                    <FormField label="Время приёма (МСК)" required error={errors.appointment_time}>
                      <Input type="time" value={value.appointment_time || ""}
                        onChange={event => patch({ appointment_time: event.target.value || null })} />
                    </FormField>
                  </div>
                  <FormField label="Направление">
                    <Select value={value.appointment_kind || ""} onChange={event =>
                      patch({ appointment_kind: (event.target.value || null) as QuestionnaireFormValue["appointment_kind"] })}>
                      <option value="">Не указано</option>
                      <option value="bankruptcy">Банкротство</option>
                      <option value="civil">Гражданское дело</option>
                    </Select>
                  </FormField>
                  <p className="text-xs text-muted md:col-span-2">Менеджер получит напоминание за час до встречи.</p>
                </div>
              )}
              <Input
                className={fieldClass}
                value={value.appointment_note ?? ""}
                onChange={(event) => patch({ appointment_note: event.target.value })}
                placeholder="Комментарий к визиту (необязательно)"
              />
            </div>
          </div>
        ) : null}
      </SectionCard>

      <SectionCard
        id="credits"
        title="Кредиторы"
        description="Дату можно набрать вручную в формате дд.мм.гггг"
        action={
          <Button
            type="button"
            variant="secondary"
            size="sm"
            onClick={() => patch({ debts: addDebtRow(value.debts) })}
          >
            + Кредитор
          </Button>
        }
      >
        <div className="space-y-3">
          {value.debts.map((row, index) => (
            <div
              key={index}
              className="rounded-xl bg-surface-muted/40 px-3.5 py-3 ring-1 ring-border/70"
            >
              <div className="mb-3 flex items-center justify-between gap-2">
                <p className="text-sm font-semibold text-foreground">Кредитор {index + 1}</p>
                {value.debts.length > 1 ? (
                  <Button
                    type="button"
                    variant="ghost"
                    size="sm"
                    onClick={() => patch({ debts: removeDebtRow(value.debts, index) })}
                  >
                    Удалить
                  </Button>
                ) : null}
              </div>
              <div className="grid gap-x-3 gap-y-3 sm:grid-cols-2 xl:grid-cols-5">
                <div data-field={`debt_${index}_creditor`}>
                  <FormField label="Кредитор" required error={errors[`debt_${index}_creditor`]}>
                    <Input
                      className={fieldClass}
                      value={row.creditor}
                      onChange={(event) => {
                        const debts = value.debts.map((item, itemIndex) =>
                          itemIndex === index ? { ...item, creditor: event.target.value } : item,
                        );
                        patch({ debts });
                      }}
                      placeholder="Банк, МФО, ФНС..."
                    />
                  </FormField>
                </div>
                <div data-field={`debt_${index}_origin_date`}>
                  <FormField label="Возникновение" error={errors[`debt_${index}_origin_date`]}>
                    <Input
                      className={fieldClass}
                      type="date"
                      value={row.origin_date ?? ""}
                      onChange={(event) => {
                        const debts = value.debts.map((item, itemIndex) =>
                          itemIndex === index
                            ? { ...item, origin_date: event.target.value || null }
                            : item,
                        );
                        patch({ debts });
                      }}
                    />
                  </FormField>
                </div>
                <div data-field={`debt_${index}_monthly_payment`}>
                  <FormField label="Платёж" error={errors[`debt_${index}_monthly_payment`]}>
                    <Input
                      className={fieldClass}
                      inputMode="decimal"
                      value={row.monthly_payment}
                      onChange={(event) => {
                        const debts = value.debts.map((item, itemIndex) =>
                          itemIndex === index
                            ? { ...item, monthly_payment: filterDecimalInput(event.target.value) }
                            : item,
                        );
                        patch({ debts });
                      }}
                    />
                  </FormField>
                </div>
                <div data-field={`debt_${index}_overdue_start_date`}>
                  <FormField label="Просрочка с" error={errors[`debt_${index}_overdue_start_date`]}>
                    <Input
                      className={fieldClass}
                      type="date"
                      value={row.overdue_start_date ?? ""}
                      onChange={(event) => {
                        const debts = value.debts.map((item, itemIndex) =>
                          itemIndex === index
                            ? { ...item, overdue_start_date: event.target.value || null }
                            : item,
                        );
                        patch({ debts });
                      }}
                    />
                  </FormField>
                </div>
                <div data-field={`debt_${index}_debt_amount`}>
                  <FormField label="Долг" required error={errors[`debt_${index}_debt_amount`]}>
                    <Input
                      className={fieldClass}
                      inputMode="decimal"
                      value={row.debt_amount}
                      onChange={(event) => {
                        const debts = value.debts.map((item, itemIndex) =>
                          itemIndex === index
                            ? { ...item, debt_amount: filterDecimalInput(event.target.value) }
                            : item,
                        );
                        patch({ debts });
                      }}
                    />
                  </FormField>
                </div>
              </div>
            </div>
          ))}
        </div>
      </SectionCard>

      <SectionCard id="family" title="Доходы и семья">
        <div className="space-y-1">
          <QuestionRow title="Зарегистрированный брак" required field="is_married" error={errors.is_married}>
            <YesNo value={value.is_married} onChange={setMarriage} />
          </QuestionRow>
          {value.is_married === false ? (
            <QuestionRow
              title="Официальный брак расторгнут?"
              hint="Если никогда не заключали — НЕТ"
              required
              field="was_divorced"
              error={errors.was_divorced}
              details={
                value.was_divorced ? (
                  <div data-field="divorce_info">
                    <FormField label="Когда расторгнут" required error={errors.divorce_info}>
                      <Input
                        className={fieldClass}
                        value={value.divorce_info ?? ""}
                        onChange={(event) => patch({ divorce_info: event.target.value })}
                        placeholder="Дата или год"
                      />
                    </FormField>
                  </div>
                ) : null
              }
            >
              <YesNo
                value={value.was_divorced}
                onChange={(was_divorced) =>
                  patch({
                    was_divorced,
                    divorce_info: was_divorced ? value.divorce_info : "",
                    property_spouse: was_divorced ? value.property_spouse : "",
                    has_property_spouse: was_divorced ? value.has_property_spouse : null,
                  })
                }
              />
            </QuestionRow>
          ) : null}
        </div>

        <div className="mt-4 grid gap-x-4 gap-y-3 sm:grid-cols-2 xl:grid-cols-4">
          <div data-field="dependents">
            <FormField label="Дети и иждивенцы" required error={errors.dependents}>
              <Input
                className={fieldClass}
                value={value.dependents ?? ""}
                onChange={(event) => patch({ dependents: event.target.value })}
                placeholder="Нет / двое детей"
              />
            </FormField>
          </div>
          <div data-field="income_debtor">
            <FormField label="Доход должника" required error={errors.income_debtor}>
              <Input
                className={fieldClass}
                value={value.income_debtor ?? ""}
                onChange={(event) => patch({ income_debtor: event.target.value })}
                placeholder="ЗП 40 000, пенсия..."
              />
            </FormField>
          </div>
          {married ? (
            <div data-field="income_spouse">
              <FormField label="Доход супруга(и)" required error={errors.income_spouse}>
                <Input
                  className={fieldClass}
                  value={value.income_spouse ?? ""}
                  onChange={(event) => patch({ income_spouse: event.target.value })}
                  placeholder="Нет / сумма"
                />
              </FormField>
            </div>
          ) : null}
          <div data-field="income_destination">
            <FormField label="Куда поступают выплаты" error={errors.income_destination}>
              <Input
                className={fieldClass}
                value={value.income_destination ?? ""}
                onChange={(event) => patch({ income_destination: event.target.value })}
                placeholder="Если помнит: Сбер, Т-Банк..."
              />
            </FormField>
          </div>
          <div data-field="bank_accounts" className={married ? "xl:col-span-2" : undefined}>
            <FormField label="Счета в банках" required error={errors.bank_accounts}>
              <Input
                className={fieldClass}
                value={value.bank_accounts ?? ""}
                onChange={(event) => patch({ bank_accounts: event.target.value })}
                placeholder="Сбер, Т-Банк, Россельхозбанк..."
              />
            </FormField>
          </div>
        </div>

        <p className="mt-3 text-xs text-status-warning-text">
          Если выплаты идут в Россельхозбанк — срочно перевести в другой банк.
        </p>

        <div className="mt-3 space-y-1">
          <QuestionRow
            title="Поддельные / недостоверные справки о доходах при кредитах"
            required
            field="fake_income_documents"
            error={errors.fake_income_documents}
          >
            <YesNo
              value={value.fake_income_documents}
              onChange={(fake_income_documents) => patch({ fake_income_documents })}
            />
          </QuestionRow>
          <QuestionRow
            title="Поручительство или залог"
            required
            field="has_guarantee_or_collateral"
            error={errors.has_guarantee_or_collateral}
          >
            <YesNo
              value={value.has_guarantee_or_collateral}
              onChange={(has_guarantee_or_collateral) => patch({ has_guarantee_or_collateral })}
            />
          </QuestionRow>
        </div>
      </SectionCard>

      <SectionCard
        id="property"
        title="Имущество"
        description="Если имущества нет — в PDF будет «Отсутствует»"
      >
        <div className="space-y-1">
          <QuestionRow
            title="Имущество должника"
            required
            field="has_property_debtor"
            error={errors.has_property_debtor}
            details={
              value.has_property_debtor ? (
                <div data-field="property_debtor">
                  <FormField label="Какое" required error={errors.property_debtor}>
                    <textarea
                      className={textareaClass}
                      value={value.property_debtor}
                      onChange={(event) => patch({ property_debtor: event.target.value })}
                      placeholder="Квартира, машина, участок…"
                    />
                  </FormField>
                </div>
              ) : null
            }
          >
            <YesNo value={value.has_property_debtor} onChange={setDebtorProperty} />
          </QuestionRow>
          {showSpouseProperty ? (
            <QuestionRow
              title={
                value.was_divorced === true
                  ? "Имущество бывшего супруга(и)"
                  : "Имущество супруга(и)"
              }
              required
              field="has_property_spouse"
              error={errors.has_property_spouse}
              details={
                value.has_property_spouse ? (
                  <div data-field="property_spouse">
                    <FormField label="Какое" required error={errors.property_spouse}>
                      <textarea
                        className={textareaClass}
                        value={value.property_spouse}
                        onChange={(event) => patch({ property_spouse: event.target.value })}
                        placeholder="Квартира, машина…"
                      />
                    </FormField>
                  </div>
                ) : null
              }
            >
              <YesNo value={value.has_property_spouse} onChange={setSpouseProperty} />
            </QuestionRow>
          ) : null}
          {showEncumbrance ? (
            <QuestionRow
              title="Обременение (залог, арест)"
              required
              field="has_property_encumbrance"
              error={errors.has_property_encumbrance}
              details={
                value.has_property_encumbrance ? (
                  <div data-field="property_encumbrance_details">
                    <FormField label="Какое" required error={errors.property_encumbrance_details}>
                      <Input
                        className={fieldClass}
                        value={value.property_encumbrance_details ?? ""}
                        onChange={(event) =>
                          patch({ property_encumbrance_details: event.target.value })
                        }
                      />
                    </FormField>
                  </div>
                ) : null
              }
            >
              <YesNo
                value={value.has_property_encumbrance}
                onChange={(has_property_encumbrance) =>
                  patch({
                    has_property_encumbrance,
                    property_encumbrance_details: has_property_encumbrance
                      ? value.property_encumbrance_details
                      : "",
                  })
                }
              />
            </QuestionRow>
          ) : null}
          <QuestionRow
            title={
              showSpouseProperty
                ? "Сделки с имуществом за 3 года, включая супруга(и)"
                : "Сделки с имуществом за 3 года"
            }
            hint={
              value.was_divorced === true
                ? "В том числе сделки бывшего супруга(и) в период брака"
                : undefined
            }
            required
            field="has_recent_property_deals"
            error={errors.has_recent_property_deals}
            details={
              value.has_recent_property_deals ? (
                <div data-field="recent_property_deals_details">
                  <FormField label="Какие" required error={errors.recent_property_deals_details}>
                    <Input
                      className={fieldClass}
                      value={value.recent_property_deals_details ?? ""}
                      onChange={(event) =>
                        patch({ recent_property_deals_details: event.target.value })
                      }
                    />
                  </FormField>
                </div>
              ) : null
            }
          >
            <YesNo
              value={value.has_recent_property_deals}
              onChange={(has_recent_property_deals) =>
                patch({
                  has_recent_property_deals,
                  recent_property_deals_details: has_recent_property_deals
                    ? value.recent_property_deals_details
                    : "",
                })
              }
            />
          </QuestionRow>
          <QuestionRow
            title="Наличие оружия"
            required
            field="has_weapon"
            error={errors.has_weapon}
            details={
              value.has_weapon ? (
                <FormField label="Какое / комментарий">
                  <Input
                    className={fieldClass}
                    value={value.weapon_details}
                    onChange={(event) => patch({ weapon_details: event.target.value })}
                    placeholder="Необязательно"
                  />
                </FormField>
              ) : null
            }
          >
            <YesNo
              value={value.has_weapon}
              onChange={(has_weapon) =>
                patch({ has_weapon, weapon_details: has_weapon ? value.weapon_details : "" })
              }
            />
          </QuestionRow>
        </div>
      </SectionCard>

      <SectionCard
        id="notes"
        title="Примечания"
        description={hideHistoryHint ? undefined : "Подпись ставится на распечатанном PDF"}
      >
        <div className="grid gap-x-4 gap-y-3 sm:grid-cols-[1fr_200px]">
          <FormField label="Примечание">
            <textarea
              className={textareaClass}
              value={value.notes ?? ""}
              onChange={(event) => patch({ notes: event.target.value })}
              placeholder="Необязательно"
            />
          </FormField>
          <div data-field="filled_date">
            <FormField label="Дата составления" required error={errors.filled_date}>
              <Input
                className={fieldClass}
                type="date"
                value={value.filled_date ?? ""}
                onChange={(event) => patch({ filled_date: event.target.value || null })}
              />
            </FormField>
          </div>
        </div>
      </SectionCard>

      <SaveBar
        dirty={dirty}
        saving={saving}
        submitLabel={submitLabel}
        progressLabel={`Заполнено ${progress.filled} из ${progress.total}`}
        ready={ready}
        onDiscard={onDiscard}
        extraActions={extraActions}
      />
    </form>
  );
}
