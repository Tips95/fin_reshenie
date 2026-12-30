export type UserRole =
  | "owner"
  | "manager"
  | "head_manager"
  | "call_center"
  | "executor"
  | "bankruptcy_executor"
  | "agent"
  | "collector"
  | "operator";

export type CollectionCallResult = "reached" | "promised" | "no_answer" | "refused" | "other";

export type OrganizationType = "bankruptcy";

export interface OrganizationFeatures {
  document_collection: boolean;
  tasks: boolean;
  expenses: boolean;
  pricing: boolean;
  analytics: boolean;
}

export const DEFAULT_ORGANIZATION_FEATURES: OrganizationFeatures = {
  document_collection: true,
  tasks: true,
  expenses: true,
  pricing: true,
  analytics: true,
};

export type ClientStatus = "active" | "completed" | "defaulted" | "cancelled";

export type EngagementStage = "document_collection" | "bankruptcy";

export type DocumentCollectionStatus = "pending" | "paid";

export type ProcedureStage =
  | "contract_signed"
  | "deposit"
  | "financial_management"
  | "court"
  | "completed";

export type TaskStatus = "open" | "done" | "dismissed";

export type PaymentScheduleStatus = "pending" | "paid" | "partial" | "overdue";

export type ExpenseCategory = "salary" | "rent" | "utilities" | "marketing" | "other";

export type ExpenseGroup = "salary_project" | "production";

export type MandatoryPaymentType = "deposit" | "financial_management" | "court_fee";

export type MandatoryPaymentStatus = "pending" | "paid" | "partial" | "not_applicable";

export interface BankruptcyClient {
  id: string;
  full_name: string;
  contract_number: string | null;
  contract_date: string;
  deposit_date: string | null;
  recognized: boolean;
  manager_notice_pending: boolean;
  total_requests: number;
  pending_requests: number;
}

export interface BankruptcyRequest {
  id: string;
  comment: string;
  author: string;
  created_at: string;
  accepted_at: string | null;
  accepted_by: string | null;
}

interface RecognitionCase {
  client_id: string;
  full_name: string;
  contract_number: string | null;
  contract_date: string;
  created_at: string;
}

export interface PendingContact extends RecognitionCase {
  contact_id: string;
  phone: string;
}

export type ContactFilter = "all" | "pending" | "confirmed" | "unassigned";

export interface ContactReport {
  total: number;
  pending: number;
  confirmed: number;
  unassigned: number;
  items: Array<RecognitionCase & {
    manager_name: string | null;
    manager_active: boolean;
    client_notified_at: string | null;
    archived: boolean;
  }>;
}

export interface PendingBankruptcyRequest extends BankruptcyRequest {
  full_name: string;
  contract_number: string | null;
  contract_date: string;
  total_pending: number;
}

export type AuditAction = "create" | "update" | "delete";

export interface AuditLogEntry {
  id: string;
  organization_id: string;
  entity_type: string;
  entity_id: string;
  action: AuditAction;
  field_name: string | null;
  old_value: string | null;
  new_value: string | null;
  changed_by: string;
  changed_by_name: string | null;
  changed_at: string;
  entity_label?: string | null;
}

export interface LeadSchedule {
  days: number[];
  start: string;
  end: string;
  away_until: string | null;
}

export interface LeadDistribution {
  shares: Record<string, number> | null;
  managers: {
    id: string;
    full_name: string;
    in_lead_rotation: boolean;
    on_shift: boolean;
  }[];
}

export interface User {
  id: string;
  organization_id: string;
  organization_name: string;
  organization_type: OrganizationType;
  organization_features?: OrganizationFeatures;
  full_name: string;
  phone: string | null;
  email: string | null;
  role: UserRole;
  is_active: boolean;
  is_agent_curator?: boolean;
  in_lead_rotation?: boolean;
  lead_schedule?: LeadSchedule | null;
  telegram?: string | null;
  created_at?: string;
}

export interface Organization {
  id: string;
  name: string;
  organization_type: OrganizationType;
  features: OrganizationFeatures;
  created_at: string;
  green_api_configured?: boolean;
  green_api_url?: string | null;
  green_api_id_instance?: string | null;
  green_api_token_set?: boolean;
  green_api_from_env?: boolean;
}

export interface TokenResponse {
  access_token: string;
  refresh_token: string;
  token_type: string;
}

export type FolderStatus = "collecting" | "handed" | "problem";

