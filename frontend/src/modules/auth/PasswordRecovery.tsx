"use client";

import { useState } from "react";
import { Button, FormField, Input, Modal } from "@/components/ui";
import { ApiRequestError, authApi, usersApi } from "@/lib/api-client";
import { formatDateTime } from "@/lib/format";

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

export function ResetPasswordForm({ initial, back }: { initial: string; back: (changed: boolean) => void }) {
  const [code, setCode] = useState(initial);
  const [password, setPassword] = useState("");
  const [confirm, setConfirm] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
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
    {initial ? <p className="text-sm text-muted">Код подставлен из ссылки. Придумайте новый пароль.</p> :
      <p className="text-sm text-muted">Попросите руководителя выдать код в разделе «Команда». Он действует 15 минут.</p>}
    <FormField label="Одноразовый код">
      <Input required autoComplete="one-time-code" spellCheck={false} value={code}
        onChange={event => setCode(event.target.value)} maxLength={80} />
    </FormField>
    <FormField label="Новый пароль">
      <Input type="password" autoComplete="new-password" required minLength={10} placeholder="Минимум 10 символов"
        value={password} onChange={event => setPassword(event.target.value)} />
    </FormField>
    <FormField label="Повторите пароль">
      <Input type="password" autoComplete="new-password" required value={confirm} onChange={event => setConfirm(event.target.value)} />
    </FormField>
    {error && <p role="alert" className="alert-danger text-xs">{error}</p>}
    <Button type="submit" className="w-full" disabled={busy}>{busy ? "Сохраняем…" : "Сохранить пароль"}</Button>
    <Button type="button" className="w-full" variant="ghost" disabled={busy} onClick={() => back(false)}>Вернуться ко входу</Button>
  </form>;
}
