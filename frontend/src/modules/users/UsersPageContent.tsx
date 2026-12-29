"use client";

import { useEffect, useRef, useState } from "react";
import { RecoveryButton } from "@/modules/auth/PasswordRecovery";
import Link from "next/link";
import { useRouter } from "next/navigation";

import {
  Badge,
  Button,
  Card,
  EmptyState,
  FormField,
  Input,
  LoadingState,
  Modal,
  PageHeader,
  PhoneInput,
  SectionTitle,
  Select,
  StatCard,
} from "@/components/ui";
import { ApiRequestError, usersApi } from "@/lib/api-client";
import { formatDate, statusLabel } from "@/lib/format";
import { PHONE_PREFIX, formatPhoneDisplay, phoneToWhatsAppDigits } from "@/lib/phone";
import {
  collectErrors,
  filterPersonName,
  hasErrors,
  validateEmail,
  validateFullName,
  validatePassword,
  validatePhoneOptional,
} from "@/lib/validation";
import { AGENT_CURATOR_ROLES } from "@/lib/organization-features";
import type { LeadDistribution, LeadSchedule, User, UserRole } from "@/lib/types";
import { useAuth } from "@/modules/auth/AuthProvider";
import { LeadDistributionDialog } from "./LeadDistributionDialog";

const emptyForm = {
  full_name: "",
  email: "",
  phone: "",
  telegram: "",
  password: "",
  role: "manager" as UserRole,
  is_active: true,
  is_agent_curator: false,
};

type EditForm = {
  full_name: string;
  email: string;
  phone: string;
  telegram: string;
  password: string;
  role: UserRole;
  is_active: boolean;
  is_agent_curator: boolean;
};

function toEditForm(user: User): EditForm {
  return {
    full_name: user.full_name,
    email: user.email ?? "",
    phone: user.phone ?? "",
    telegram: user.telegram ?? "",
    password: "",
    role: user.role,
    is_active: user.is_active,
    is_agent_curator: Boolean(user.is_agent_curator),
  };
}

function curatorFlag(role: UserRole, checked: boolean): boolean {
  return checked && AGENT_CURATOR_ROLES.includes(role);
}

function CuratorCheckbox({
  role,
  checked,
  onChange,
}: {
  role: UserRole;
  checked: boolean;
  onChange: (checked: boolean) => void;
}) {
  if (!AGENT_CURATOR_ROLES.includes(role)) return null;
  return (
    <label className="flex items-center gap-2 text-sm text-foreground">
      <input type="checkbox" checked={checked} onChange={(e) => onChange(e.target.checked)} />
      Куратор удалённых менеджеров: получает новых и видит кабинеты всех
    </label>
  );
}

function roleTone(role: UserRole): "default" | "success" | "warning" | "danger" {
  if (role === "owner") return "warning";
  if (role === "manager") return "success";
  if (role === "head_manager") return "success";
  if (role === "executor" || role === "bankruptcy_executor") return "warning";
  return "default";
}

export function confirmRemoveUser(fullName: string): boolean {
  return window.confirm(
    `Удалить «${fullName}»?\n\nСотрудник пропадёт из списков и больше не сможет войти, его логин освободится. ` +
      "Клиенты, платежи и история действий сохранятся под его именем. Отменить удаление нельзя.",
  );
}

const weekdays = ["Пн", "Вт", "Ср", "Чт", "Пт", "Сб", "Вс"];