export interface Client {
  folder_status?: FolderStatus | null;
  folder_with_executors?: boolean;
  folder_note?: string | null;
  folder_author?: string | null;
  folder_updated_at?: string | null;
  folder_check_on?: string | null;
  manual_procedure_stage?: ProcedureStage | null;
  id: string;
  organization_id: string;
  assigned_manager_id: string | null;
  full_name: string;
  phone: string;
  contract_date: string;
  debt_amount: string;
  status: ClientStatus;
  engagement_stage: EngagementStage;
  procedure_stage: ProcedureStage;
  is_deleted: boolean;
  created_at: string;
  updated_at: string;
  has_overdue?: boolean;
  overdue_amount?: string | null;
  overdue_days?: number | null;
  promised_pay_date?: string | null;
  last_call_result?: CollectionCallResult | null;
  document_collection_status?: DocumentCollectionStatus | null;
  document_collection_paid_date?: string | null;
  first_payment_date?: string | null;
  contract_total?: string | null;
  month_planned?: string | null;
  month_paid?: string | null;
  month_remainder?: string | null;
  payments_remaining?: number | null;
  manager_first_commission_collected?: boolean;
  manager_first_commission_collected_at?: string | null;
  manager_first_commission_collected_by?: string | null;
  manager_first_commission_collected_by_name?: string | null;
  source_agent_id?: string | null;
  brought_by_id?: string | null;
  agent_commission_collected?: boolean;
  latest_manager_note?: string | null;
  manager_notes_count?: number;
}

export interface ClientDueMonthSummary {
  month: string;
  clients_count: number;
  planned_total: string;
  remainder_total: string;
  collected_total: string;
  paid_due_count: number;
  unpaid_due_count: number;
  payments_remaining_total: number;
}

export interface ClientBrief {
  id: string;
  full_name: string;
  phone: string;
  contract_date: string;
  status: ClientStatus;
  engagement_stage: EngagementStage;
  procedure_stage: ProcedureStage;
  assigned_manager_id: string | null;
}

export interface ClientListResponse {
  items: Array<Client | ClientBrief>;
  total: number;
  page: number;
  page_size: number;
  total_pages: number;
  due_month_summary?: ClientDueMonthSummary | null;
}

export interface PricingTier {
  id: string;
  organization_id: string;
  min_amount: string;
  max_amount: string;
  total_cost: string;
  first_month_payment: string;
  second_month_payment: string;
  remaining_months_count: number;
  remaining_month_payment: string;
  total_months: number;
  is_active: boolean;
  effective_from: string;
}

export interface PriceList {
  min_debt_amount: string;
  document_collection_total: string;
  tiers: PricingTier[];
}

export interface InstallmentPlan {
  id: string;
  client_id: string;
  pricing_tier_id: string | null;
  total_amount: string;
  start_date: string;
  total_months: number;
  created_at: string;
}

export interface CollectionEvent {
  id: string;
  client_id: string;
  payment_schedule_id: string;
  author_id: string | null;
  author_name?: string | null;
  result: CollectionCallResult | null;
  promised_pay_date: string | null;
  promised_amount?: string | null;
  body: string | null;
  created_at: string;
}

export interface PaymentScheduleItem {
  id: string;
  installment_plan_id: string;
  month_number: number;
  due_date: string;
  agreed_day?: number | null;
  planned_amount: string;
  paid_amount: string;
  paid_date: string | null;
  status: PaymentScheduleStatus;
  deferred_until: string | null;
  deferral_comment: string | null;
  manager_note: string | null;
  overdue_waived: boolean;
  last_call_result?: CollectionCallResult | null;
  last_call_at?: string | null;
  promised_pay_date?: string | null;
  promised_amount?: string | null;
  collection_events?: CollectionEvent[];
}

export interface OverdueInstallment {
  payment_schedule_id: string;
  month_number: number;
  planned_amount: string;
  paid_amount: string;
  remainder: string;
  manager_note: string | null;
  promised_pay_date: string | null;
  promised_amount: string | null;
  promise_received: string | null;
  promise_broken: boolean;
}

export interface OverdueQueueItem {
  client_id: string;
  full_name: string;
  phone: string;
  status: ClientStatus;
  overdue_amount: string;
  overdue_days: number;
  age_group: string;
  paid_amount: string;
  installments: OverdueInstallment[];
  promise_broken: boolean;
  promised_amount: string | null;
  oldest_due_date: string;
  payment_schedule_id: string;
  month_number: number;
  manager_note: string | null;
  last_call_result: CollectionCallResult | null;
  last_call_at: string | null;
  promised_pay_date: string | null;
}

