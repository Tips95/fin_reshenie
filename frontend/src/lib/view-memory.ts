"use client";

import { useEffect, useState } from "react";

const QUERY_PREFIX = "rassrochka:list-query:";
const RESTORE_KEY = "rassrochka:restore-list";
const VIEW_PREFIX = "rassrochka:view:";

function storage(): Storage | null {
  if (typeof window === "undefined") return null;
  return window.sessionStorage;
}

export function rememberListQuery(path: string, query: string) {
  storage()?.setItem(QUERY_PREFIX + path, query);
}

export function markListRestore(path: string) {
  storage()?.setItem(RESTORE_KEY, path);
}

/** Query saved for this path, if the user left it and came back. Empty string is a real saved value. */
export function consumeListRestore(path: string): string | null {
  const store = storage();
  if (!store || store.getItem(RESTORE_KEY) !== path) return null;
  store.removeItem(RESTORE_KEY);
  return store.getItem(QUERY_PREFIX + path) ?? "";
}

export function rememberedListHref(path: string): string | null {
  const query = storage()?.getItem(QUERY_PREFIX + path);
  if (query == null) return null;
  return query ? `${path}?${query}` : path;
}

export function resolveListBackHref(explicit: string | null, fallback: string): string {
  const base = (explicit || fallback).split("?")[0] || fallback;
  const remembered = rememberedListHref(base);
  if (explicit?.includes("?")) return explicit;
  if (remembered?.includes("?")) return remembered;
  return explicit || remembered || fallback;
}

export function useListBackHref(explicit: string | null, fallback: string): string {
  const [href, setHref] = useState(explicit || fallback);
  useEffect(() => {
    setHref(resolveListBackHref(explicit, fallback));
  }, [explicit, fallback]);
  return href;
}

export function rememberViewState(key: string, value: unknown) {
  try {
    storage()?.setItem(VIEW_PREFIX + key, JSON.stringify(value));
  } catch {
    // sessionStorage can be full or blocked; filters still work for this visit.
  }
}

export function readViewState<T>(key: string): T | null {
  const raw = storage()?.getItem(VIEW_PREFIX + key);
  if (!raw) return null;
  try {
    return JSON.parse(raw) as T;
  } catch {
    return null;
  }
}
