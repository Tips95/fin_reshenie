"use client";

import { useEffect, useState } from "react";
import { Button, FormField, Input, Modal } from "@/components/ui";
import { ApiRequestError, authApi, usersApi } from "@/lib/api-client";
import { formatDateTime } from "@/lib/format";
import { validateLogin } from "@/lib/validation";

type Recovery = { code: string; expires_at: string };

export function RecoveryButton({ id, name }: { id: string; name: string }) {
  const [open, setOpen] = useState(false);
  const [ticket, setTicket] = useState<Recovery | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const [copied, setCopied] = useState("");

  function close() {
    if (busy) return;
    setOpen(false);
    setTicket(null);
    setError("");
    setCopied("");
  }

  async function issue() {
    setBusy(true);
    setError("");
    try {
      setTicket(await usersApi.recovery(id));
    } catch (err) {
      setError(err instanceof ApiRequestError ? err.message : "Не удалось создать ссылку");
    } finally {
      setBusy(false);
    }
  }

  async function copy(link: boolean) {
    if (!ticket) return;
    try {
      const url = new URL("/login", window.location.origin);
      url.hash = "reset=" + ticket.code;
      await navigator.clipboard.writeText(link ? url.href : ticket.code);
      setCopied(link ? "Ссылка скопирована" : "Код скопирован");
      setError("");
    } catch {
      setCopied("");
      setError("Скопируйте код вручную и передайте менеджеру");
    }
  }

  return <>
    <Button size="sm" type="button" variant="secondary" onClick={() => setOpen(true)}>Восстановить пароль</Button>
    {open && <Modal open onClose={close} title="Восстановление пароля" description={name}>
      <div className="space-y-4 text-sm">
        {ticket ? <>
          <p>Передайте ссылку или код лично менеджеру в проверенном чате. По ссылке он сам задаст новый пароль.</p>
          <div className="rounded-xl bg-surface-muted p-3 text-center">
            <code className="select-all break-all font-semibold">{ticket.code}</code>
            <p className="mt-1 text-xs text-muted">Одноразовый код до {formatDateTime(ticket.expires_at)} МСК</p>
          </div>
          <div className="flex flex-wrap gap-2">
            <Button onClick={() => void copy(true)}>Скопировать ссылку</Button>
            <Button variant="secondary" onClick={() => void copy(false)}>Скопировать код</Button>
            <Button variant="ghost" onClick={close}>Закрыть</Button>
          </div>
          {copied && <p role="status">{copied}</p>}
        </> : <>
          <p>Сначала убедитесь, что запрос поступил от этого сотрудника. Ссылка действует 15 минут и заменит предыдущую.</p>
          <div className="flex justify-end gap-2">
            <Button variant="secondary" disabled={busy} onClick={close}>Отмена</Button>
            <Button disabled={busy} onClick={() => void issue()}>{busy ? "Создаём…" : "Создать ссылку"}</Button>
          </div>
        </>}
        {error && <p role="alert" className="alert-danger">{error}</p>}
      </div>
    </Modal>}
  </>;
}

interface ResetPasswordProps {
  initial: string;
  login: string;
  onLoginChange: (login: string) => void;
  back: (changed: boolean) => void;
}