export interface OverdueQueueResponse {
  items: OverdueQueueItem[];
  total: number;
  total_overdue_amount: string;
}

export interface CollectionMetrics {
  opening_debt: string;
  recovered_amount: string;
  recovery_percent: string | null;
  added_debt: string;
  closing_debt: string;
  debt_change: string;
}

export interface CollectionReport {
  start: string;
  end: string;
  totals: CollectionMetrics | null;
  by_manager: (CollectionMetrics & { manager_id: string | null; manager_name: string | null })[];
  excluded_clients: number;
}

export type PaymentMethod = "cash" | "transfer" | "bank" | "unknown";

export interface PaymentCreate {
  operation_id: string;
  client_id: string;
  payment_schedule_id: string | null;
  amount: string;
  payment_date: string;
  payment_method: PaymentMethod;
  comment: string | null;
  is_refund?: boolean;
  refund_of_payment_id?: string;
}

export interface Payment {
  id: string;
  operation_id: string | null;
  refund_of_payment_id: string | null;
  payment_method: PaymentMethod;
  allocations: { payment_schedule_id: string; amount: string }[];
  client_id: string;
  payment_schedule_id: string | null;
  amount: string;
  payment_date: string;
  comment: string | null;
  created_by: string;
  is_deleted: boolean;
  is_refund: boolean;
  created_at: string;
}

export interface PricingTierSummary {
  id: string;
  min_amount: string;
  max_amount: string;
  total_cost: string;
  total_months: number;
}

export interface MandatoryPaymentRecord {
  id: string;
  amount: string;
  payment_date: string;
}

export interface MandatoryPayment {
  id: string;
  client_id: string;
  payment_type: MandatoryPaymentType;
  planned_amount: string;
  paid_amount: string;
  paid_date: string | null;
  status: MandatoryPaymentStatus;
  is_applicable: boolean;
  comment: string | null;
  payment_records?: MandatoryPaymentRecord[];
}

export interface DocumentCollection {
  id: string;
  client_id: string;
  total_amount: string;
  collection_fee: string;
  notary_fee: string;
  manager_commission: string;
  status: DocumentCollectionStatus;
  payment_method: PaymentMethod;
  paid_date: string | null;
}

export interface ClientDetail extends Client {
  installment_plan: InstallmentPlan | null;
  payment_schedule: PaymentScheduleItem[];
  matched_tier: PricingTierSummary | null;
  payments: Payment[];
  mandatory_payments: MandatoryPayment[];
  document_collection: DocumentCollection | null;
}

export interface ApiError {
  detail: string | Record<string, unknown> | Array<{ msg?: string }>;
}

export interface MandatoryPaymentBreakdown {
  deposit: string;
  financial_management: string;
  court_fee: string;
  total: string;
}

export interface DocumentCollectionBreakdown {
  collection_cash: string;
  notary_fee: string;
  manager_commission: string;
  paid_count: number;
}

export interface DashboardOverdueClientItem {
  id: string;
  full_name: string;
  phone: string;
  contract_date: string;
  status: ClientStatus;
  contract_total: string | null;
  overdue_amount?: string | null;
  overdue_days?: number | null;
  promised_pay_date?: string | null;
}

export interface CashBalance {
  month: string;
  opening_amount: string;
  comment: string | null;
  cash_on_hand?: string | null;
}

export interface CashDayLine {
  id: string;
  kind: string;
  kind_label: string;
  title: string;
  amount: string;
  payment_method: "cash" | "transfer" | "bank" | "unknown";
  period_month: string | null;
  comment: string | null;
  client_id: string | null;
  civil_case_id: string | null;
}

export interface CashDaySnapshot {
  lines: CashDayLine[];
  expenses: CashDayLine[];
  opening_balance: string;
  expense_total: string;
  closing_balance: string;
  by_method: Record<CashDayLine["payment_method"], string>;
}

export interface CashDayVersion {
  version: number;
  system_total: string | null;
  counted_amount: string;
  difference: string | null;
  checked_by: string | null;
  checked_by_name: string | null;
  checked_at: string;
  note: string | null;
  reason: string | null;
  snapshot: CashDaySnapshot | null;
}