function RotationHours({ person, onSave }: { person: User; onSave: (user: User) => void }) {
  const [draft, setDraft] = useState<LeadSchedule | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const hours = person.lead_schedule;

  async function save(value: LeadSchedule | null) {
    setBusy(true);
    setError("");
    try {
      onSave(await usersApi.update(person.id, { lead_schedule: value }));
      setDraft(null);
    } catch (err) {
      setError(err instanceof ApiRequestError ? err.message : "Не удалось изменить расписание");
    } finally {
      setBusy(false);
    }
  }

  return (
    <>
      <button
        type="button"
        className="link-brand text-[11px]"
        onClick={() => {
          setError("");
          setDraft(hours ?? { days: [0, 1, 2, 3, 4], start: "09:00", end: "18:00", away_until: null });
        }}
      >
        {hours ? `${hours.days.map(day => weekdays[day]).join(", ")} · ${hours.start}–${hours.end}` : "График: без ограничений"}
        {hours?.away_until ? ` · отсутствует по ${formatDate(hours.away_until)}` : ""}
      </button>
      {draft && (
        <Modal open onClose={() => !busy && setDraft(null)} title="График раздачи" description={`${person.full_name} · время московское`}>
          <form className="space-y-3" onSubmit={event => { event.preventDefault(); void save(draft); }}>
            <div className="flex flex-wrap gap-1">
              {weekdays.map((day, i) => (
                <Button key={day} type="button" size="sm" aria-pressed={draft.days.includes(i)}
                  variant={draft.days.includes(i) ? "primary" : "secondary"}
                  onClick={() => setDraft({ ...draft, days: draft.days.includes(i)
                    ? draft.days.filter(d => d !== i) : [...draft.days, i] })}>
                  {day}
                </Button>
              ))}
            </div>
            <div className="grid grid-cols-2 gap-2">
              <FormField label="Начало"><Input type="time" required value={draft.start} onChange={e => setDraft({ ...draft, start: e.target.value })} /></FormField>
              <FormField label="Конец"><Input type="time" required value={draft.end} onChange={e => setDraft({ ...draft, end: e.target.value })} /></FormField>
            </div>
            <FormField label="Отсутствует по дату включительно">
              <Input type="date" value={draft.away_until ?? ""} onChange={e => setDraft({ ...draft, away_until: e.target.value || null })} />
            </FormField>
            {draft.away_until && <button type="button" className="link-brand text-xs" onClick={() => setDraft({ ...draft, away_until: null })}>Убрать отсутствие</button>}
            {!draft.days.length || draft.start >= draft.end ? <p className="alert-danger">Выберите дни и укажите конец смены позже начала.</p> : null}
            {error && <p className="alert-danger">{error}</p>}
            <div className="flex flex-wrap gap-2">
              <Button type="submit" disabled={busy || !draft.days.length || draft.start >= draft.end}>Сохранить</Button>
              {hours && <Button type="button" variant="secondary" disabled={busy} onClick={() => void save(null)}>Снять ограничения</Button>}
            </div>
          </form>
        </Modal>
      )}
    </>
  );
}

