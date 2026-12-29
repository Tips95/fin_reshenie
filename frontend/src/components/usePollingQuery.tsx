"use client";

import { useMemo, useSyncExternalStore } from "react";

import { Button } from "@/components/ui";
import { ApiRequestError } from "@/lib/api-client";
import { formatDateTime } from "@/lib/format";
import { useAuth } from "@/modules/auth/AuthProvider";

interface Snapshot<T> {
  data: T | null;
  updatedAt: string | null;
  error: string | null;
}

export function createQuery<T>(load: () => Promise<T>, interval: number, changeEvent: string, onIdle?: () => void) {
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
    // A response that predates a mutation must not bring stale data back.
    invalidated = true;
    void refresh();
  }

  function subscribe(listener: () => void) {
    listeners.add(listener);
    if (listeners.size === 1) {
      document.addEventListener("visibilitychange", refresh);
      window.addEventListener(changeEvent, invalidate);
      if (interval) timer = window.setInterval(refresh, interval);
      void refresh();
    }
    return () => {
      listeners.delete(listener);
      if (listeners.size) return;
      document.removeEventListener("visibilitychange", refresh);
      window.removeEventListener(changeEvent, invalidate);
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

export type QueryStore<T> = ReturnType<typeof createQuery<T>>;
const disabled = () => () => {};

export function useQuery<T>(store: QueryStore<T>, enabled: boolean) {
  const state = useSyncExternalStore(
    enabled ? store.subscribe : disabled,
    enabled ? store.snapshot : store.initial,
    store.initial,
  );
  return { ...state, refresh: store.refresh, patch: store.patch };
}

export function usePollingQuery<T>(load: () => Promise<T>, changeEvent: string, interval: number, enabled = true) {
  const { user } = useAuth();
  const key = user ? `${user.organization_id}:${user.id}:${user.role}` : "";
  const store = useMemo(() => createQuery(load, key ? interval : 0, changeEvent), [load, interval, key, changeEvent]);
  return useQuery(store, enabled && Boolean(key));
}

export function RefreshError({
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
