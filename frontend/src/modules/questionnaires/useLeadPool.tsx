"use client";

import { useCallback, useEffect, useMemo, useState } from "react";

import { createQuery, type QueryStore, usePollingQuery, useQuery } from "@/components/usePollingQuery";
import { questionnairesApi } from "@/lib/api-client";
import type { QuestionnaireBrief } from "@/lib/types";
import { useAuth } from "@/modules/auth/AuthProvider";

export { RefreshError as LeadRefreshError } from "@/components/usePollingQuery";

const CHANGE_EVENT = "pool-leads-changed";

export function notifyLeadChange() {
  window.dispatchEvent(new Event(CHANGE_EVENT));
}

const pools = new Map<string, QueryStore<QuestionnaireBrief[]>>();

export function useLeadQuery<T>(load: () => Promise<T>, interval = 0, enabled = true) {
  return usePollingQuery(load, CHANGE_EVENT, interval, enabled);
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
    if (!key || typeof window === "undefined") return createQuery(load, 0, CHANGE_EVENT);
    let pool = pools.get(key);
    if (!pool) {
      pool = createQuery(load, 10_000, CHANGE_EVENT, () => pools.delete(key));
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