export interface CashDayReport extends CashDaySnapshot {
  day: string;
  token: string;
  versions: CashDayVersion[];
  changes: {
    before: CashDayLine | null;
    after: CashDayLine | null;
    changed_by_name: string | null;
    changed_at: string | null;
  }[];
  system_total: string;
  counted_amount: string | null;
  difference: string | null;
  checked_by_name: string | null;
}

export interface CollectorDueMonthItem {
  client_id: string;
  full_name: string;
  phone: string;
  due_date: string;
  month_number: number;
  remainder: string;
  payment_schedule_id: string;
}

export interface CollectorOverduePreviewItem {
  client_id: string;
  full_name: string;
  phone: string;
  overdue_amount: string;
  overdue_days: number;
  promised_pay_date: string | null;
  last_call_result: CollectionCallResult | null;
}

export interface CollectorPromisedTodayItem {
  client_id: string;
  full_name: string;
  phone: string;
  overdue_amount: string;
  promised_pay_date: string;
  promised_amount: string | null;
  payment_schedule_id: string;
  manager_note: string | null;
}

export interface CollectorDashboard {
  period_month: string;
  is_current_month: boolean;
  expected_this_month: string;
  collectable_by_month_end: string;
  collected_this_month: string;
  overdue_amount: string;
  clients_overdue: number;
  promised_today_count: number;
  no_contact_count: number;
  due_this_month_preview: CollectorDueMonthItem[];
  overdue_preview: CollectorOverduePreviewItem[];
  promised_today_preview: CollectorPromisedTodayItem[];
}

export interface DashboardSummary {
  period_month: string;
  is_current_month: boolean;
  clients_total: number;
  clients_active: number;
  clients_overdue: number;
  clients_new_this_month: number;
  collection_in_progress: number;
  expected_this_month: string;
  collectable_by_month_end: string;
  collected_this_month: string;
  cash_received_this_month: string;
  overdue_amount: string;
  total_remainder: string;
  total_collected: string;
  active_contract_total: string;
  monthly_expenses: string;
  fixed_monthly_expenses: string;
  one_time_expenses_this_month: string;
  mandatory_paid_total: MandatoryPaymentBreakdown;
  mandatory_paid_this_month: MandatoryPaymentBreakdown;
  document_collection_total: DocumentCollectionBreakdown;
  document_collection_this_month: DocumentCollectionBreakdown;
  contracts_signed_this_month: number;
  org_profit_total: string;
  net_profit_this_month: string;
  cash_opening_balance: string;
  cash_opening_is_set: boolean;
  cash_opening_comment: string | null;
  cash_in_this_month: string;
  expenses_paid_this_month: string;
  expenses_remaining_this_month: string;
  cash_on_hand: string;
  cash_forecast_end: string;
  month_net_flow: string;
  month_net_forecast: string;
  mandatory_pending: MandatoryPaymentBreakdown | null;
  deposit_missing_count: number;
  deposit_missing_preview: { id: string; full_name: string }[];
  civil_cases_total: number;
  civil_cases_this_month: number;
  civil_income_total: string;
  civil_income_this_month: string;
  open_tasks_count: number;
  overdue_clients_preview: DashboardOverdueClientItem[];
}

export interface ClientProfitItem {
  client_id: string;
  full_name: string;
  contract_date: string;
  status: ClientStatus;
  debt_amount: string;
  installment_total: string | null;
  collected_total: string;
  mandatory_paid_total: string;
  profit: string;
  schedule_remainder: string;
  mandatory_remainder: string;
  has_overdue: boolean;
}

export interface MonthlyTrendPoint {
  month: string;
  collected: string;
  expected: string;
  expenses: string;
  mandatory_paid: string;
  net_profit: string;
  payments_count: number;
  collections_paid_count: number;
  contracts_signed_count: number;
  collection_cash: string;
}

export interface AnalyticsSummary {
  clients_count: number;
  collected_total: string;
  profit_total: string;
  schedule_remainder_total: string;
  monthly_expenses: string;
  mandatory_paid_total: MandatoryPaymentBreakdown;
  document_collection_total: DocumentCollectionBreakdown;
}

export interface AnalyticsOverview {
  summary: AnalyticsSummary;
  trends: MonthlyTrendPoint[];
  client_profits: ClientProfitItem[];
}

export interface ManagerCommissionItem {
  manager_id: string | null;
  manager_name: string;
  client_id: string;
  client_name: string;
  commission_amount: string;
  paid_date: string;
  document_collection_id: string;
}

