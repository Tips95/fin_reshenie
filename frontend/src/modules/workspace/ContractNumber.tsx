"use client";

import { useEffect, useState } from "react";

import { Button, Input } from "@/components/ui";
import { apiFetch } from "@/lib/api-client";
import { canManageClients, canOpenClientCards } from "@/lib/organization-features";
import { useAuth } from "@/modules/auth/AuthProvider";

export function ContractNumber({ clientId }: { clientId: string }) {
  const { user } = useAuth();
  if (!user || !canOpenClientCards(user)) return null;
  return <NumberRow key={`${user.id}:${clientId}`} clientId={clientId} canEdit={canManageClients(user)} />;
}

function NumberRow({ clientId, canEdit }: { clientId: string; canEdit: boolean }) {
  const path = `/workspace/clients/${clientId}/contract-number`;
  const [current, setCurrent] = useState<string | null | undefined>(undefined);
  const [editing, setEditing] = useState(false);
  const [draft, setDraft] = useState("");
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState("");

  useEffect(() => {
    const controller = new AbortController();
    apiFetch<{ contract_number: string | null }>(path, { signal: controller.signal })
      .then((result) => {
        if (!controller.signal.aborted) setCurrent(result.contract_number);
      })
      .catch(() => {
        if (!controller.signal.aborted) setError("Не удалось загрузить номер договора");
      });
    return () => controller.abort();
  }, [path]);

  async function save() {
    setSaving(true);
    setError("");
    try {
      const result = await apiFetch<{ contract_number: string | null }>(path, {
        method: "PUT",
        body: JSON.stringify({ contract_number: draft.trim() || null }),
      });
      setCurrent(result.contract_number);
      setEditing(false);
    } catch {
      setError("Не удалось сохранить номер договора");
    } finally {
      setSaving(false);
    }
  }

  if (current === undefined && !error) return null;
  if (!canEdit && !current && !error) return null;

  return (
    <div className="flex flex-wrap items-center gap-2 text-xs">
      {editing ? (
        <>
          <div className="w-48">
            <Input
              aria-label="Номер договора"
              placeholder="Без номера"
              maxLength={64}
              autoFocus
              value={draft}
              disabled={saving}
              onChange={(event) => setDraft(event.target.value)}
              onKeyDown={(event) => {
                if (event.key === "Enter") {
                  event.preventDefault();
                  void save();
                }
                if (event.key === "Escape") setEditing(false);
              }}
            />
          </div>
          <Button type="button" size="sm" disabled={saving} onClick={() => void save()}>
            {saving ? "Сохраняем…" : !draft.trim() && current ? "Убрать номер" : "Сохранить"}
          </Button>
          <Button type="button" size="sm" variant="ghost" disabled={saving} onClick={() => setEditing(false)}>
            Отмена
          </Button>
        </>
      ) : (
        <>
          <span className="break-all">Номер договора: {current || "не указан"}</span>
          {canEdit && (
            <Button
              type="button"
              size="sm"
              variant="secondary"
              onClick={() => {
                setDraft(current || "");
                setEditing(true);
              }}
            >
              {current ? "Изменить" : "Указать"}
            </Button>
          )}
        </>
      )}
      {error && <p role="alert" className="text-status-danger-text">{error}</p>}
    </div>
  );
}
