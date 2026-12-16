"use client";

import Link from "next/link";
import { usePathname } from "next/navigation";
import { useEffect, useRef, useState } from "react";
import { createPortal } from "react-dom";

import { Badge, Input, Modal } from "@/components/ui";
import { apiFetch } from "@/lib/api-client";
import { canOpenClientCards, isRemoteAgent } from "@/lib/organization-features";
import { formatPhoneDisplay } from "@/lib/phone";
import { useAuth } from "@/modules/auth/AuthProvider";

const labels = { clients: "Клиент", questionnaires: "Лид", "civil-cases": "Дело" };
type Match = {
  kind: keyof typeof labels;
  href: string;
  full_name: string;
  phone: string;
  contract_number: string | null;
};

export function GlobalSearch() {
  const { user } = useAuth();
  const pathname = usePathname();
  if (!user || isRemoteAgent(user)) return null;
  return <Search key={`${user.id}:${user.role}:${pathname}`} contracts={canOpenClientCards(user)} />;
}

function Search({ contracts }: { contracts: boolean }) {
  const [open, setOpen] = useState(false);
  const [value, setValue] = useState("");
  const [matches, setMatches] = useState<Match[] | null>(null);
  const [failed, setFailed] = useState(false);
  const first = useRef<HTMLAnchorElement>(null);
  const q = value.trim();
  const hint = contracts ? "ФИО, телефон или номер договора" : "ФИО или телефон";

  useEffect(() => {
    function shortcut(event: KeyboardEvent) {
      if ((event.ctrlKey || event.metaKey) && event.code === "KeyK") {
        event.preventDefault();
        setOpen(true);
      }
    }
    window.addEventListener("keydown", shortcut);
    return () => window.removeEventListener("keydown", shortcut);
  }, []);

  useEffect(() => {
    setMatches(null);
    setFailed(false);
    if (!open || q.length < 2) return;
    const controller = new AbortController();
    const timer = window.setTimeout(async () => {
      try {
        const data = await apiFetch<Match[]>("/workspace/search", {
          method: "POST",
          body: JSON.stringify({ q }),
          signal: controller.signal,
        });
        if (!controller.signal.aborted) setMatches(data);
      } catch {
        if (!controller.signal.aborted) setFailed(true);
      }
    }, 250);
    return () => {
      window.clearTimeout(timer);
      controller.abort();
    };
  }, [q, open]);

  function close() {
    setOpen(false);
    setValue("");
  }

  return (
    <>
      <button
        type="button"
        aria-label="Поиск"
        title="Поиск (Ctrl + K)"
        onClick={() => setOpen(true)}
        className="inline-flex h-10 min-w-9 items-center justify-center gap-3 rounded-lg border border-border-strong bg-surface px-2 text-sm text-muted hover:border-brand-400 lg:w-full lg:max-w-2xl lg:justify-start lg:px-4"
      >
        <svg aria-hidden="true" width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2">
          <circle cx="10" cy="10" r="7" />
          <path d="m15 15 6 6" />
        </svg>
        <span className="hidden lg:inline">Найти клиента</span>
        <kbd className="ml-auto hidden rounded border border-border px-1.5 text-xs xl:inline">Ctrl K</kbd>
      </button>
      {open && createPortal(
        <Modal open onClose={close} title="Поиск">
          <Input
            autoFocus
            type="search"
            autoComplete="off"
            maxLength={100}
            aria-label={hint}
            placeholder={hint}
            value={value}
            onChange={(e) => setValue(e.target.value)}
            onKeyDown={(e) => {
              if (e.key === "Enter") first.current?.click();
              if (e.key === "ArrowDown") first.current?.focus();
            }}
          />
          <div role="status" className="mt-2 text-xs text-muted">
            {q.length < 2 ? "Введите минимум два символа" : failed ? "Не удалось выполнить поиск"
              : !matches ? "Ищем…" : !matches.length ? "Совпадений нет" : null}
          </div>
          <div className="max-h-[55vh] divide-y divide-border overflow-y-auto">
            {matches?.map((item, index) => (
              <Link
                key={item.href}
                ref={index === 0 ? first : undefined}
                href={item.href}
                prefetch={false}
                onClick={close}
                className="flex items-center justify-between gap-3 rounded-lg px-2 py-2.5 hover:bg-surface-muted focus:bg-surface-muted"
              >
                <span className="min-w-0">
                  <span className="block truncate text-sm font-medium text-foreground">{item.full_name || "Без имени"}</span>
                  <span className="block break-words text-xs text-muted">
                    {formatPhoneDisplay(item.phone)}{item.contract_number && ` · № ${item.contract_number}`}
                  </span>
                </span>
                <Badge>{labels[item.kind]}</Badge>
              </Link>
            ))}
          </div>
        </Modal>,
        document.body,
      )}
    </>
  );
}