export interface ManagerCommissionsOverview {
  total_commission: string;
  paid_count: number;
  items: ManagerCommissionItem[];
}

export interface ManagerFirstCommissionClientItem {
  client_id: string;
  client_name: string;
  contract_date: string;
  manager_id: string | null;
  manager_name: string;
  amount: string;
  collected: boolean;
  collected_at?: string | null;
  from_agent?: boolean;
  first_payment_date?: string | null;
  call_center_fee?: string | null;
}

export interface ManagerFirstCommissionManagerRow {
  manager_id: string | null;
  manager_name: string;
  clients_count: number;
  total_amount: string;
  to_pay_amount: string;
  paid_amount: string;
  clients: ManagerFirstCommissionClientItem[];
}

export interface ManagerFirstCommissionsOverview {
  month: string;
  commission_per_client: string;
  clients_count: number;
  total_amount: string;
  to_pay_amount: string;
  paid_amount: string;
  outstanding_to_pay_amount: string;
  managers: ManagerFirstCommissionManagerRow[];
}

export type CivilShareRole = "manager" | "executor" | "both";

export interface CivilShareLine {
  case_id: string;
  client_name: string;
  appeal_date: string;
  price: string;
  role: CivilShareRole;
  share_label: string;
  amount: string;
  collected: boolean;
}

export interface CivilSharePayeeRow {
  payee_id: string;
  payee_name: string;
  lines_count: number;
  total_amount: string;
  to_pay_amount: string;
  paid_amount: string;
  lines: CivilShareLine[];
}

export interface CivilSharesOverview {
  month: string;
  cases_count: number;
  total_amount: string;
  to_pay_amount: string;
  paid_amount: string;
  outstanding_to_pay_amount: string;
  payees: CivilSharePayeeRow[];
}

export interface CivilShareMark {
  case_id: string;
  role: CivilShareRole;
}

export interface MandatoryOutflowItem {
  client_id: string;
  client_name: string;
  payment_type: "deposit" | "financial_management";
  amount: string;
  payment_date: string;
}

export interface MandatoryOutflowMonth {
  month: string;
  deposit: string;
  financial_management: string;
  total: string;
}

export interface MandatoryOutflowsOverview {
  month: string;
  deposit: string;
  financial_management: string;
  total: string;
  items: MandatoryOutflowItem[];
  history: MandatoryOutflowMonth[];
}

export interface FunnelStageItem {
  stage: ProcedureStage;
  count: number;
}

export interface FunnelOverview {
  stages: FunnelStageItem[];
  total_clients: number;
}

export interface ManagerTask {
  id: string;
  organization_id: string;
  client_id: string;
  assigned_manager_id: string | null;
  payment_schedule_id: string | null;
  task_type: string;
  status: TaskStatus;
  title: string;
  note: string | null;
  overdue_days: number | null;
  due_date: string | null;
  completed_at: string | null;
  completed_by: string | null;
  client_name: string | null;
  client_phone: string | null;
  manager_name: string | null;
  schedule_due_date: string | null;
  remainder_amount: string | null;
  payment_window_label: string | null;
}

export interface OperatingExpense {
  id: string;
  organization_id: string;
  name: string;
  category: ExpenseCategory;
  expense_group: ExpenseGroup;
  amount: string;
  pay_day: number | null;
  is_active: boolean;
  sort_order: number;
}

export interface ExpensePayment {
  id: string;
  expense_id: string;
  amount: string;
  payment_date: string;
  period_month: string;
  comment: string | null;
  created_by: string;
  created_at: string;
  expense_name?: string;
  expense_group?: ExpenseGroup;
  created_by_name?: string;
}

export interface OneTimeExpense {
  id: string;
  name: string;
  amount: string;
  period_month: string;
  expense_date: string;
  comment: string | null;
  created_by: string;
  created_at: string;
  created_by_name?: string;
}

export interface QuestionnaireDebt {
  creditor: string;
  origin_date: string | null;
  monthly_payment: string;
  overdue_start_date: string | null;
  debt_amount: string;
}

export type InstallmentMode = "auto" | "manual";

export interface QuestionnaireInstallmentMonth {
  month: number;
  /** Сумма платежа строкой — как остальные денежные поля формы. */
  amount: string;
}

export interface QuestionnaireAsset {
  key: string;
  label: string;
  debtor: boolean | null;
  spouse: boolean | null;
}

