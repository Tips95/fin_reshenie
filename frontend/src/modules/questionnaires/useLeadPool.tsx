"use client";

import { useCallback, useEffect, useMemo, useState, useSyncExternalStore } from "react";

import { Button } from "@/components/ui";
import { ApiRequestError, questionnairesApi } from "@/lib/api-client";
import { formatDateTime } from "@/lib/format";
import type { QuestionnaireBrief } from "@/lib/types";
import { useAuth } from "@/modules/auth/AuthProvider";

const CHANGE_EVENT = "pool-leads-changed";

export function notifyLeadChange() {
  window.dispatchEvent(new Event(CHANGE_EVENT));
}

interface Snapshot<T> {
  data: T | null;
  updatedAt: string | null;
  error: string | null;
}

function createQuery<T>(load: () => Promise<T>, interval: number, onIdle?: () => void) {
  const initial: Snapshot<T> = { data: null, updatedAt: null, error: null };
  let state = initial;
  let timer: number | undefined;
  let running = false;
  let invalidated = false;
  const listeners = new Set<() => void>();

  async function refresh() {
    if (!listeners.size || document.visibilityState !== "visible" || running) return;
    running = true;
    invalidated = false;
    try {
      const data = await load();
      if (!invalidated) state = { data, updatedAt: new Date().toISOString(), error: null };
    } catch (error) {
      state = {
        ...state,
        error: error instanceof ApiRequestError ? error.message : "Не удалось обновить данные",
      };
    } finally {
      running = false;
      if (invalidated) void refresh();
      else listeners.forEach((listener) => listener());
    }
  }

  function invalidate() {
    // A response that predates a mutation must not bring the previous assignment back.
    invalidated = true;
    void refresh();
  }

  function subscribe(listener: () => void) {
    listeners.add(listener);
    if (listeners.size === 1) {
      document.addEventListener("visibilitychange", refresh);
      window.addEventListener(CHANGE_EVENT, invalidate);
      if (interval) timer = window.setInterval(refresh, interval);
      void refresh();
    }
    return () => {
      listeners.delete(listener);
      if (listeners.size) return;
      document.removeEventListener("visibilitychange", refresh);
      window.removeEventListener(CHANGE_EVENT, invalidate);
      window.clearInterval(timer);
      queueMicrotask(() => {
        if (!listeners.size) onIdle?.();
      });
    };
  }

  function patch(change: (data: T) => T) {
    if (state.data === null) return;
    if (running) invalidated = true;
    state = { ...state, data: change(state.data) };
    listeners.forEach(listener => listener());
  }

  return { subscribe, refresh: invalidate, patch, snapshot: () => state, initial: () => initial };
}

type QueryStore<T> = ReturnType<typeof createQuery<T>>;
const pools = new Map<string, QueryStore<QuestionnaireBrief[]>>();
const disabled = () => () => {};

function useQuery<T>(store: QueryStore<T>, enabled: boolean) {
  const state = useSyncExternalStore(
    enabled ? store.subscribe : disabled,
    enabled ? store.snapshot : store.initial,
    store.initial,
  );
  return { ...state, refresh: store.refresh, patch: store.patch };
}

export function useLeadQuery<T>(load: () => Promise<T>, interval = 0, enabled = true) {
  const { user } = useAuth();
  const key = user ? `${user.organization_id}:${user.id}:${user.role}` : "";
  const store = useMemo(() => createQuery(load, key ? interval : 0), [load, interval, key]);
  return useQuery(store, enabled && Boolean(key));
}

const emptyLeads: QuestionnaireBrief[] = [];

export function useQuestionnaireList(enabled: boolean, search: string, createdOn = "", createdBy = "", manager = "") {
  const term = search.trim().length >= 2 ? search.trim() : "";
  const [query, setQuery] = useState(term);
  useEffect(() => {
    if (!term) {
      setQuery("");
      return;
    }
    const timer = window.setTimeout(() => setQuery(term), 250);
    return () => window.clearTimeout(timer);
  }, [term]);

  const load = useCallback(() => questionnairesApi.list({
    search: query || undefined,
    created_on: createdOn || undefined,
    created_by_id: createdOn && createdBy ? createdBy : undefined,
    manager_id: !createdOn && manager ? manager : undefined,
  }), [query, createdOn, createdBy, manager]);
  const result = useLeadQuery(load, 60000, enabled);
  return {
    ...result,
    items: result.data ?? emptyLeads,
    loading: !result.data && !result.error,
  };
}

export function useLeadPool(enabled = true) {
  const { user } = useAuth();
  const key = user && enabled ? `${user.organization_id}:${user.id}:${user.role}` : "";
  const store = useMemo(() => {
    const load = () => questionnairesApi.pool(true);
    if (!key || typeof window === "undefined") return createQuery(load, 0);
    let pool = pools.get(key);
    if (!pool) {
      pool = createQuery(load, 10_000, () => pools.delete(key));
      pools.set(key, pool);
    }
    return pool;
  }, [key]);
  const query = useQuery(store, Boolean(key));
  return {
    ...query,
    updateLead: (lead: QuestionnaireBrief) => store.patch(rows =>
      rows.map(row => row.id === lead.id ? { ...row, ...lead } : row)),
  };
}

export function LeadRefreshError({
  query,
}: {
  query: Pick<Snapshot<unknown>, "error" | "updatedAt"> & { refresh: () => void };
}) {
  if (!query.error) return null;
  return (
    <div role="status" className="alert-danger flex flex-wrap items-center justify-between gap-2">
      <span>
        {query.error}
        {query.updatedAt ? ` · Данные устарели. Обновлено ${formatDateTime(query.updatedAt)} МСК.` : ""}
      </span>
      <Button size="sm" type="button" variant="secondary" onClick={() => query.refresh()}>
        Повторить
      </Button>
    </div>
  );
}