export function ResetPasswordForm({ initial, login, onLoginChange, back }: ResetPasswordProps) {
  const [step, setStep] = useState<"request" | "code" | "link">(initial ? "link" : "request");
  const [channel, setChannel] = useState<"email" | "whatsapp" | null>(null);
  const [code, setCode] = useState(initial);
  const [password, setPassword] = useState("");
  const [confirm, setConfirm] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const [wait, setWait] = useState(0);

  useEffect(() => {
    if (!wait) return;
    const timer = window.setTimeout(() => setWait(wait - 1), 1000);
    return () => window.clearTimeout(timer);
  }, [wait]);

  function changeStep(next: "request" | "code") {
    setError("");
    setCode("");
    setPassword("");
    setConfirm("");
    setChannel(null);
    setStep(next);
  }

  async function requestCode() {
    if (busy) return;
    const problem = validateLogin(login);
    if (problem) return setError(problem);
    setBusy(true);
    setError("");
    try {
      const result = await authApi.requestPasswordReset(login.trim());
      setChannel(result.channel);
      setWait(60);
      setCode("");
      setStep("code");
    } catch (err) {
      setError(err instanceof ApiRequestError ? err.message : "Не удалось запросить код. Попробуйте ещё раз.");
    } finally {
      setBusy(false);
    }
  }

  const backButton = <Button type="button" className="w-full" variant="ghost" disabled={busy}
    onClick={() => back(false)}>Вернуться ко входу</Button>;

  if (step === "request") return <form className="space-y-3.5" onSubmit={event => {
    event.preventDefault();
    void requestCode();
  }}>
    <p className="text-sm text-muted">Укажите логин менеджера. Код придёт в WhatsApp или на почту, указанную в профиле.</p>
    <FormField label="Телефон или email">
      <Input required autoComplete="username" autoCapitalize="none" spellCheck={false} maxLength={255}
        placeholder="+7 900 000-00-00" value={login} disabled={busy}
        onChange={event => onLoginChange(event.target.value)} />
    </FormField>
    {error && <p role="alert" className="alert-danger text-xs">{error}</p>}
    <Button type="submit" className="w-full" disabled={busy}>{busy ? "Запрашиваем…" : "Получить код"}</Button>
    <Button type="button" className="w-full" variant="secondary" disabled={busy}
      onClick={() => changeStep("code")}>У меня уже есть код</Button>
    {backButton}
  </form>;

  return <form className="space-y-3.5" onSubmit={async event => {
    event.preventDefault();
    if (password !== confirm) return setError("Пароли не совпадают");
    if (busy) return;
    setBusy(true);
    setError("");
    try {
      await authApi.resetPassword(code, password);
      back(true);
    } catch (err) {
      setError(err instanceof ApiRequestError ? err.message : "Не удалось изменить пароль");
      setBusy(false);
    }
  }}>
    {step === "link" ? <p className="text-sm text-muted">Код подставлен из ссылки. Придумайте новый пароль.</p> : <>
      {channel && <p role="status" className="rounded-lg bg-brand-50 p-3 text-sm text-brand-800">
        {channel === "whatsapp"
          ? "Если к аккаунту привязан номер, код придёт в WhatsApp на этот номер."
          : "Если к аккаунту привязана почта, код придёт на неё. Проверьте также папку «Спам»."}
        {" "}Код действует 15 минут.
      </p>}
      <FormField label="Одноразовый код">
        <Input required autoComplete="one-time-code" spellCheck={false} value={code} placeholder="Вставьте код или всё сообщение"
          onPaste={event => {
            const match = event.clipboardData.getData("text").match(/\b(?:[A-Z2-7]{4}-){5}[A-Z2-7]{4}\b/i);
            if (match) {
              event.preventDefault();
              setCode(match[0]);
            }
          }}
          onChange={event => setCode(event.target.value)} maxLength={80} />
      </FormField>
      {channel && <button type="button" disabled={busy || wait > 0} onClick={() => void requestCode()}
        className="text-sm font-medium text-brand-700 disabled:text-muted">
        {wait ? `Повторить запрос через ${wait} с` : "Запросить код повторно"}
      </button>}
    </>}
    <FormField label="Новый пароль">
      <Input type="password" autoComplete="new-password" required minLength={10} placeholder="Минимум 10 символов"
        value={password} onChange={event => setPassword(event.target.value)} />
    </FormField>
    <FormField label="Повторите пароль">
      <Input type="password" autoComplete="new-password" required value={confirm} onChange={event => setConfirm(event.target.value)} />
    </FormField>
    {error && <p role="alert" className="alert-danger text-xs">{error}</p>}
    <Button type="submit" className="w-full" disabled={busy}>{busy ? "Сохраняем…" : "Сохранить пароль"}</Button>
    <Button type="button" className="w-full" variant="secondary" disabled={busy}
      onClick={() => changeStep("request")}>{channel ? "Изменить логин" : "Запросить новый код"}</Button>
    {backButton}
  </form>;
}