export interface QuestionnaireDocumentItem {
  key: string;
  label: string;
  collected: boolean | null;
  extra_info: string;
}

export type LeadStatus = "new" | "in_progress" | "no_answer" | "unqualified" | "converted";
export type LeadCallOutcome = "answered" | "no_answer";

export interface QuestionnaireCall {
  id: string;
  outcome: LeadCallOutcome;
  comment: string | null;
  created_by_id: string | null;
  created_by_name: string | null;
  created_at: string;
}

export interface LeadManagerOption {
  id: string;
  full_name: string;
  role: UserRole | string;
}

export interface LeadStatsRow {
  manager_id: string | null;
  manager_name: string;
  leads_added: number;
  calls_total: number;
  calls_answered: number;
  calls_no_answer: number;
  unqualified: number;
  converted: number;
}

export interface LeadStats {
  day: string;
  rows: LeadStatsRow[];
  totals: LeadStatsRow;
}

export interface LeadDayCountManager {
  manager_id: string | null;
  manager_name: string;
  leads_added: number;
}

export interface LeadDayCountRow {
  day: string;
  leads_added: number;
  by_manager: LeadDayCountManager[];
}

export interface LeadCountsByDay {
  date_from: string;
  date_to: string;
  rows: LeadDayCountRow[];
  totals: number;
}

export interface QuestionnaireBrief {
  id: string;
  organization_id: string;
  client_id: string | null;
  civil_case_id: string | null;
  lead_source: string | null;
  pool_needs_attention: boolean;
  visit_kind: VisitKind | null;
  next_call_time: string | null;
  full_name: string;
  phone: string;
  registration_region: string | null;
  service_cost: string | null;
  filled_date: string | null;
  created_by_id: string | null;
  created_by_name: string | null;
  created_at: string;
  updated_at: string;
  lead_status: LeadStatus;
  unqualified_reason: string | null;
  next_call_at: string | null;
  last_call_at: string | null;
  call_attempts: number;
  appointment_at: string | null;
  appointment_time?: string | null;
  appointment_kind?: "civil" | "bankruptcy" | null;
  appointment_note: string | null;
  appointment_confirmed_at?: string | null;
  showed_at?: string | null;
  no_show_count?: number;
  desk_owner_id?: string | null;
  followup_by_id?: string | null;
  brought_by_id?: string | null;
  followup_requested_at?: string | null;
  pool_intake?: boolean;
  pool_assigned_at?: string | null;
  pool_accepted_at?: string | null;
  pool_accept_deadline?: string | null;
  pool_pass_count?: number;
  contact_outcome?: "answered" | "no_answer" | null;
  contact_comment?: string | null;
  notes: string | null;
  assigned_manager_id: string | null;
  assigned_manager_name: string | null;
  source_agent_id?: string | null;
  source_agent_name?: string | null;
  pd_consent_at?: string | null;
}

export type PoolLeadAccept =
  | { outcome: "answered"; comment: string; next_call_at?: string; next_call_time?: string }
  | { outcome: "no_answer"; comment: string | null; next_call_at: string; next_call_time: string };

export type VisitKind = "office" | "remote";

export interface LeadReportMetrics {
  leads: number;
  assignments: number;
  accepted_in_time: number;
  missed_calls: number;
  appointments: number;
  collections: number;
  lost: number;
  attempted: number;
  attempted_within_20m: number;
  answered: number;
  visits: number;
  contracts: number;
  first_payments: number;
  net_revenue: string;
  contract_conversion_pct: number | null;
  payment_conversion_pct: number | null;
  avg_first_call_minutes: number | null;
}

export interface LeadReport {
  date_from: string;
  date_to: string;
  source: string | null;
  available_sources: string[];
  loss_reasons: Record<string, number>;
  totals: LeadReportMetrics;
  by_manager: (LeadReportMetrics & { manager_id: string | null; manager_name: string })[];
  by_source: (LeadReportMetrics & { source: string | null })[];
}

export interface PoolManagerStat {
  manager_id: string;
  manager_name: string;
  role: string;
  received: number;
  accepted: number;
  missed: number;
  avg_accept_minutes: number | null;
  office: number;
  contracts: number;
}

export interface QuestionnaireComment {
  id: string;
  body: string;
  author_id: string | null;
  author_name: string | null;
  author_role: UserRole | string | null;
  created_at: string;
}