export function UsersPageContent({ homeHref = "/" }: { homeHref?: string }) {
  const { user: currentUser, refreshUser } = useAuth();
  const router = useRouter();
  const [users, setUsers] = useState<User[]>([]);
  const [distribution, setDistribution] = useState<LeadDistribution | null>(null);
  const [showDistribution, setShowDistribution] = useState(false);
  const [openingDistribution, setOpeningDistribution] = useState(false);
  const [loading, setLoading] = useState(true);
  const [form, setForm] = useState(emptyForm);
  const [showForm, setShowForm] = useState(false);
  const [editingId, setEditingId] = useState<string | null>(null);
  const [editForm, setEditForm] = useState<EditForm | null>(null);
  const [savingId, setSavingId] = useState<string | null>(null);
  const [transfer, setTransfer] = useState<User | null>(null);
  const [transferred, setTransferred] = useState("");
  const [error, setError] = useState<string | null>(null);
  const [formErrors, setFormErrors] = useState<Record<string, string>>({});
  const [editErrors, setEditErrors] = useState<Record<string, string>>({});
  const loadSeq = useRef(0);

  useEffect(() => {
    if (currentUser && currentUser.role !== "owner") {
      router.replace(homeHref);
    }
  }, [currentUser, router, homeHref]);

  async function loadUsers() {
    const seq = ++loadSeq.current;
    setLoading(true);
    try {
      const [items, rules] = await Promise.all([usersApi.list(), usersApi.distribution().catch(() => null)]);
      if (seq !== loadSeq.current) return;
      setUsers(items);
      setDistribution(rules);
    } finally {
      if (seq === loadSeq.current) setLoading(false);
    }
  }

  useEffect(() => {
    if (currentUser?.role === "owner") {
      void loadUsers();
    }
  }, [currentUser?.role]);

  async function openDistribution() {
    setOpeningDistribution(true);
    setError(null);
    try {
      setDistribution(await usersApi.distribution());
      setShowDistribution(true);
    } catch (err) {
      setError(err instanceof ApiRequestError ? err.message : "Не удалось загрузить распределение лидов");
    } finally {
      setOpeningDistribution(false);
    }
  }

  async function transferToStaff(person: User) {
    setSavingId(person.id);
    setError(null);
    try {
      const updated = await usersApi.update(person.id, { role: "manager" });
      loadSeq.current += 1;
      setLoading(false);
      setUsers(rows => [updated, ...rows.filter(row => row.id !== person.id)]);
      setTransferred(updated.full_name);
      setForm(emptyForm);
      setFormErrors({});
      setShowForm(false);
      setTransfer(null);
    } catch (err) {
      setError(err instanceof ApiRequestError ? err.message : "Не удалось перевести сотрудника");
    } finally {
      setSavingId(null);
    }
  }

  async function handleCreate(event: React.FormEvent) {
    event.preventDefault();
    if (matchingAgents.length) return;
    setError(null);
    const errors = collectErrors({
      full_name: validateFullName(form.full_name),
      email: form.email.trim() ? validateEmail(form.email) : null,
      phone: validatePhoneOptional(form.phone),
      password: validatePassword(form.password),
      login:
        !form.email.trim() && (!form.phone.trim() || form.phone.trim() === PHONE_PREFIX)
          ? "Укажите email или телефон для входа"
          : null,
    });
    if (hasErrors(errors)) {
      setFormErrors(errors);
      return;
    }
    setFormErrors({});
    try {
      await usersApi.create({
        full_name: form.full_name.trim().replace(/\s+/g, " "),
        email: form.email.trim() || null,
        phone: form.phone.trim() && form.phone.trim() !== PHONE_PREFIX ? form.phone.trim() : null,
        telegram: form.telegram.trim() || null,
        password: form.password,
        role: form.role,
        is_active: form.is_active,
        is_agent_curator: curatorFlag(form.role, form.is_agent_curator),
      });
      setForm(emptyForm);
      setShowForm(false);
      await loadUsers();
    } catch (err) {
      setError(err instanceof ApiRequestError ? err.message : "Не удалось создать пользователя");
    }
  }

  function startEdit(user: User) {
    setEditingId(user.id);
    setEditForm(toEditForm(user));
    setError(null);
  }

  function cancelEdit() {
    setEditingId(null);
    setEditForm(null);
  }

  async function handleSaveEdit(userId: string) {
    if (!editForm) return;
    setSavingId(userId);
    setError(null);
    const errors = collectErrors({
      full_name: validateFullName(editForm.full_name),
      email: editForm.email.trim() ? validateEmail(editForm.email) : null,
      phone: validatePhoneOptional(editForm.phone),
      password: editForm.password.trim() ? validatePassword(editForm.password) : null,
      login:
        !editForm.email.trim() && (!editForm.phone.trim() || editForm.phone.trim() === PHONE_PREFIX)
          ? "Укажите email или телефон для входа"
          : null,
    });
    if (hasErrors(errors)) {
      setEditErrors(errors);
      setSavingId(null);
      return;
    }
    setEditErrors({});
    try {
      const payload: Record<string, unknown> = {
        full_name: editForm.full_name.trim().replace(/\s+/g, " "),
        email: editForm.email.trim() || null,
        phone:
          editForm.phone.trim() && editForm.phone.trim() !== PHONE_PREFIX
            ? editForm.phone.trim()
            : null,
        telegram: editForm.telegram.trim() || null,
        role: editForm.role,
        is_active: editForm.is_active,
        is_agent_curator: curatorFlag(editForm.role, editForm.is_agent_curator),
      };
      if (editForm.password.trim()) {
        payload.password = editForm.password;
      }
      const updated = await usersApi.update(userId, payload);
      loadSeq.current += 1;
      setUsers((items) => items.map((item) => (item.id === updated.id ? updated : item)));
      if (currentUser?.id === userId) {
        await refreshUser();
      }
      cancelEdit();
      await loadUsers();
    } catch (err) {
      setError(err instanceof ApiRequestError ? err.message : "Не удалось сохранить изменения");
    } finally {
      setSavingId(null);
    }
  }

  async function handleRotation(target: User) {
    const next = target.in_lead_rotation === false;
    setError(null);
    setSavingId(target.id);
    try {
      const updated = await usersApi.update(target.id, { in_lead_rotation: next });
      setUsers((items) => items.map((item) => (item.id === updated.id ? updated : item)));
    } catch (err) {
      setError(err instanceof ApiRequestError ? err.message : "Не удалось изменить раздачу");
    } finally {
      setSavingId(null);
    }
  }

  async function handleDeactivate(target: User) {
    if (!window.confirm(`Деактивировать пользователя «${target.full_name}»?`)) return;
    setError(null);
    try {
      await usersApi.deactivate(target.id);
      if (editingId === target.id) cancelEdit();
      await loadUsers();
    } catch (err) {
      setError(err instanceof ApiRequestError ? err.message : "Не удалось деактивировать пользователя");
    }
  }

  async function handleRemove(target: User) {
    if (!confirmRemoveUser(target.full_name)) return;
    setSavingId(target.id);
    setError(null);
    try {
      await usersApi.remove(target.id);
      if (editingId === target.id) cancelEdit();
      await loadUsers();
    } catch (err) {
      setError(err instanceof ApiRequestError ? err.message : "Не удалось удалить пользователя");
    } finally {
      setSavingId(null);
    }
  }

  async function handleActivate(userId: string) {
    setSavingId(userId);
    setError(null);
    try {
      await usersApi.update(userId, { is_active: true });
      await loadUsers();
    } catch (err) {
      setError(err instanceof ApiRequestError ? err.message : "Не удалось активировать пользователя");
    } finally {
      setSavingId(null);
    }
  }

  if (currentUser?.role !== "owner") {
    return <LoadingState text="Доступ только для руководителя" />;
  }

  const staffUsers = users.filter((item) => item.role !== "agent");
  const agentUsers = users.filter((item) => item.role === "agent");
  const phone = phoneToWhatsAppDigits(form.phone);
  const email = form.email.trim().toLowerCase();
  const matchingAgents = form.role === "manager" ? agentUsers.filter(item =>
    (phone && item.phone && phoneToWhatsAppDigits(item.phone) === phone) ||
    (email && item.email?.trim().toLowerCase() === email)
  ) : [];
  function confirmTransfer(person: User) {
    setError(null);
    setTransferred("");
    setTransfer(person);
  }
  const activeCount = staffUsers.filter((item) => item.is_active).length;

  return (
    <div className="page-stack">
      <PageHeader
        title="Команда"
        subtitle="Команда организации, роли и доступ к системе"
        action={
          <div className="flex flex-wrap gap-2">
            <Button variant="secondary" disabled={loading || openingDistribution || !!savingId}
              onClick={() => void openDistribution()}>
              {openingDistribution ? "Загрузка…" : "Распределение лидов"}
            </Button>
            <Button onClick={() => setShowForm((value) => !value)}>
              {showForm ? "Скрыть форму" : "Добавить сотрудника"}
            </Button>
          </div>
        }
      />

      <div className="grid gap-2 sm:grid-cols-3">
        <StatCard label="Всего в команде" value={staffUsers.length} tone="brand" />
        <StatCard label="Активных" value={activeCount} tone="success" />
        <StatCard label="Деактивированных" value={staffUsers.length - activeCount} />
      </div>

      {showDistribution && distribution && (
        <LeadDistributionDialog data={distribution} onClose={() => setShowDistribution(false)}
          onSave={rules => { setDistribution(rules); setShowDistribution(false); }} />
      )}
      {transfer && (
        <Modal open title="Перевести в штат?" onClose={() => !savingId && setTransfer(null)}>
          <div className="space-y-3 text-sm">
            <p className="font-semibold">{transfer.full_name} · {[transfer.phone, transfer.email].filter(Boolean).join(" · ")}</p>
            <p>Роль изменится на «Менеджер». Сохранятся прежние логин, пароль и история. Для входа в офисный кабинет нужно будет авторизоваться заново.</p>
            <p>{!transfer.is_active ? "Аккаунт останется отключённым. Активировать его можно в списке команды."
              : transfer.in_lead_rotation === false ? "Раздача лидов отключена."
              : distribution?.shares ? "У нового менеджера доля 0%. После перевода настройте её в «Распределении лидов»."
              : "Менеджер будет участвовать в раздаче лидов."}</p>
            {showForm && <p className="text-muted">Данные из формы нового сотрудника будут сброшены.</p>}
            {error && <p className="alert-danger">{error}</p>}
            <div className="flex flex-wrap justify-end gap-2">
              <Button variant="secondary" disabled={!!savingId} onClick={() => setTransfer(null)}>Отмена</Button>
              <Button disabled={!!savingId} onClick={() => void transferToStaff(transfer)}>Перевести в штат</Button>
            </div>
          </div>
        </Modal>
      )}
      {transferred && <p role="status" className="rounded-lg bg-brand-50 p-3 text-sm text-brand-800">{transferred} теперь в списке команды с ролью «Менеджер».</p>}
      {!transfer && error && (
        <p className="alert-danger">
          {error}
        </p>
      )}

      {showForm && (
        <Card variant="accent">
          <SectionTitle
            title="Новый сотрудник"
            description="Для входа используется email или телефон и пароль"
          />
          <form onSubmit={handleCreate} className="grid gap-2 md:grid-cols-2">
            <FormField label="ФИО" error={formErrors.full_name}>
              <Input
                placeholder="Иванов Иван"
                value={form.full_name}
                onChange={(e) => setForm({ ...form, full_name: filterPersonName(e.target.value) })}
                required
              />
            </FormField>
            <FormField label="Email" error={formErrors.email || formErrors.login}>
              <Input
                placeholder="user@example.com"
                type="email"
                value={form.email}
                onChange={(e) => setForm({ ...form, email: e.target.value })}
              />
            </FormField>
            <FormField label="Телефон" error={formErrors.phone}>
              <PhoneInput
                allowEmpty
                value={form.phone}
                onValueChange={(phone) => setForm({ ...form, phone })}
              />
            </FormField>
            <FormField label="Telegram · виден удалённым менеджерам, если сотрудник куратор">
              <Input
                placeholder="@ivanov"
                value={form.telegram}
                onChange={(e) => setForm({ ...form, telegram: e.target.value })}
              />
            </FormField>
            <FormField label="Пароль" error={formErrors.password}>
              <Input
                placeholder="Мин. 6 символов"
                type="password"
                value={form.password}
                onChange={(e) => setForm({ ...form, password: e.target.value })}
                required
                minLength={6}
              />
            </FormField>
            <Select
              value={form.role}
              onChange={(e) => setForm({ ...form, role: e.target.value as UserRole })}
            >
              <option value="manager">Менеджер</option>
              <option value="operator">Колл-центр</option>
              <option value="call_center">Сбор документов</option>
              <option value="collector">Коллектор</option>
              <option value="head_manager">Начальник отдела</option>
              <option value="executor">Исполнитель по гражданским делам</option>
              <option value="bankruptcy_executor">Исполнитель по банкротству</option>
              <option value="owner">Руководитель</option>
            </Select>
            <label className="flex items-center gap-2 text-sm text-foreground">
              <input
                type="checkbox"
                checked={form.is_active}
                onChange={(e) => setForm({ ...form, is_active: e.target.checked })}
              />
              Активен сразу после создания
            </label>
            <CuratorCheckbox
              role={form.role}
              checked={form.is_agent_curator}
              onChange={(is_agent_curator) => setForm({ ...form, is_agent_curator })}
            />
            {matchingAgents.length ? (
              <div className="space-y-2 rounded-lg bg-brand-50 p-3 text-sm md:col-span-2">
                {matchingAgents.length === 1 ? <>
                  <p>Этот логин уже использует удалённый менеджер <strong>{matchingAgents[0].full_name}</strong>. Можно сохранить аккаунт и изменить роль.</p>
                  <Button type="button" onClick={() => confirmTransfer(matchingAgents[0])}>Перевести в штат</Button>
                </> : "Телефон и почта принадлежат разным удалённым менеджерам. Проверьте данные."}
              </div>
            ) : <Button type="submit" className="md:col-span-2">
              Создать сотрудника
            </Button>}
          </form>
        </Card>
      )}

      <Card>
        <SectionTitle title="Список команды" />
        {loading ? (
          <LoadingState text="Загрузка команды..." />
        ) : staffUsers.length === 0 ? (
          <EmptyState
            action={
              <Button type="button" onClick={() => setShowForm(true)}>
                Добавить сотрудника
              </Button>
            }
          >
            В команде пока никого нет
          </EmptyState>
        ) : (
          <div className="overflow-x-auto">
            <table className="data-table table-cards">
              <thead>
                <tr>
                  <th>ФИО</th>
                  <th>Email</th>
                  <th>Телефон</th>
                  <th>Роль</th>
                  <th>Статус</th>
                  <th>Действия</th>
                </tr>
              </thead>
              <tbody>
                {staffUsers.map((item) => {
                  const isSelf = item.id === currentUser?.id;
                  const isEditing = editingId === item.id;

                  if (isEditing && editForm) {
                    return (
                      <tr key={item.id} className="is-editing">
                        <td colSpan={6}>
                          <div className="grid gap-2 py-2 md:grid-cols-2 xl:grid-cols-3">
                            <FormField label="ФИО" error={editErrors.full_name}>
                              <Input
                                value={editForm.full_name}
                                onChange={(e) =>
                                  setEditForm({ ...editForm, full_name: filterPersonName(e.target.value) })
                                }
                              />
                            </FormField>
                            <FormField label="Email" error={editErrors.email || editErrors.login}>
                              <Input
                                type="email"
                                value={editForm.email}
                                onChange={(e) =>
                                  setEditForm({ ...editForm, email: e.target.value })
                                }
                              />
                            </FormField>
                            <FormField label="Телефон" error={editErrors.phone}>
                              <PhoneInput
                                allowEmpty
                                value={editForm.phone || ""}
                                onValueChange={(phone) =>
                                  setEditForm({ ...editForm, phone })
                                }
                              />
                            </FormField>
                            <FormField label="Telegram">
                              <Input
                                placeholder="@ivanov"
                                value={editForm.telegram}
                                onChange={(e) =>
                                  setEditForm({ ...editForm, telegram: e.target.value })
                                }
                              />
                            </FormField>
                            <FormField label="Новый пароль" error={editErrors.password}>
                              <Input
                                type="password"
                                placeholder="Оставьте пустым, если не меняете"
                                value={editForm.password}
                                onChange={(e) =>
                                  setEditForm({ ...editForm, password: e.target.value })
                                }
                                minLength={6}
                              />
                            </FormField>
                            <FormField label="Роль">
                              <Select
                                value={editForm.role}
                                disabled={isSelf}
                                onChange={(e) =>
                                  setEditForm({
                                    ...editForm,
                                    role: e.target.value as UserRole,
                                  })
                                }
                              >
                                <option value="manager">Менеджер</option>
                                <option value="operator">Колл-центр</option>
                                <option value="call_center">Сбор документов</option>
                                <option value="collector">Коллектор</option>
                                <option value="head_manager">Начальник отдела</option>
                                <option value="executor">Исполнитель по гражданским делам</option>
                                <option value="bankruptcy_executor">Исполнитель по банкротству</option>
                                <option value="owner">Руководитель</option>
                              </Select>
                            </FormField>
                            <FormField label="Статус">
                              <Select
                                value={editForm.is_active ? "active" : "inactive"}
                                disabled={isSelf}
                                onChange={(e) =>
                                  setEditForm({
                                    ...editForm,
                                    is_active: e.target.value === "active",
                                  })
                                }
                              >
                                <option value="active">Активен</option>
                                <option value="inactive">Деактивирован</option>
                              </Select>
                            </FormField>
                            <div className="md:col-span-2 xl:col-span-3">
                              <CuratorCheckbox
                                role={editForm.role}
                                checked={editForm.is_agent_curator}
                                onChange={(is_agent_curator) =>
                                  setEditForm({ ...editForm, is_agent_curator })
                                }
                              />
                            </div>
                            <div className="flex flex-wrap gap-2 md:col-span-2 xl:col-span-3">
                              <Button
                                onClick={() => handleSaveEdit(item.id)}
                                disabled={savingId === item.id}
                              >
                                {savingId === item.id ? "Сохранение..." : "Сохранить"}
                              </Button>
                              <Button variant="secondary" onClick={cancelEdit}>
                                Отмена
                              </Button>
                            </div>
                          </div>
                        </td>
                      </tr>
                    );
                  }

                  return (
                    <tr key={item.id} className={!item.is_active ? "opacity-70" : undefined}>
                      <td data-label="ФИО" className="font-semibold text-foreground">
                        {item.full_name}
                        {isSelf && (
                          <span className="ml-2 text-xs font-normal text-muted">(вы)</span>
                        )}
                      </td>
                      <td data-label="Email" className="text-muted">{item.email || "—"}</td>
                      <td data-label="Телефон" className="text-muted">{item.phone || "—"}</td>
                      <td data-label="Роль">
                        <div className="flex flex-wrap justify-end gap-1 lg:justify-start">
                          <Badge tone={roleTone(item.role)}>{statusLabel(item.role)}</Badge>
                          {item.is_agent_curator ? <Badge>Куратор удалённых</Badge> : null}
                          {(item.role === "manager" || item.role === "head_manager") && (
                            <button
                              type="button"
                              disabled={savingId === item.id}
                              onClick={() => void handleRotation(item)}
                              className={`rounded-md px-1.5 py-0.5 text-[11px] font-medium ${
                                item.in_lead_rotation === false
                                  ? "bg-surface-muted text-muted"
                                  : "bg-brand-50 text-brand-800"
                              }`}
                            >
                              {item.in_lead_rotation === false ? "Не в раздаче" : "В раздаче"}
                            </button>
                          )}
                          {item.is_active && distribution?.shares && (item.role === "manager" || item.role === "head_manager") && (
                            <button type="button" className="link-brand text-xs font-semibold"
                              disabled={openingDistribution || !!savingId} onClick={() => void openDistribution()}>
                              Доля {distribution.shares[item.id] ?? 0}%
                            </button>
                          )}
                          {(item.role === "manager" || item.role === "head_manager") && (
                            <RotationHours person={item} onSave={updated => setUsers(rows => rows.map(row => row.id === updated.id ? updated : row))} />
                          )}
                        </div>
                      </td>
                      <td data-label="Статус">
                        <Badge tone={item.is_active ? "success" : "default"}>
                          {item.is_active ? "Активен" : "Деактивирован"}
                        </Badge>
                      </td>
                      <td data-label="Действия">
                        <div className="flex flex-wrap justify-end gap-1.5">
                          <Button variant="secondary" onClick={() => startEdit(item)}>
                            Изменить
                          </Button>
                          {item.is_active && (item.role === "manager" || item.role === "head_manager") && (
                            <RecoveryButton id={item.id} name={item.full_name} />
                          )}
                          {!isSelf && item.is_active && (
                            <Button variant="danger" onClick={() => handleDeactivate(item)}>
                              Деактивировать
                            </Button>
                          )}
                          {!isSelf && !item.is_active && (
                            <Button
                              variant="secondary"
                              disabled={savingId === item.id}
                              onClick={() => handleActivate(item.id)}
                            >
                              {savingId === item.id ? "..." : "Активировать"}
                            </Button>
                          )}
                          {!isSelf && (
                            <Button
                              variant="ghost"
                              disabled={savingId === item.id}
                              onClick={() => handleRemove(item)}
                            >
                              Удалить
                            </Button>
                          )}
                        </div>
                      </td>
                    </tr>
                  );
                })}
              </tbody>
            </table>
          </div>
        )}
      </Card>

      {agentUsers.length > 0 ? (
        <Card>
          <SectionTitle
            title={`Удалённые менеджеры · ${agentUsers.length}`}
            description="Не входят в штат. Куратор, заметки, выплаты и отключение — в разделе «Удалённые менеджеры»."
            action={
              <Link href="/agents" className="link-brand text-xs font-medium">
                Открыть раздел
              </Link>
            }
          />
          <div className="overflow-x-auto">
            <table className="data-table table-cards">
              <thead>
                <tr>
                  <th>ФИО</th>
                  <th>Email</th>
                  <th>Телефон</th>
                  <th>Статус</th>
                  <th>Действия</th>
                </tr>
              </thead>
              <tbody>
                {agentUsers.map((item) => (
                  <tr key={item.id} className={!item.is_active ? "opacity-70" : undefined}>
                    <td data-label="ФИО">
                      <Link href={`/agents/${item.id}`} className="font-semibold text-brand-700">
                        {item.full_name}
                      </Link>
                    </td>
                    <td data-label="Email" className="text-muted">{item.email || "—"}</td>
                    <td data-label="Телефон" className="text-muted">
                      {item.phone ? formatPhoneDisplay(item.phone) : "—"}
                    </td>
                    <td data-label="Статус">
                      <Badge tone={item.is_active ? "success" : "default"}>
                        {item.is_active ? "Работает" : "Отключён"}
                      </Badge>
                      {item.is_active && <div className="mt-2"><RecoveryButton id={item.id} name={item.full_name} /></div>}
                    </td>
                    <td data-label="Действия">
                      <Button type="button" size="sm" disabled={!!savingId} onClick={() => confirmTransfer(item)}>Перевести в штат</Button>
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        </Card>
      ) : null}
    </div>
  );
}
