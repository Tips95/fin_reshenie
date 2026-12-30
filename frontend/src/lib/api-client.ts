import { clearTokens, getAccessToken, getRefreshToken, setTokens } from "./auth-storage";
import { getApiUrl } from "./api";
import { receiptChanged } from "./receipt-events";
import type {
  AgentAwardItem,
  AgentRanking,
  ApiError,
  BankruptcyClient,
  BankruptcyRequest,
  PendingBankruptcyRequest,
  ContactFilter,
  ContactReport,
  PendingContact,
  CashBalance,
  CashDayReport,
  RankingPeriod,
  Client,
  ClientBrief,
  ClientDetail,
  ClientListResponse,
  DashboardSummary,
  CollectorDashboard,
  AnalyticsOverview,
  FunnelOverview,
  ManagerCommissionsOverview,
  ManagerFirstCommissionsOverview,
  ManagerTask,
  InstallmentPlan,
  LeadDistribution,
  MandatoryPayment,
  OperatingExpense,
  ExpensePayment,
  OneTimeExpense,
  Payment,
  PaymentCreate,
  PaymentScheduleItem,
  PriceList,
  PricingTier,
  TokenResponse,
  AuditLogEntry,
  CollectionCallResult,
  Organization,
  CollectionReport,
  OverdueQueueResponse,
  User,
  CallCenterPayouts,
  Questionnaire,
  QuestionnaireBrief,
  PoolLeadAccept,
  VisitKind,
  LeadReport,
  PoolManagerStat,
  LeadCallOutcome,
  LeadCountsByDay,
  LeadManagerOption,
  LeadStats,
  LeadStatus,
  CivilCase,
  CivilCaseBrief,
  CivilCaseDocumentKind,
  CivilCaseExecutorOption,
  CivilShareMark,
  CivilSharesOverview,
  MandatoryOutflowsOverview,
  AgentCommissionsOverview,
  AgentChatMessage,
  AgentChatThread,
  AgentCuratorOption,
  AgentDetail,
  AgentInfo,
  AgentOverview,
  AppNotificationList,
  PaymentRemindersPreview,
  PaymentRemindersSendResponse,
} from "./types";

export class ApiRequestError extends Error {
  status: number;
  detail: unknown;

  constructor(message: string, status: number, detail?: unknown) {
    super(message);
    this.status = status;
    this.detail = detail;
  }
}

export type DuplicateClientConflict = {
  code: "duplicate_client";
  message: string;
  client_id: string;
  full_name?: string;
  phone?: string;
  engagement_stage?: string;
};

export function getDuplicateClientId(error: unknown): string | null {
  if (!(error instanceof ApiRequestError)) return null;
  const detail = error.detail;
  if (
    typeof detail === "object" &&
    detail !== null &&
    "client_id" in detail &&
    typeof (detail as { client_id: unknown }).client_id === "string"
  ) {
    return (detail as { client_id: string }).client_id;
  }
  return null;
}

export function getDuplicateQuestionnaireId(error: unknown): string | null {
  if (!(error instanceof ApiRequestError)) return null;
  const detail = error.detail;
  if (
    typeof detail === "object" &&
    detail !== null &&
    "questionnaire_id" in detail &&
    typeof (detail as { questionnaire_id: unknown }).questionnaire_id === "string"
  ) {
    return (detail as { questionnaire_id: string }).questionnaire_id;
  }
  return null;
}

function messageFromDetail(detail: unknown): string {
  if (typeof detail === "string") return detail;
  if (Array.isArray(detail)) {
    return detail
      .map((item) => {
        if (typeof item === "object" && item && "msg" in item) {
          return String((item as { msg: string }).msg);
        }
        return String(item);
      })
      .join("; ");
  }
  if (typeof detail === "object" && detail !== null && "message" in detail) {
    return String((detail as { message: unknown }).message);
  }
  return "Ошибка запроса";
}

async function parseError(response: Response): Promise<{ message: string; detail: unknown }> {
  try {
    const data = (await response.json()) as ApiError | { detail: unknown };
    const detail = data.detail;
    return { message: messageFromDetail(detail), detail };
  } catch {
    if (response.status === 404) {
      return { message: "Сервис не найден. Перезапустите backend.", detail: undefined };
    }
    if (response.status >= 500) {
      return { message: "Ошибка сервера. Попробуйте позже.", detail: undefined };
    }
    return { message: "Ошибка запроса", detail: undefined };
  }
}

async function throwApiError(response: Response): Promise<never> {
  const parsed = await parseError(response);
  throw new ApiRequestError(parsed.message, response.status, parsed.detail);
}

let refreshInFlight: Promise<boolean> | null = null;

async function refreshTokens(): Promise<boolean> {
  if (refreshInFlight) return refreshInFlight;

  refreshInFlight = (async () => {
    const refreshToken = getRefreshToken();
    if (!refreshToken) return false;

    const response = await fetch(getApiUrl("/auth/refresh"), {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ refresh_token: refreshToken }),
    });

    if (!response.ok) {
      clearTokens();
      return false;
    }

    const data = (await response.json()) as TokenResponse;
    setTokens(data.access_token, data.refresh_token);
    return true;
  })();

  try {
    return await refreshInFlight;
  } finally {
    refreshInFlight = null;
  }
}

export async function apiFetch<T>(path: string, init: RequestInit = {}): Promise<T> {
  const headers = new Headers(init.headers);
  if (init.body && !headers.has("Content-Type")) {
    headers.set("Content-Type", "application/json");
  }

  const accessToken = getAccessToken();
  if (accessToken) {
    headers.set("Authorization", `Bearer ${accessToken}`);
  }

  let response = await fetch(getApiUrl(path), { ...init, headers, cache: "no-store" });

  if (response.status === 401 && getRefreshToken()) {
    const refreshed = await refreshTokens();
    if (refreshed) {
      headers.set("Authorization", `Bearer ${getAccessToken()}`);
      response = await fetch(getApiUrl(path), { ...init, headers, cache: "no-store" });
    }
  }

  if (!response.ok) {
    if (response.status === 401) clearTokens();
    await throwApiError(response);
  }

  if (response.status === 204) {
    return undefined as T;
  }

  return (await response.json()) as T;
}