export interface Questionnaire extends QuestionnaireBrief {
  fake_income_documents: boolean | null;
  bank_accounts: string | null;
  has_guarantee_or_collateral: boolean | null;
  is_married: boolean | null;
  divorce_info: string | null;
  dependents: string | null;
  income_debtor: string | null;
  income_spouse: string | null;
  income_destination: string | null;
  has_property_encumbrance: boolean | null;
  property_encumbrance_details: string | null;
  has_recent_property_deals: boolean | null;
  recent_property_deals_details: string | null;
  property_debtor: string | null;
  property_spouse: string | null;
  has_weapon: boolean | null;
  weapon_details: string | null;
  installment_mode?: InstallmentMode;
  installment_schedule?: QuestionnaireInstallmentMonth[];
  debts: QuestionnaireDebt[];
  assets?: QuestionnaireAsset[];
  documents?: QuestionnaireDocumentItem[];
  calls: QuestionnaireCall[];
  comments?: QuestionnaireComment[];
}

export interface AgentInfo {
  id: string;
  full_name: string;
  phone: string | null;
  email: string | null;
  telegram: string | null;
  inn: string | null;
  is_active: boolean;
  curator_id: string | null;
  curator_name: string | null;
  created_at: string;
  terms_accepted_at: string | null;
  terms_version: string | null;
  agent_note: string | null;
  leads_total: number;
  contracts_total: number;
  earned_total: string;
  paid_total: string;
}

export interface AgentChatMessage {
  id: string;
  author_name: string;
  from_agent: boolean;
  mine: boolean;
  body: string;
  created_at: string;
}

export interface AgentChatThread {
  agent_id: string;
  agent_name: string;
  curator_name: string | null;
  is_active: boolean;
  last_body: string | null;
  last_at: string | null;
  last_from_agent: boolean;
}

export interface AgentCuratorOption {
  id: string;
  full_name: string;
  role: UserRole;
}

export interface AgentDetail {
  agent: AgentInfo;
  overview: AgentOverview;
}

export interface AppNotification {
  id: string;
  kind: string;
  title: string;
  body: string | null;
  link: string | null;
  actor_name: string | null;
  created_at: string;
  read_at: string | null;
}

export interface TodayAppointment {
  questionnaire_id: string | null;
  appointment_time?: string | null;
  full_name: string;
  phone: string;
  appointment_note: string | null;
  assigned_manager_name: string | null;
  link: string;
  needs_confirm?: boolean;
}

export interface CallCenterPayoutItem {
  kind: "bankruptcy" | "civil" | "waiting" | string;
  title: string;
  happened_on: string;
  amount: string;
  ready: boolean;
  operator_name?: string | null;
}

export type FollowupOutcome = "answered" | "no_answer" | "callback" | "visit" | "done";

export interface DeskHistoryEntry {
  id: string;
  questionnaire_id: string;
  created_at: string;
  operator_name: string;
  full_name: string;
  phone: string;
  outcome: LeadCallOutcome;
  comment: string | null;
}

export interface CallCenterPayouts {
  paid_by_month: Record<string, string>;
  total_amount: string;
  items: CallCenterPayoutItem[];
}

export interface AppNotificationList {
  items: AppNotification[];
  unread_count: number;
  today_appointments: TodayAppointment[];
}

export type AgentLeadStage =
  | "new"
  | "appointment"
  | "unqualified"
  | "visited"
  | "contract"
  | "earned"
  | "paid_out"
  | "cancelled";

export interface AgentLeadRow {
  questionnaire_id: string;
  full_name: string;
  phone: string;
  created_at: string;
  lead_status: LeadStatus;
  stage: AgentLeadStage;
  appointment_at: string | null;
  first_payment_date: string | null;
  commission_amount: string | null;
  commission_paid_at: string | null;
}

export interface AgentOverview {
  curator: {
    full_name: string;
    phone: string | null;
    email: string | null;
    telegram: string | null;
    whatsapp_group_url: string | null;
  } | null;
  commission_per_client: string;
  leads_total: number;
  appointments_total: number;
  contracts_total: number;
  earned_total: string;
  paid_total: string;
  to_pay_total: string;
  leads: AgentLeadRow[];
}

export interface AgentCommissionClientItem {
  client_id: string;
  client_name: string;
  contract_date: string;
  first_payment_date: string;
  agent_id: string;
  agent_name: string;
  amount: string;
  collected: boolean;
  collected_at: string | null;
}

