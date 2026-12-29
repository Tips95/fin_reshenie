import {
  DEFAULT_ORGANIZATION_FEATURES,
  type CivilCaseExecutorOption,
  type OrganizationFeatures,
  type User,
} from "@/lib/types";

export function getOrganizationFeatures(user: User | null | undefined): OrganizationFeatures {
  return user?.organization_features ?? DEFAULT_ORGANIZATION_FEATURES;
}

export function isCollectionStaff(user: User | null | undefined): boolean {
  return user?.role === "call_center";
}

/** Коллектор: просрочки, заметки и результат звонка — без внесения платежей. */
export function isCollector(user: User | null | undefined): boolean {
  return user?.role === "collector";
}

/** Колл-центр: запись на приём и закрепление лида за менеджером. */
export function isCallOperator(user: User | null | undefined): boolean {
  return user?.role === "operator";
}

export function canWorkOverdues(user: User | null | undefined): boolean {
  const role = user?.role;
  return role === "owner" || role === "manager" || role === "head_manager" || role === "collector";
}

export function isCivilExecutor(user: User | null | undefined): boolean {
  return user?.role === "executor";
}

export function isBankruptcyExecutor(user: User | null | undefined): boolean {
  return user?.role === "bankruptcy_executor";
}

export function canViewBankruptcy(user: User | null | undefined): boolean {
  return isBankruptcyExecutor(user) || isCollectionStaff(user) || user?.role === "owner";
}

/** Удалённый менеджер: только свои лиды и кабинет с выплатами. */
export function isRemoteAgent(user: User | null | undefined): boolean {
  return user?.role === "agent";
}

export function isAgentPath(pathname: string): boolean {
  if (pathname === "/agent" || pathname.startsWith("/agent/")) return true;
  return pathname.startsWith("/questionnaires") && !pathname.startsWith("/questionnaires/stats");
}

/** Начальник отдела: все лиды + статистика, плюс сбор/договоры как у менеджера. */
export function isLeadSupervisor(user: User | null | undefined): boolean {
  return user?.role === "head_manager";
}

/** Руководитель, начальник отдела и менеджер: все трое заключают договоры. */
export function isContractStaffRole(role: string | null | undefined): boolean {
  return role === "owner" || role === "manager" || role === "head_manager";
}

export function canSuperviseLeads(user: User | null | undefined): boolean {
  return user?.role === "owner" || isLeadSupervisor(user);
}

/** Закрепление лида за менеджером: руководитель, начальник отдела и колл-центр. */
export function canAssignLeads(user: User | null | undefined): boolean {
  return canSuperviseLeads(user) || isCallOperator(user);
}

/** Руководитель, начальник отдела и кураторы видят всех удалённых менеджеров. */
export function seesAllAgents(user: User | null | undefined): boolean {
  return canSuperviseLeads(user) || Boolean(user?.is_agent_curator);
}

export const AGENT_CURATOR_ROLES: ReadonlyArray<string> = ["owner", "head_manager", "manager"];

/** Создание/редактирование клиентов, сбор → банкротство, графики (без орг.финансов владельца). */
export function canManageClients(user: User | null | undefined): boolean {
  const role = user?.role;
  return role === "owner" || role === "manager" || role === "head_manager";
}

export function canOpenClientCards(user: User | null | undefined): boolean {
  return !isCivilExecutor(user) && !isBankruptcyExecutor(user) && !isRemoteAgent(user) && !isCallOperator(user);
}

/** Внесение платежей по графику — только менеджеры офиса. */
export function canRecordPayments(user: User | null | undefined): boolean {
  return canManageClients(user);
}

/** Суммы/даты/месяцы графика: менеджеры и коллектор (правки пишутся в журнал). */
export function canEditPaymentSchedule(user: User | null | undefined): boolean {
  return canManageClients(user) || isCollector(user);
}

/** Сумма договора и автографик по тарифу — без коллектора. */
export function canEditInstallmentContract(user: User | null | undefined): boolean {
  return canManageClients(user);
}

export function canUseQuestionnaires(user: User | null | undefined): boolean {
  const role = user?.role?.toLowerCase();
  return (
    role === "owner" ||
    role === "manager" ||
    role === "head_manager" ||
    role === "call_center" ||
    role === "agent" ||
    role === "operator"
  );
}

export function canUseCivilCases(user: User | null | undefined): boolean {
  const role = user?.role?.toLowerCase();
  return role === "owner" || role === "manager" || role === "executor";
}

export function canCreateCivilCase(user: User | null | undefined): boolean {
  const role = user?.role?.toLowerCase();
  return role === "owner" || role === "manager";
}

export function canUploadCivilClientDocuments(user: User | null | undefined): boolean {
  return canCreateCivilCase(user);
}

export function canUploadCivilPreparedDocuments(
  user: User | null | undefined,
  assignedExecutorId?: string | null,
): boolean {
  if (isCivilExecutor(user)) return true;
  return Boolean(user?.id && assignedExecutorId === user.id);
}

export function civilExecutorGroups(items: CivilCaseExecutorOption[]) {
  return {
    dedicated: items.filter((item) => item.role === "executor"),
    self: items.filter((item) => item.role === "owner" || item.role === "manager"),
  };
}

export function legalHomePath(user: User | null | undefined): string {
  if (isBankruptcyExecutor(user)) return "/bankruptcy";
  if (isCivilExecutor(user)) return "/civil-cases";
  if (isRemoteAgent(user)) return "/agent";
  if (isCollector(user)) return "/";
  if (isCallOperator(user)) return "/questionnaires";
  if (isLeadSupervisor(user)) return "/questionnaires/stats";
  return isCollectionStaff(user) ? "/questionnaires" : "/";
}