function stripWrappingQuotes(value: string): string {
  return value.trim().replace(/^["']|["']$/g, "");
}

function filenameFromDisposition(header: string | null, fallback: string): string {
  if (!header) return fallback;

  const encoded = header.match(/filename\*\s*=\s*(?:UTF-8''|utf-8'')?([^;]+)/i);
  if (encoded?.[1]) {
    try {
      const decoded = decodeURIComponent(stripWrappingQuotes(encoded[1]));
      if (decoded) return decoded;
    } catch {
      // malformed percent-encoding — fall through to filename= / fallback
    }
  }

  const quoted = header.match(/(?:^|;)\s*filename\s*=\s*"([^"]+)"/i);
  if (quoted?.[1]) return quoted[1];

  const plain = header.match(/(?:^|;)\s*filename\s*=\s*([^;]+)/i);
  const value = plain?.[1] ? stripWrappingQuotes(plain[1]) : "";
  if (value && !value.startsWith("*")) return value;

  return fallback;
}

export async function downloadFile(path: string, fallbackFilename: string): Promise<void> {
  const headers = new Headers();
  const accessToken = getAccessToken();
  if (accessToken) {
    headers.set("Authorization", `Bearer ${accessToken}`);
  }

  let response = await fetch(getApiUrl(path), { headers });

  if (response.status === 401 && getRefreshToken()) {
    const refreshed = await refreshTokens();
    if (refreshed) {
      headers.set("Authorization", `Bearer ${getAccessToken()}`);
      response = await fetch(getApiUrl(path), { headers });
    }
  }

  if (!response.ok) {
    if (response.status === 401) clearTokens();
    await throwApiError(response);
  }

  const blob = await response.blob();
  const url = URL.createObjectURL(blob);
  const link = document.createElement("a");
  link.href = url;
  link.download = filenameFromDisposition(
    response.headers.get("Content-Disposition"),
    fallbackFilename,
  );
  link.rel = "noopener";
  document.body.appendChild(link);
  link.click();
  window.setTimeout(() => {
    link.remove();
    URL.revokeObjectURL(url);
  }, 1500);
}

export async function uploadFile<T = unknown>(path: string, file: File, fieldName = "file"): Promise<T> {
  return uploadFiles<T>(path, [file], fieldName);
}

export async function uploadFiles<T = unknown>(
  path: string,
  files: File[],
  fieldName = "file",
): Promise<T> {
  if (files.length === 0) {
    throw new ApiRequestError("Выберите хотя бы один файл", 422);
  }

  const send = async (): Promise<Response> => {
    const formData = new FormData();
    for (const file of files) {
      formData.append(fieldName, file);
    }
    const headers = new Headers();
    const accessToken = getAccessToken();
    if (accessToken) {
      headers.set("Authorization", `Bearer ${accessToken}`);
    }
    return fetch(getApiUrl(path), {
      method: "POST",
      headers,
      body: formData,
    });
  };

  let response = await send();

  if (response.status === 401 && getRefreshToken()) {
    const refreshed = await refreshTokens();
    if (refreshed) {
      response = await send();
    }
  }

  if (!response.ok) {
    if (response.status === 401) clearTokens();
    await throwApiError(response);
  }

  if (response.status === 204) {
    return undefined as T;
  }

  return (await response.json()) as T;
}

export const authApi = {
  requestPasswordReset: (login: string) =>
    apiFetch<{ channel: "email" | "whatsapp" }>("/auth/request-password-reset", {
      method: "POST",
      body: JSON.stringify({ login }),
    }),
  resetPassword: (code: string, password: string) =>
    apiFetch<void>("/auth/reset-password", { method: "POST", body: JSON.stringify({ code, password }) }),
  login: (login: string, password: string) =>
    apiFetch<TokenResponse>("/auth/login", {
      method: "POST",
      body: JSON.stringify({ login, password }),
    }),
  me: () => apiFetch<User>("/auth/me"),
  agentSignup: () =>
    apiFetch<{ open: boolean; organization_name: string | null }>("/auth/agent-signup"),
  registerAgent: (data: AgentRegisterPayload) =>
    apiFetch<TokenResponse>("/auth/register-agent", {
      method: "POST",
      body: JSON.stringify(data),
    }),
};

export interface AgentRegisterPayload {
  full_name: string;
  phone: string;
  email?: string | null;
  telegram?: string | null;
  inn?: string | null;
  password: string;
  accept_terms: boolean;
  terms_version: string;
}

function chatPersonalPath(agentId?: string) {
  return agentId ? `/agent-chat/personal?agent_id=${agentId}` : "/agent-chat/personal";
}

export const agentChatApi = {
  threads: () => apiFetch<AgentChatThread[]>("/agent-chat/threads"),
  personal: (agentId?: string) => apiFetch<AgentChatMessage[]>(chatPersonalPath(agentId)),
  sendPersonal: (body: string, agentId?: string) =>
    apiFetch<AgentChatMessage>(chatPersonalPath(agentId), {
      method: "POST",
      body: JSON.stringify({ body }),
    }),
  shared: () => apiFetch<AgentChatMessage[]>("/agent-chat/shared"),
  sendShared: (body: string) =>
    apiFetch<AgentChatMessage>("/agent-chat/shared", { method: "POST", body: JSON.stringify({ body }) }),
  whatsappGroup: () => apiFetch<{ url: string | null }>("/agent-chat/whatsapp-group"),
  setWhatsappGroup: (url: string | null) =>
    apiFetch<{ url: string | null }>("/agent-chat/whatsapp-group", {
      method: "PUT",
      body: JSON.stringify({ url }),
    }),
};

export const agentsApi = {
  myOverview: () => apiFetch<AgentOverview>("/agents/me/overview"),
  list: () => apiFetch<AgentInfo[]>(`/agents?_=${Date.now()}`),
  get: (id: string) => apiFetch<AgentDetail>(`/agents/${id}`),
  curators: () => apiFetch<AgentCuratorOption[]>("/agents/curators"),
  priceList: () => apiFetch<PriceList>("/agents/price-list"),
  ranking: (period: RankingPeriod) => apiFetch<AgentRanking>(`/agents/ranking?period=${period}`),
  rebalance: () => apiFetch<{ moved: number }>("/agents/rebalance", { method: "POST" }),
  setAwardPaid: (id: string, paid: boolean) =>
    apiFetch<AgentAwardItem>(`/agents/awards/${id}`, {
      method: "PATCH",
      body: JSON.stringify({ paid }),
    }),
  signup: () => apiFetch<{ open: boolean }>("/agents/signup"),
  setSignup: (open: boolean) =>
    apiFetch<{ open: boolean }>("/agents/signup", { method: "PUT", body: JSON.stringify({ open }) }),
  setCurator: (id: string, curatorId: string | null) =>
    apiFetch<AgentInfo>(`/agents/${id}/curator`, {
      method: "PATCH",
      body: JSON.stringify({ curator_id: curatorId }),
    }),
  setActive: (id: string, isActive: boolean) =>
    apiFetch<AgentInfo>(`/agents/${id}/active`, {
      method: "PATCH",
      body: JSON.stringify({ is_active: isActive }),
    }),
  setNote: (id: string, note: string) =>
    apiFetch<AgentInfo>(`/agents/${id}/note`, {
      method: "PATCH",
      body: JSON.stringify({ note }),
    }),
  commissions: (month: string) =>
    apiFetch<AgentCommissionsOverview>(`/agents/commissions?month=${encodeURIComponent(month)}`),
  markCommissions: (clientIds: string[], collected: boolean) =>
    apiFetch<{ updated_count: number }>("/agents/commissions/mark", {
      method: "POST",
      body: JSON.stringify({ client_ids: clientIds, collected }),
    }),
};

export const notificationsApi = {
  list: () => apiFetch<AppNotificationList>(`/notifications?_=${Date.now()}`),
  unreadCount: () =>
    apiFetch<{ count: number; today_count: number; latest?: import("./types").AppNotification }>(
      `/notifications/unread-count?preview=true&_=${Date.now()}`),
  markRead: (ids?: string[]) =>
    apiFetch<{ count: number; today_count: number }>("/notifications/read", {
      method: "POST",
      body: JSON.stringify(ids ? { ids } : {}),
    }),
};

export const overduesApi = {
  list: () => apiFetch<OverdueQueueResponse>("/overdues"),
  effectiveness: (start: string, end: string) =>
    apiFetch<CollectionReport>(`/overdues/effectiveness?${new URLSearchParams({ start, end })}`),
};

export const paymentRemindersApi = {
  preview: (month?: string) =>
    apiFetch<PaymentRemindersPreview>(
      `/payment-reminders${month ? `?month=${encodeURIComponent(month)}` : ""}`,
    ),
  send: (data: {
    month?: string;
    client_ids?: string[];
    messages?: Record<string, string>;
  }) =>
    apiFetch<PaymentRemindersSendResponse>("/payment-reminders/send", {
      method: "POST",
      body: JSON.stringify(data),
    }),
};

export const organizationsApi = {
  current: () => apiFetch<Organization>("/organizations/current"),
  update: (data: Record<string, unknown>) =>
    apiFetch<Organization>("/organizations/current", {
      method: "PATCH",
      body: JSON.stringify(data),
    }),
};

export const pushApi = {
  config: () => apiFetch<{ public_key: string }>("/push/config"),
  subscribe: (data: { endpoint: string; p256dh: string; auth: string; device: string; vapid_key: string }) =>
    apiFetch<void>("/push/subscribe", { method: "POST", body: JSON.stringify(data) }),
  unsubscribe: (endpoint: string) =>
    apiFetch<void>("/push/subscribe", { method: "DELETE", body: JSON.stringify({ endpoint }), keepalive: true }),
  test: (endpoint: string) =>
    apiFetch<{ sent: number; errors: string[] }>("/push/test", {
      method: "POST",
      body: JSON.stringify({ endpoint }),
    }),
  status: (current: { endpoint?: string; p256dh?: string; auth?: string }) =>
    apiFetch<{
      devices: {
        id: string;
        name: string;
        current: boolean;
        reconnect: boolean;
        can_refresh: boolean;
        created_at: string;
        state: string | null;
        accepted_at: string | null;
        opened_at: string | null;
      }[];
      errors: { device_id: string; at: string; message: string }[];
    }>("/push/status", { method: "POST", body: JSON.stringify(current) }),
  opened: (id: string) => apiFetch<void>(`/push/opened/${encodeURIComponent(id)}`, { method: "POST" }),
};

export const dashboardApi = {
  summary: (month?: string) =>
    apiFetch<DashboardSummary>(`/dashboard/summary${month ? `?month=${month}` : ""}`),
  collector: (month?: string) =>
    apiFetch<CollectorDashboard>(`/dashboard/collector${month ? `?month=${month}` : ""}`),
  setCashBalance: (data: { month: string; opening_amount: string; comment?: string | null }) =>
    apiFetch<CashBalance>("/dashboard/cash-balance", {
      method: "PUT",
      body: JSON.stringify(data),
    }),
  setCashBalanceActual: (data: {
    month: string;
    actual_amount: string;
    comment?: string | null;
  }) =>
    apiFetch<CashBalance>("/dashboard/cash-balance/actual", {
      method: "PUT",
      body: JSON.stringify(data),
    }),
  carryForwardCashBalance: (month: string) =>
    apiFetch<CashBalance>("/dashboard/cash-balance/carry-forward", {
      method: "POST",
      body: JSON.stringify({ month }),
    }),
  cashDay: (day: string) =>
    apiFetch<CashDayReport>(`/dashboard/cash-day?day=${encodeURIComponent(day)}`),
  saveCashDay: (data: {
    day: string;
    token: string;
    counted_amount: string;
    note: string | null;
    action: "close" | "recheck";
    reason: string | null;
  }) =>
    apiFetch<CashDayReport>("/dashboard/cash-day", {
      method: "PUT",
      body: JSON.stringify(data),
    }),
};

export const analyticsApi = {
  overview: (months = 6) => apiFetch<AnalyticsOverview>(`/analytics/overview?months=${months}`),
  managerCommissions: (months = 6) =>
    apiFetch<ManagerCommissionsOverview>(`/analytics/manager-commissions?months=${months}`),
  managerFirstCommissions: (month: string) =>
    apiFetch<ManagerFirstCommissionsOverview>(
      `/analytics/manager-first-commissions?month=${encodeURIComponent(month)}`,
    ),
  civilShares: (month: string) =>
    apiFetch<CivilSharesOverview>(
      `/analytics/civil-shares?month=${encodeURIComponent(month)}`,
    ),
  mandatoryOutflows: (month: string) =>
    apiFetch<MandatoryOutflowsOverview>(
      `/analytics/mandatory-outflows?month=${encodeURIComponent(month)}`,
    ),
};

export const funnelApi = {
  overview: () => apiFetch<FunnelOverview>("/funnel/overview"),
};

export const tasksApi = {
  count: () => apiFetch<{ count: number }>("/tasks/count"),
  list: (status = "open") => apiFetch<ManagerTask[]>(`/tasks?status=${status}`),
  create: (data: Record<string, unknown>) =>
    apiFetch<ManagerTask>("/tasks", { method: "POST", body: JSON.stringify(data) }),
  update: (id: string, data: Record<string, unknown>) =>
    apiFetch<ManagerTask>(`/tasks/${id}`, { method: "PATCH", body: JSON.stringify(data) }),
};

export const usersApi = {
  distribution: () => apiFetch<LeadDistribution>("/users/lead-distribution"),
  saveDistribution: (shares: LeadDistribution["shares"]) =>
    apiFetch<LeadDistribution>("/users/lead-distribution", {
      method: "PUT", body: JSON.stringify({ shares }),
    }),
  recovery: (id: string) =>
    apiFetch<{ code: string; expires_at: string }>(`/users/${id}/password-recovery`, { method: "POST" }),
  list: () => apiFetch<User[]>(`/users?_=${Date.now()}`),
  create: (data: Record<string, unknown>) =>
    apiFetch<User>("/users", { method: "POST", body: JSON.stringify(data) }),
  update: (id: string, data: Record<string, unknown>) =>
    apiFetch<User>(`/users/${id}`, { method: "PATCH", body: JSON.stringify(data) }),
  deactivate: (id: string) => apiFetch<void>(`/users/${id}`, { method: "DELETE" }),
  remove: (id: string) => apiFetch<void>(`/users/${id}?permanent=true`, { method: "DELETE" }),
};

export const clientsApi = {
  list: (params?: {
    status?: string;
    procedure_stage?: string;
    engagement_stage?: string;
    overdue?: boolean;
    manager_id?: string;
    phone?: string;
    name?: string;
    contract_month?: string;
    due_month?: string;
    collection_view?: import("./client-list-filters").CollectionViewFilter;
    collection_paid_month?: string;
    sort_by?: string;
    sort_dir?: "asc" | "desc";
    page?: number;
    page_size?: number;
  }) => {
    const search = new URLSearchParams();
    if (params?.status) search.set("status", params.status);
    if (params?.procedure_stage) search.set("procedure_stage", params.procedure_stage);
    if (params?.engagement_stage) search.set("engagement_stage", params.engagement_stage);
    if (params?.overdue !== undefined) search.set("overdue", String(params.overdue));
    if (params?.manager_id) search.set("manager_id", params.manager_id);
    if (params?.phone) search.set("phone", params.phone);
    if (params?.name) search.set("name", params.name);
    if (params?.contract_month) search.set("contract_month", params.contract_month);
    if (params?.due_month) search.set("due_month", params.due_month);
    if (params?.collection_view) search.set("collection_view", params.collection_view);
    if (params?.collection_paid_month) {
      search.set("collection_paid_month", params.collection_paid_month);
    }
    if (params?.sort_by) search.set("sort_by", params.sort_by);
    if (params?.sort_dir) search.set("sort_dir", params.sort_dir);
    if (params?.page) search.set("page", String(params.page));
    if (params?.page_size) search.set("page_size", String(params.page_size));
    const query = search.toString();
    return apiFetch<ClientListResponse>(`/clients${query ? `?${query}` : ""}`);
  },
  get: (id: string) => apiFetch<Client | ClientBrief>(`/clients/${id}`),
  getDetail: (id: string) => apiFetch<ClientDetail>(`/clients/${id}/detail`),
  create: (data: Record<string, unknown>) =>
    apiFetch<Client>("/clients", { method: "POST", body: JSON.stringify(data) }),
  update: (id: string, data: Record<string, unknown>) =>
    apiFetch<Client>(`/clients/${id}`, { method: "PATCH", body: JSON.stringify(data) }),
  delete: (id: string) => apiFetch<void>(`/clients/${id}`, { method: "DELETE" }),
  alignPaymentDates: (id: string) =>
    apiFetch<{
      schedule_dates_updated: number;
      schedule_payments_updated: number;
      mandatory_records_updated: number;
    }>(`/clients/${id}/payments/align-schedule-dates`, { method: "POST" }),
  setManagerFirstCommission: (id: string, collected: boolean) =>
    apiFetch<Client>(`/clients/${id}/manager-first-commission`, {
      method: "PATCH",
      body: JSON.stringify({ collected }),
    }),
  setManagerFirstCommissionBulk: (clientIds: string[], collected: boolean) =>
    apiFetch<{ updated_count: number }>("/clients/manager-first-commission/bulk", {
      method: "POST",
      body: JSON.stringify({ client_ids: clientIds, collected }),
    }),
};

export const documentCollectionApi = {
  folder: (id: string, data: { status: import("./types").FolderStatus; note: string; check_on: string | null }) =>
    apiFetch<Client>(`/clients/${id}/folder`, { method: "PATCH", body: JSON.stringify(data) }),
  update: (
    clientId: string,
    data: {
      collection_fee: string;
      notary_fee: string;
      manager_commission: string;
      paid_date?: string | null;
    },
  ) =>
    apiFetch<import("./types").DocumentCollection>(
      `/clients/${clientId}/document-collection`,
      { method: "PATCH", body: JSON.stringify(data) },
    ).then(receiptChanged),
  recordPayment: (clientId: string, paymentDate: string, paymentMethod: import("./types").PaymentMethod) =>
    apiFetch<import("./types").DocumentCollection>(
      `/clients/${clientId}/document-collection/record`,
      { method: "POST", body: JSON.stringify({ payment_date: paymentDate, payment_method: paymentMethod }) },
    ).then(receiptChanged),
  unrecordPayment: (clientId: string) =>
    apiFetch<import("./types").DocumentCollection>(
      `/clients/${clientId}/document-collection/unrecord`,
      { method: "POST" },
    ).then(receiptChanged),
  convertToBankruptcy: (
    clientId: string,
    data: {
      auto_installment?: boolean;
      debt_amount?: string;
      contract_total?: string;
      contract_date?: string;
    },
  ) =>
    apiFetch<ClientDetail>(`/clients/${clientId}/convert-to-bankruptcy`, {
      method: "POST",
      body: JSON.stringify(data),
    }),
  revertToCollection: (clientId: string) =>
    apiFetch<ClientDetail>(`/clients/${clientId}/revert-to-collection`, {
      method: "POST",
    }),
};

export const questionnairesApi = {
  deskHistory: (month: string) =>
    apiFetch<import("./types").DeskHistoryEntry[]>(`/questionnaires/desk-history?month=${encodeURIComponent(month)}`),
  followupResult: (id: string, data: {
    result: import("./types").FollowupOutcome; requested_at: string; comment: string;
    day?: string; time?: string; manager_id?: string;
  }) => apiFetch<void>(`/questionnaires/${id}/followup-result`, { method: "POST", body: JSON.stringify(data) }),
  followups: () => apiFetch<QuestionnaireBrief[]>("/questionnaires/followups"),
  list: (params?: {
    client_id?: string;
    search?: string;
    lead_status?: LeadStatus;
    manager_id?: string;
    created_by_id?: string;
    created_on?: string;
    due_only?: boolean;
    appointment_due?: boolean;
    page?: number;
    page_size?: number;
  }) => {
    const search = new URLSearchParams();
    if (params?.client_id) search.set("client_id", params.client_id);
    if (params?.search) search.set("search", params.search);
    if (params?.lead_status) search.set("lead_status", params.lead_status);
    if (params?.manager_id) search.set("manager_id", params.manager_id);
    if (params?.created_by_id) search.set("created_by_id", params.created_by_id);
    if (params?.created_on) search.set("created_on", params.created_on);
    if (params?.due_only) search.set("due_only", "true");
    if (params?.appointment_due) search.set("appointment_due", "true");
    if (params?.page) search.set("page", String(params.page));
    if (params?.page_size) search.set("page_size", String(params.page_size));
    const query = search.toString();
    return apiFetch<QuestionnaireBrief[]>(`/questionnaires${query ? `?${query}` : ""}`);
  },
  get: (id: string) => apiFetch<Questionnaire>(`/questionnaires/${id}`),
  logCall: (
    id: string,
    data: { outcome: LeadCallOutcome; comment?: string | null; next_call_at?: string | null; next_call_time?: string | null },
  ) =>
    apiFetch<Questionnaire>(`/questionnaires/${id}/calls`, {
      method: "POST",
      body: JSON.stringify(data),
    }),
  setAppointment: (
    id: string,
    data: { appointment_at?: string | null; appointment_time?: string | null; appointment_kind?: string | null; appointment_note?: string | null },
  ) =>
    apiFetch<Questionnaire>(`/questionnaires/${id}/appointment`, {
      method: "POST",
      body: JSON.stringify(data),
    }),
  unqualify: (id: string, reason: string) =>
    apiFetch<Questionnaire>(`/questionnaires/${id}/unqualify`, {
      method: "POST",
      body: JSON.stringify({ reason }),
    }),
  reopen: (id: string) =>
    apiFetch<Questionnaire>(`/questionnaires/${id}/reopen`, { method: "POST" }),
  addComment: (id: string, body: string) =>
    apiFetch<Questionnaire>(`/questionnaires/${id}/comments`, {
      method: "POST",
      body: JSON.stringify({ body }),
    }),
  assign: (id: string, managerId: string | null) =>
    apiFetch<Questionnaire>(`/questionnaires/${id}/assign`, {
      method: "POST",
      body: JSON.stringify({ manager_id: managerId }),
    }),
  managers: () => apiFetch<LeadManagerOption[]>(`/questionnaires/managers?_=${Date.now()}`),
  dailyStats: (day?: string) =>
    apiFetch<LeadStats>(`/questionnaires/stats/daily${day ? `?day=${day}` : ""}`),
  countsByDay: (params?: { date_from?: string; date_to?: string; manager_id?: string }) => {
    const search = new URLSearchParams();
    if (params?.date_from) search.set("date_from", params.date_from);
    if (params?.date_to) search.set("date_to", params.date_to);
    if (params?.manager_id) search.set("manager_id", params.manager_id);
    const query = search.toString();
    return apiFetch<LeadCountsByDay>(`/questionnaires/stats/by-day${query ? `?${query}` : ""}`);
  },
  create: (data: Record<string, unknown>) =>
    apiFetch<Questionnaire>("/questionnaires", { method: "POST", body: JSON.stringify(data) }),
  requestFollowup: (id: string) =>
    apiFetch<Questionnaire>(`/questionnaires/${id}/followup`, { method: "POST" }),
  cancelFollowup: (id: string) =>
    apiFetch<Questionnaire>(`/questionnaires/${id}/followup`, { method: "DELETE" }),
  moveStage: (id: string, stage: "new" | "callback" | "talk" | "booked" | "lost") =>
    apiFetch<Questionnaire>(`/questionnaires/${id}/stage`, {
      method: "POST",
      body: JSON.stringify({ stage }),
    }),
  confirmVisit: (id: string) =>
    apiFetch<Questionnaire>(`/questionnaires/${id}/confirm-visit`, { method: "POST" }),
  markShowed: (id: string) =>
    apiFetch<Questionnaire>(`/questionnaires/${id}/showed`, { method: "POST" }),
  rebookVisit: (
    id: string,
    data: { appointment_at: string; appointment_time?: string | null; appointment_note?: string | null; manager_id: string },
  ) =>
    apiFetch<Questionnaire>(`/questionnaires/${id}/rebook`, {
      method: "POST",
      body: JSON.stringify(data),
    }),
  payouts: () => apiFetch<CallCenterPayouts>("/questionnaires/payouts"),
  visitCounts: () => apiFetch<{ today: number; month: number; own_today: number; own_month: number }>("/questionnaires/visit-counts"),
  moveDesk: (id: string, data: { stage: "working" | "visit"; day: string; time?: string; manager_id?: string }) =>
    apiFetch<Questionnaire>(`/questionnaires/${id}/desk-move`, { method: "POST", body: JSON.stringify(data) }),
  createDesk: (data: {
    phone: string;
    full_name?: string;
    situation: string;
    disposition: "booked" | "callback" | "no_answer" | "not_fit";
    appointment_at?: string | null;
    appointment_time?: string | null;
    appointment_note?: string | null;
    next_call_at?: string | null;
    manager_id?: string | null;
    reason?: string | null;
  }) =>
    apiFetch<Questionnaire>("/questionnaires/desk", {
      method: "POST",
      body: JSON.stringify(data),
    }),
  claimDesk: (id: string, phone: string, comment: string) =>
    apiFetch<Questionnaire>("/questionnaires/" + id + "/desk-claim", {
      method: "POST",
      body: JSON.stringify({ phone, comment }),
    }),
  updateDesk: (id: string, data: { phone: string; full_name?: string; situation: string }) =>
    apiFetch<Questionnaire>(`/questionnaires/${id}/desk`, {
      method: "PATCH",
      body: JSON.stringify(data),
    }),
  update: (id: string, data: Record<string, unknown>) =>
    apiFetch<Questionnaire>(`/questionnaires/${id}`, {
      method: "PATCH",
      body: JSON.stringify(data),
    }),
  remove: (id: string) => apiFetch<void>(`/questionnaires/${id}`, { method: "DELETE" }),
  pool: (activeOnly = false) =>
    apiFetch<QuestionnaireBrief[]>(`/questionnaires/pool${activeOnly ? "?active_only=true" : ""}`),
  closedPool: (day?: string) =>
    apiFetch<QuestionnaireBrief[]>(`/questionnaires/pool?closed_only=true${day ? `&created_on=${day}` : ""}`),
  poolStats: () => apiFetch<PoolManagerStat[]>("/questionnaires/pool/stats"),
  leadReport: (params: { date_from: string; date_to: string; source?: string }) =>
    apiFetch<LeadReport>(`/lead-report?${new URLSearchParams(params)}`),
  createPool: (data: { phone: string; full_name: string; note: string; lead_source: string | null }) =>
    apiFetch<Questionnaire>("/questionnaires/pool", {
      method: "POST",
      body: JSON.stringify(data),
    }),
  acceptPool: (id: string, data: PoolLeadAccept) =>
    apiFetch<Questionnaire>(`/questionnaires/${id}/accept`, {
      method: "POST",
      body: JSON.stringify(data),
    }),
  transferPool: (id: string, target: "owner" | "head_manager") =>
    apiFetch<Questionnaire>(`/questionnaires/${id}/transfer`, {
      method: "POST",
      body: JSON.stringify({ target }),
    }),
  reassignPool: (id: string, managerId: string) =>
    apiFetch<Questionnaire>(`/questionnaires/${id}/reassign`, {
      method: "POST",
      body: JSON.stringify({ manager_id: managerId }),
    }),
  pinPool: (id: string, managerId?: string | null) =>
    apiFetch<Questionnaire>(`/questionnaires/${id}/pin`, {
      method: "POST",
      body: JSON.stringify({ manager_id: managerId ?? null }),
    }),
  deletePool: (id: string, reason?: string) =>
    apiFetch<void>(`/questionnaires/pool/${id}${reason ? `?reason=${encodeURIComponent(reason)}` : ""}`, {
      method: "DELETE",
    }),
  createClient: (id: string, data?: { contract_date?: string; visit_kind?: VisitKind }) =>
    apiFetch<Questionnaire>(`/questionnaires/${id}/create-client`, {
      method: "POST",
      body: JSON.stringify(data ?? {}),
    }),
  downloadPdf: (id: string, fallbackFilename = "anketa.pdf") =>
    downloadFile(`/questionnaires/${id}/pdf`, fallbackFilename),
};

export const civilCasesApi = {
  list: (params?: { search?: string; stage?: string }) => {
    const search = new URLSearchParams();
    if (params?.search) search.set("search", params.search);
    if (params?.stage) search.set("stage", params.stage);
    const query = search.toString();
    return apiFetch<CivilCaseBrief[]>(`/civil-cases${query ? `?${query}` : ""}`);
  },
  executors: () => apiFetch<CivilCaseExecutorOption[]>("/civil-cases/executors"),
  managers: () => apiFetch<CivilCaseExecutorOption[]>("/civil-cases/managers"),
  get: (id: string) => apiFetch<CivilCase>(`/civil-cases/${id}`),
  create: (data: Record<string, unknown> & { questionnaire_id?: string }) =>
    apiFetch<CivilCase>("/civil-cases", { method: "POST", body: JSON.stringify(data) }),
  update: (id: string, data: Record<string, unknown>) =>
    apiFetch<CivilCase>(`/civil-cases/${id}`, {
      method: "PATCH",
      body: JSON.stringify(data),
    }),
  remove: (id: string) => apiFetch<void>(`/civil-cases/${id}`, { method: "DELETE" }),
  markShares: (marks: CivilShareMark[], collected: boolean) =>
    apiFetch<{ updated_count: number }>("/civil-cases/shares", {
      method: "POST",
      body: JSON.stringify({ marks, collected }),
    }),
  addMovement: (id: string, body: string) =>
    apiFetch<CivilCase>(`/civil-cases/${id}/movements`, {
      method: "POST",
      body: JSON.stringify({ body }),
    }),
  addPayment: (id: string, data: {
    amount: string; payment_date: string; comment?: string | null;
    operation_id: string; payment_method: import("./types").PaymentMethod;
  }) =>
    apiFetch<CivilCase>(`/civil-cases/${id}/payments`, {
      method: "POST",
      body: JSON.stringify(data),
    }).then(receiptChanged),
  deletePayment: (id: string, paymentId: string) =>
    apiFetch<CivilCase>(`/civil-cases/${id}/payments/${paymentId}`, { method: "DELETE" }).then(receiptChanged),
  uploadDocument: (id: string, file: File, kind: CivilCaseDocumentKind) =>
    uploadFiles<CivilCase>(`/civil-cases/${id}/documents?kind=${kind}`, [file], "files"),
  uploadDocuments: (id: string, files: File[], kind: CivilCaseDocumentKind) =>
    uploadFiles<CivilCase>(`/civil-cases/${id}/documents?kind=${kind}`, files, "files"),
  downloadDocument: (caseId: string, documentId: string, fallbackFilename: string) =>
    downloadFile(`/civil-cases/${caseId}/documents/${documentId}`, fallbackFilename),
  deleteDocument: (caseId: string, documentId: string) =>
    apiFetch<CivilCase>(`/civil-cases/${caseId}/documents/${documentId}`, { method: "DELETE" }),
};

export const auditApi = {
  list: (params?: {
    entity_type?: string;
    entity_id?: string;
    client_id?: string;
    changed_by?: string;
    date_from?: string;
    date_to?: string;
    limit?: number;
  }) => {
    const search = new URLSearchParams();
    if (params?.entity_type) search.set("entity_type", params.entity_type);
    if (params?.entity_id) search.set("entity_id", params.entity_id);
    if (params?.client_id) search.set("client_id", params.client_id);
    if (params?.changed_by) search.set("changed_by", params.changed_by);
    if (params?.date_from) search.set("date_from", params.date_from);
    if (params?.date_to) search.set("date_to", params.date_to);
    if (params?.limit) search.set("limit", String(params.limit));
    const query = search.toString();
    return apiFetch<AuditLogEntry[]>(`/audit-logs${query ? `?${query}` : ""}`);
  },
  recent: (limit = 50) => apiFetch<AuditLogEntry[]>(`/audit-logs/recent?limit=${limit}`),
};

export const pricingApi = {
  list: () => apiFetch<PricingTier[]>("/pricing-tiers"),
  create: (data: Record<string, unknown>) =>
    apiFetch<PricingTier>("/pricing-tiers", { method: "POST", body: JSON.stringify(data) }),
  update: (id: string, data: Record<string, unknown>) =>
    apiFetch<PricingTier>(`/pricing-tiers/${id}`, {
      method: "PATCH",
      body: JSON.stringify(data),
    }),
};

const budgetUrl = (month: string, id?: string) =>
  `/operating-expenses${id ? `/${id}` : ""}?period_month=${encodeURIComponent(month)}`;

export const expensesApi = {
  list: (month: string) => apiFetch<OperatingExpense[]>(budgetUrl(month)),
  create: (data: Record<string, unknown>, month: string) =>
    apiFetch<OperatingExpense>(budgetUrl(month), {
      method: "POST",
      body: JSON.stringify(data),
    }),
  update: (id: string, data: Record<string, unknown>, month: string) =>
    apiFetch<OperatingExpense>(budgetUrl(month, id), {
      method: "PATCH",
      body: JSON.stringify(data),
    }),
  delete: (id: string, month: string) =>
    apiFetch<void>(budgetUrl(month, id), { method: "DELETE" }),
  listPayments: (params?: { period_month?: string; expense_group?: string }) => {
    const search = new URLSearchParams();
    if (params?.period_month) search.set("period_month", params.period_month);
    if (params?.expense_group) search.set("expense_group", params.expense_group);
    const query = search.toString();
    return apiFetch<ExpensePayment[]>(`/operating-expenses/payments${query ? `?${query}` : ""}`);
  },
  recordPayment: (expenseId: string, data: Record<string, unknown>) =>
    apiFetch<ExpensePayment>(`/operating-expenses/${expenseId}/payments`, {
      method: "POST",
      body: JSON.stringify(data),
    }),
  updatePayment: (paymentId: string, data: Record<string, unknown>) =>
    apiFetch<ExpensePayment>(`/operating-expenses/payments/${paymentId}`, {
      method: "PATCH",
      body: JSON.stringify(data),
    }),
  listOneTime: (params?: { period_month?: string }) => {
    const search = new URLSearchParams();
    if (params?.period_month) search.set("period_month", params.period_month);
    const query = search.toString();
    return apiFetch<OneTimeExpense[]>(`/operating-expenses/one-time${query ? `?${query}` : ""}`);
  },
  createOneTime: (data: Record<string, unknown>) =>
    apiFetch<OneTimeExpense>("/operating-expenses/one-time", {
      method: "POST",
      body: JSON.stringify(data),
    }),
  updateOneTime: (id: string, data: Record<string, unknown>) =>
    apiFetch<OneTimeExpense>(`/operating-expenses/one-time/${id}`, {
      method: "PATCH",
      body: JSON.stringify(data),
    }),
  deleteOneTime: (id: string) =>
    apiFetch<void>(`/operating-expenses/one-time/${id}`, { method: "DELETE" }),
};

export const scheduleApi = {
  reschedule: (clientId: string, planId: string, data: import("./reschedule").RescheduleRequest) =>
    apiFetch<{ changed: number }>(`/payment-schedule/${clientId}/installment-plans/${planId}/reschedule`, {
      method: "POST",
      body: JSON.stringify(data),
    }).then(receiptChanged),
  defer: (scheduleId: string, data: { deferred_until: string; comment: string }) =>
    apiFetch<PaymentScheduleItem>(`/payment-schedule/${scheduleId}/defer`, {
      method: "POST",
      body: JSON.stringify(data),
    }),
  waiveOverdue: (scheduleId: string, data?: { comment?: string }) =>
    apiFetch<PaymentScheduleItem>(`/payment-schedule/${scheduleId}/waive-overdue`, {
      method: "POST",
      body: JSON.stringify(data ?? {}),
    }),
  update: (
    scheduleId: string,
    data: { planned_amount?: string; due_date?: string; redistribute_remaining?: boolean },
  ) =>
    apiFetch<PaymentScheduleItem>(`/payment-schedule/${scheduleId}`, {
      method: "PATCH",
      body: JSON.stringify(data),
    }),
  updateNote: (scheduleId: string, managerNote: string | null) =>
    apiFetch<PaymentScheduleItem>(`/payment-schedule/${scheduleId}/note`, {
      method: "PATCH",
      body: JSON.stringify({ manager_note: managerNote }),
    }),
  collection: (
    scheduleId: string,
    data: {
      manager_note?: string | null;
      clear_manager_note?: boolean;
      call_result?: CollectionCallResult | null;
      promised_pay_date?: string | null;
      promised_amount?: string | null;
      clear_promised_pay_date?: boolean;
    },
  ) =>
    apiFetch<PaymentScheduleItem>(`/payment-schedule/${scheduleId}/collection`, {
      method: "POST",
      body: JSON.stringify(data),
    }),
  delete: (scheduleId: string) =>
    apiFetch<void>(`/payment-schedule/${scheduleId}`, { method: "DELETE" }),
  addMonth: (
    clientId: string,
    planId: string,
    data: { planned_amount: string; due_date?: string },
  ) =>
    apiFetch<PaymentScheduleItem>(
      `/payment-schedule/${clientId}/installment-plans/${planId}/payment-schedule`,
      {
        method: "POST",
        body: JSON.stringify(data),
      },
    ),
};

export const bankruptcyApi = {
  list: (search: string, pendingOnly: boolean, offset: number, limit: number, recognized?: boolean) => {
    const query = new URLSearchParams({
      q: search, pending_only: String(pendingOnly), offset: String(offset), limit: String(limit),
    });
    if (recognized !== undefined) query.set("recognized", String(recognized));
    return apiFetch<{ items: BankruptcyClient[]; total: number }>(`/bankruptcy/clients?${query}`);
  },
  recognize: (clientId: string) =>
    apiFetch<{ changed: boolean; manager_notified: boolean | null }>(
      `/bankruptcy/clients/${clientId}/recognize`, { method: "POST" },
    ),
  history: (clientId: string) =>
    apiFetch<BankruptcyRequest[]>(`/bankruptcy/clients/${clientId}/requests`),
  send: (clientId: string, comment: string) =>
    apiFetch<BankruptcyRequest>(`/bankruptcy/clients/${clientId}/requests`, {
      method: "POST", body: JSON.stringify({ comment }),
    }),
  pending: () => apiFetch<PendingBankruptcyRequest | null>("/bankruptcy/pending"),
  pendingContacts: () => apiFetch<PendingContact[]>("/bankruptcy/contacts/pending"),
  confirmContact: (id: string) => apiFetch<void>(`/bankruptcy/contacts/${id}/confirm`, { method: "POST" }),
  contactReport: (search: string, status: ContactFilter, offset: number, limit: number) => {
    const query = new URLSearchParams({ q: search, status, offset: String(offset), limit: String(limit) });
    return apiFetch<ContactReport>(`/bankruptcy/contacts/report?${query}`);
  },
  accept: (id: string) => apiFetch<void>(`/bankruptcy/requests/${id}/accept`, { method: "POST" }),
};

export const mandatoryPaymentsApi = {
  update: (clientId: string, paymentId: string, data: Record<string, unknown>) =>
    apiFetch<MandatoryPayment>(`/clients/${clientId}/mandatory-payments/${paymentId}`, {
      method: "PATCH",
      body: JSON.stringify(data),
    }).then(receiptChanged),
  record: (clientId: string, paymentId: string, data: Record<string, unknown>) =>
    apiFetch<MandatoryPayment>(`/clients/${clientId}/mandatory-payments/${paymentId}/record`, {
      method: "POST",
      body: JSON.stringify(data),
    }).then(receiptChanged),
  deleteRecord: (clientId: string, paymentId: string, recordId: string) =>
    apiFetch<MandatoryPayment>(
      `/clients/${clientId}/mandatory-payments/${paymentId}/records/${recordId}`,
      { method: "DELETE" },
    ).then(receiptChanged),
  updateRecord: (
    clientId: string,
    paymentId: string,
    recordId: string,
    data: { payment_date?: string; amount?: string },
  ) =>
    apiFetch<MandatoryPayment>(
      `/clients/${clientId}/mandatory-payments/${paymentId}/records/${recordId}`,
      {
        method: "PATCH",
        body: JSON.stringify(data),
      },
    ).then(receiptChanged),
};

export const installmentApi = {
  list: (clientId: string) =>
    apiFetch<InstallmentPlan[]>(`/clients/${clientId}/installment-plans`),
  update: (clientId: string, planId: string, data: { total_amount: string }) =>
    apiFetch<InstallmentPlan>(`/clients/${clientId}/installment-plans/${planId}`, {
      method: "PATCH",
      body: JSON.stringify(data),
    }),
  generateFromTier: (
    clientId: string,
    data: { debt_amount: string; contract_date?: string },
  ) =>
    apiFetch<InstallmentPlan>(`/clients/${clientId}/installment-plans/from-tier`, {
      method: "POST",
      body: JSON.stringify(data),
    }),
  schedule: (clientId: string, planId: string) =>
    apiFetch<PaymentScheduleItem[]>(
      `/payment-schedule/${clientId}/installment-plans/${planId}/payment-schedule`,
    ),
};

export const paymentsApi = {
  list: (clientId?: string) => {
    const query = clientId ? `?client_id=${clientId}` : "";
    return apiFetch<Payment[]>(`/payments${query}`);
  },
  create: (data: PaymentCreate) =>
    apiFetch<Payment>("/payments", { method: "POST", body: JSON.stringify(data) }).then(receiptChanged),
  delete: (id: string) => apiFetch<void>(`/payments/${id}`, { method: "DELETE" }).then(receiptChanged),
  update: (id: string, data: Partial<Pick<Payment, "payment_date" | "amount" | "comment" | "payment_method">>) =>
    apiFetch<Payment>(`/payments/${id}`, { method: "PATCH", body: JSON.stringify(data) }).then(receiptChanged),
  downloadReceipt: (id: string, fallbackFilename = "receipt.pdf") =>
    downloadFile(`/payments/${id}/receipt`, fallbackFilename),
  sendReceiptWhatsapp: (id: string) =>
    apiFetch<{ id_message: string | null }>(`/payments/${id}/receipt/whatsapp`, { method: "POST" }),
};

function buildExportQuery(params?: Record<string, string | boolean | undefined>): string {
  const search = new URLSearchParams();
  if (!params) return "";
  for (const [key, value] of Object.entries(params)) {
    if (value !== undefined && value !== "") {
      search.set(key, String(value));
    }
  }
  const query = search.toString();
  return query ? `?${query}` : "";
}

export const exportsApi = {
  clients: (params?: {
    status?: string;
    procedure_stage?: string;
    engagement_stage?: string;
    overdue?: boolean;
    manager_id?: string;
    phone?: string;
    name?: string;
    contract_month?: string;
    due_month?: string;
    collection_view?: import("./client-list-filters").CollectionViewFilter;
    sort_by?: string;
    sort_dir?: "asc" | "desc";
  }) =>
    downloadFile(`/exports/clients.xlsx${buildExportQuery(params)}`, "clients.xlsx"),
  clientDetail: (clientId: string) =>
    downloadFile(`/exports/clients/${clientId}.xlsx`, "client.xlsx"),
  overdueClients: () => downloadFile("/exports/overdue-clients.xlsx", "overdue_clients.xlsx"),
};