export interface AgentCommissionAgentRow {
  agent_id: string;
  agent_name: string;
  inn: string | null;
  clients_count: number;
  total_amount: string;
  to_pay_amount: string;
  paid_amount: string;
  clients: AgentCommissionClientItem[];
}

export interface AgentCommissionsOverview {
  month: string;
  commission_per_client: string;
  clients_count: number;
  total_amount: string;
  to_pay_amount: string;
  paid_amount: string;
  outstanding_to_pay_amount: string;
  agents: AgentCommissionAgentRow[];
  awards: AgentAwardItem[];
}

export interface AgentAwardItem {
  id: string;
  month: string;
  agent_id: string;
  agent_name: string;
  inn: string | null;
  points: number;
  amount: string;
  paid: boolean;
  paid_at: string | null;
}

export type RankingPeriod = "month" | "all";

export interface AgentRankingEntry {
  place: number;
  agent_id: string | null;
  name: string;
  points: number;
  visits: number;
  contracts: number;
  wins: number;
  is_me: boolean;
}

export interface AgentRanking {
  period: RankingPeriod;
  month: string;
  points_visit: number;
  points_contract: number;
  bonus_amount: string;
  bonus_min_contracts: number;
  entries: AgentRankingEntry[];
  me: { place: number | null; points: number; gap_to_next: number | null } | null;
  winners: { month: string; name: string; points: number; is_me: boolean }[];
}

export type CivilCaseStage = "intake" | "documents" | "submitted" | "completed";
export type CivilCaseDocumentKind = "client" | "prepared";

export interface CivilCaseExecutorOption {
  id: string;
  full_name: string;
  role: UserRole | string;
}

export interface CivilCaseMovement {
  id: string;
  body: string;
  created_by_id: string | null;
  created_by_name: string | null;
  created_at: string;
}

export interface CivilCaseDocument {
  id: string;
  kind: CivilCaseDocumentKind;
  filename: string;
  content_type: string;
  size_bytes: number;
  uploaded_by_id: string | null;
  uploaded_by_name: string | null;
  created_at: string;
}

export interface CivilCasePayment {
  id: string;
  payment_method: PaymentMethod;
  amount: string;
  payment_date: string;
  comment: string | null;
  created_by_id: string | null;
  created_by_name: string | null;
  created_at: string;
}

export interface CivilCaseBrief {
  appointment_at?: string | null;
  appointment_time?: string | null;
  appointment_note?: string | null;
  id: string;
  full_name: string;
  phone: string;
  price: string;
  paid_total: string;
  remaining: string;
  appeal_date: string;
  subject: string;
  stage: CivilCaseStage;
  assigned_executor_id: string | null;
  assigned_executor_name: string | null;
  concluding_manager_id: string | null;
  concluding_manager_name: string | null;
  brought_by_id?: string | null;
  call_center_fee?: string | null;
  created_by_id: string | null;
  created_by_name: string | null;
  documents_prepared_at: string | null;
  submitted_at: string | null;
  executed_at: string | null;
  documents_count: number;
  client_documents_count: number;
  prepared_documents_count: number;
  created_at: string;
  updated_at: string;
}

export interface CivilCase extends CivilCaseBrief {
  documents_note: string | null;
  authority_name: string | null;
  execution_note: string | null;
  movements: CivilCaseMovement[];
  documents: CivilCaseDocument[];
  payments: CivilCasePayment[];
}

export type PaymentReminderKind = "due" | "overdue";
export type PaymentReminderSendStatus = "sent" | "failed" | "skipped";

export interface PaymentReminderItem {
  client_id: string;
  full_name: string;
  phone: string;
  kind: PaymentReminderKind;
  amount: string;
  due_date: string;
  message: string;
  has_phone: boolean;
  last_sent_at: string | null;
}

export interface PaymentRemindersPreview {
  period_month: string;
  green_api_configured: boolean;
  total: number;
  due_count: number;
  overdue_count: number;
  without_phone_count: number;
  already_sent_this_month: number;
  due_template: string;
  overdue_template: string;
  items: PaymentReminderItem[];
}

export interface PaymentReminderSendItemResult {
  client_id: string;
  full_name: string;
  kind: PaymentReminderKind;
  status: PaymentReminderSendStatus;
  error: string | null;
  id_message: string | null;
}

export interface PaymentRemindersSendResponse {
  period_month: string;
  batch_id: string;
  sent: number;
  failed: number;
  skipped: number;
  items: PaymentReminderSendItemResult[];
}


