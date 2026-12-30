"use client";

import Link from "next/link";
import { usePathname } from "next/navigation";

import { MobileBottomNav } from "@/components/MobileBottomNav";
import { LineIcon, type IconName } from "@/components/LineIcon";
import { LogoMark } from "@/components/ui";
import { APP_CREATOR } from "@/lib/brand";
import { statusLabel } from "@/lib/format";
import { cn } from "@/lib/cn";
import {
  canViewBankruptcy,
  canUseCivilCases,
  canUseQuestionnaires,
  canWorkOverdues,
  getOrganizationFeatures,
  isAgentPath,
  isBankruptcyExecutor,
  isCallOperator,
  isCivilExecutor,
  isCollectionStaff,
  isContractStaffRole,
  isCollector,
  isRemoteAgent,
} from "@/lib/organization-features";
import { AgentOnboarding, startAgentTour } from "@/modules/agents/AgentOnboarding";
import { NotificationBell } from "@/modules/notifications/NotificationBell";
import { DocumentRequestAlert } from "@/modules/bankruptcy/DocumentRequestAlert";
import { ClientContactAlert } from "@/modules/bankruptcy/ClientContactAlert";
import { GlobalSearch } from "@/modules/workspace/GlobalSearch";
import { LeadArrivalAlert } from "@/modules/questionnaires/LeadArrivalAlert";
import { LeadPushBanner } from "@/modules/questionnaires/LeadPushBanner";
import { useLeadPool } from "@/modules/questionnaires/useLeadPool";
import { useOpenTasksCount } from "@/modules/tasks/useOpenTasksCount";
import { useAuth } from "@/modules/auth/AuthProvider";

const navItems = [
  { href: "/agent", label: "Мой кабинет", icon: "home", shortLabel: "Кабинет", roles: ["agent"] },
  { href: "/", label: "Главная", icon: "home", shortLabel: "Главная", hideFor: ["call_center", "agent"] },
  {
    href: "/overdues",
    label: "Просрочки",
    icon: "alert",
    shortLabel: "Просрочки",
    roles: ["owner", "manager", "head_manager", "collector"],
  },
  {
    href: "/leads",
    label: "Заявки",
    icon: "inbox",
    shortLabel: "Заявки",
    roles: ["owner", "manager", "head_manager"],
  },
  {
    href: "/questionnaires",
    label: "Анкеты и визиты",
    icon: "file",
    shortLabel: "Анкеты",
    hideFor: ["collector"],
  },
  { href: "/agent/chat", label: "Чат с куратором", icon: "message", shortLabel: "Чат", roles: ["agent"] },
  { href: "/agent/rating", label: "Рейтинг", icon: "chart", shortLabel: "Рейтинг", roles: ["agent"] },
  { href: "/agent/price", label: "Прайс", icon: "wallet", shortLabel: "Прайс", roles: ["agent"] },
  { href: "/agent/guide", label: "Регламент", icon: "file", shortLabel: "Регламент", roles: ["agent"] },
  { href: "/agent/learn", label: "Обучение", icon: "folder", shortLabel: "Обучение", roles: ["agent"] },
  {
    href: "/clients/contracts",
    label: "Договоры",
    icon: "file",
    shortLabel: "Договоры",
    roles: ["owner", "manager", "head_manager", "call_center", "collector"],
  },
  {
    href: "/tasks",
    label: "Задачи",
    icon: "check",
    shortLabel: "Задачи",
    roles: ["owner", "manager", "head_manager"],
    feature: "tasks" as const,
  },
  {
    href: "/clients/collection",
    label: "Сбор документов",
    icon: "folder",
    shortLabel: "Сбор",
    feature: "document_collection" as const,
    hideFor: ["collector"],
  },
  {
    href: "/bankruptcy",
    label: "Банкротство",
    icon: "folder",
    shortLabel: "Дела",
  },
  {
    href: "/civil-cases",
    label: "Гражданские дела",
    icon: "scale",
    shortLabel: "Гражд.",
    roles: ["owner", "manager", "executor"],
  },
  {
    href: "/questionnaires/stats",
    label: "Статистика лидов",
    icon: "chart",
    shortLabel: "Статист.",
    roles: ["owner", "manager", "head_manager"],
  },
  {
    href: "/agents",
    label: "Удалённые менеджеры",
    icon: "users",
    shortLabel: "Удалённые",
    roles: ["owner", "manager", "head_manager"],
  },
  {
    href: "/analytics",
    label: "Аналитика",
    icon: "pie",
    ownerOnly: true,
    feature: "analytics" as const,
  },
  {
    href: "/expenses",
    label: "Расходы и выплаты",
    icon: "wallet",
    ownerOnly: true,
    feature: "expenses" as const,
  },
  { href: "/audit", label: "Журнал", icon: "file", ownerOnly: true },
  { href: "/users", label: "Команда", icon: "users", ownerOnly: true },
  {
    href: "/pricing",
    label: "Тарифы",
    icon: "wallet",
    ownerOnly: true,
    feature: "pricing" as const,
  },
  {
    href: "/settings",
    label: "Настройки",
    icon: "settings",
    shortLabel: "Настр.",
    roles: ["owner", "collector"],
  },
] as Array<{
  href: string;
  label: string;
  icon: IconName;
  shortLabel?: string;
  ownerOnly?: boolean;
  roles?: string[];
  hideFor?: string[];
  feature?: keyof ReturnType<typeof getOrganizationFeatures>;
}>;

const navGroups: { label: string; icon: IconName; links: string[] }[] = [
  { label: "Продажи", icon: "chart", links: ["/leads", "/questionnaires", "/agents"] },
  { label: "Клиенты и дела", icon: "users", links: ["/clients/contracts", "/clients/collection", "/bankruptcy", "/civil-cases"] },
  { label: "Финансы", icon: "wallet", links: ["/overdues", "/expenses"] },
  { label: "Аналитика", icon: "pie", links: ["/analytics", "/questionnaires/stats"] },
  { label: "Управление", icon: "settings", links: ["/users", "/pricing", "/audit", "/settings"] },
];

function pageTitle(pathname: string): string {
  if (pathname === "/") return "Главная";
  if (pathname.startsWith("/overdues")) return "Просрочки";
  if (pathname.startsWith("/agents/chat")) return "Чат с удалёнными менеджерами";
  if (pathname.startsWith("/agents")) return "Удалённые менеджеры";
  if (pathname.startsWith("/agent/chat")) return "Чат с куратором";
  if (pathname.startsWith("/agent/price")) return "Прайс";
  if (pathname.startsWith("/agent/rating")) return "Рейтинг";
  if (pathname.startsWith("/agent/guide")) return "Регламент";
  if (pathname.startsWith("/agent/learn")) return "Обучение";
  if (pathname.startsWith("/agent")) return "Мой кабинет";
  if (pathname.startsWith("/questionnaires/stats")) return "Статистика лидов";
  if (pathname.startsWith("/questionnaires")) return "Анкеты и визиты";
  if (pathname.startsWith("/civil-cases")) return "Гражданские дела";
  if (pathname === "/bankruptcy") return "Банкротство";
  if (pathname.startsWith("/clients/collection")) return "Сбор документов";
  if (pathname.startsWith("/clients/contracts")) return "Договоры";
  if (pathname.startsWith("/clients/")) return "Карточка клиента";
  if (pathname.startsWith("/leads")) return "Входящие";
  if (pathname.startsWith("/clients")) return "Клиенты";
  if (pathname.startsWith("/analytics")) return "Аналитика";
  if (pathname.startsWith("/tasks")) return "Задачи";
  if (pathname.startsWith("/expenses")) return "Финансы";
  if (pathname.startsWith("/audit")) return "Журнал";
  if (pathname.startsWith("/users")) return "Команда";
  if (pathname.startsWith("/pricing")) return "Тарифы";
  if (pathname.startsWith("/settings")) return "Настройки";
  return "Панель управления";
}

function isNavActive(pathname: string, href: string): boolean {
  if (href === "/") return pathname === "/";
  if (href === "/agent") return pathname === "/agent";
  if (href === "/leads" && pathname.startsWith("/questionnaires") && !pathname.startsWith("/questionnaires/stats")) return true;
  if (href === "/questionnaires") {
    return pathname.startsWith("/questionnaires") && !pathname.startsWith("/questionnaires/stats");
  }
  if (href === "/clients/collection") return pathname.startsWith("/clients/collection");
  if (href === "/clients/contracts") {
    return (
      pathname.startsWith("/clients/contracts") ||
      (pathname.startsWith("/clients/") && !pathname.startsWith("/clients/collection"))
    );
  }
  return pathname.startsWith(href);
}

export function AppShell({ children }: { children: React.ReactNode }) {
  const pathname = usePathname();
  const { user, logout } = useAuth();
  const openTasksCount = useOpenTasksCount();
  const features = getOrganizationFeatures(user);
  const companyName = user?.organization_name || "Компания";

  const salesDesk = ["owner", "manager", "head_manager"].includes(user?.role ?? "");
  const pool = useLeadPool(salesDesk);
  const waiting = pool.data?.filter(item => !item.pool_accepted_at && !item.showed_at &&
    !["unqualified", "converted"].includes(item.lead_status)).length ?? 0;
  const visibleNav = navItems
    .filter((item) => {
      if (item.href === "/bankruptcy") return canViewBankruptcy(user);
      if (isBankruptcyExecutor(user)) return false;
      if (isCivilExecutor(user)) return item.href === "/civil-cases";
      if (isCallOperator(user)) return item.href === "/questionnaires";
      if (isRemoteAgent(user)) return isAgentPath(item.href);
      if (item.hideFor?.includes(user?.role ?? "")) return false;
      if (item.href === "/questionnaires") return !salesDesk && canUseQuestionnaires(user);
      if (item.href === "/civil-cases") return canUseCivilCases(user);
      if (item.ownerOnly && user?.role !== "owner") return false;
      if (item.roles && !item.roles.includes(user?.role ?? "")) return false;
      if (item.feature && !features[item.feature]) return false;
      return true;
    })
    .map((item) => {
      if (isRemoteAgent(user) && item.href === "/questionnaires") {
        return { ...item, label: "Мои клиенты", shortLabel: "Клиенты" };
      }
      if (isCallOperator(user) && item.href === "/questionnaires") {
        return { ...item, label: "Мой день", shortLabel: "Мой день" };
      }
      if (item.href === "/" && ["manager", "head_manager"].includes(user?.role ?? "")) {
        return { ...item, label: "Мой день", shortLabel: "Мой день" };
      }
      return item;
    });

  function navLink(item: (typeof navItems)[number]) {
    const badge = item.href === "/tasks" ? openTasksCount : item.href === "/leads" ? waiting : 0;
    const active = isNavActive(pathname, item.href);
    return (
      <Link key={item.href} href={item.href} data-tour={`nav-${item.href}`}
        aria-current={active ? "page" : undefined}
        className={cn(active ? "nav-item-active" : "nav-item-inactive", "relative")}>
        <LineIcon name={item.icon} />
        <span className="min-w-0 truncate">{item.label}</span>
        {badge > 0 && (
          <span className="ml-auto flex h-5 min-w-5 items-center justify-center rounded-full bg-status-danger-solid px-1 text-[10px] font-bold text-white">
            {badge > 99 ? "99+" : badge}
          </span>
        )}
      </Link>
    );
  }

  const mobilePrimary = (
    isBankruptcyExecutor(user)
      ? ["/bankruptcy"]
      : isCivilExecutor(user)
      ? ["/civil-cases"]
      : isRemoteAgent(user)
        ? ["/agent", "/questionnaires", "/agent/chat", "/agent/price"]
        : isCallOperator(user)
        ? ["/questionnaires"]
        : isCollector(user)
          ? ["/", "/overdues", "/clients/contracts"]
          : isCollectionStaff(user)
            ? ["/questionnaires", "/clients/collection", "/clients/contracts", "/bankruptcy"]
            : canWorkOverdues(user)
              ? ["/", "/leads", "/overdues", "/clients/contracts"]
              : ["/", "/questionnaires", "/questionnaires/stats", "/clients/contracts"]
  ).filter((href) => visibleNav.some((item) => item.href === href));

  return (
    <div className="min-h-screen mesh-bg">
      <div className="mx-auto flex min-h-screen w-full max-w-[1680px]">
        <aside className="app-sidebar sticky top-0 hidden h-screen w-56 shrink-0 flex-col px-3 py-4 lg:flex xl:w-60">
          <div className="flex items-center gap-3 border-b border-chrome-border px-1 pb-4">
            <LogoMark className="!h-10 !w-10" />
            <div className="min-w-0" title={companyName}>
              <p className="truncate text-lg font-extrabold uppercase leading-tight tracking-tight">
                {/решение/i.test(companyName) ? "Решение" : companyName}
              </p>
              <p className="mt-0.5 truncate text-xs text-chrome-muted">
                {/решение/i.test(companyName) ? "Правовой центр" : "Рабочее пространство"}
              </p>
            </div>
          </div>

          <nav className="mt-3 min-h-0 flex-1 space-y-1 overflow-y-auto pr-0.5">
            {visibleNav.length <= 6 || isRemoteAgent(user) ? visibleNav.map(navLink) : (
              <>
                {visibleNav.filter(item => !navGroups.some(group => group.links.includes(item.href))).map(navLink)}
                {navGroups.map(({ label, links, icon }) => {
                  const rows = visibleNav.filter(item => links.includes(item.href));
                  if (rows.length <= 1) return rows.map(navLink);
                  const active = rows.some(item => isNavActive(pathname, item.href));
                  return (
                    <details key={label} open={active} className="group">
                      <summary className="nav-item-inactive cursor-pointer list-none [&::-webkit-details-marker]:hidden">
                        <LineIcon name={icon} />
                        {label}
                        <LineIcon name="arrow" className="ml-auto h-4 w-4 transition-transform group-open:rotate-90" />
                      </summary>
                      <div className="ml-3 mt-1 space-y-1 border-l border-chrome-border pl-1">{rows.map(navLink)}</div>
                    </details>
                  );
                })}
              </>
            )}
          </nav>

          <div className="mt-auto space-y-2 border-t border-chrome-border pt-3">
            {user && (
              <div className="rounded-lg border border-chrome-border bg-chrome-elevated px-2.5 py-2.5">
                <p className="text-xs font-semibold tracking-tight">{user.full_name}</p>
                <p className="mt-0.5 text-[11px] text-chrome-muted">{statusLabel(user.role)}</p>
                <button
                  onClick={logout}
                  className="interactive mt-2 text-[11px] font-medium text-chrome-muted hover:text-chrome-text"
                >
                  Выйти
                </button>
              </div>
            )}
            <div className="px-0.5 text-[11px] leading-relaxed text-chrome-muted opacity-70">
              <p>{APP_CREATOR.role}</p>
              <p>{APP_CREATOR.name}</p>
            </div>
          </div>
        </aside>

        <div className="flex min-w-0 flex-1 flex-col">
          <header className="app-header sticky top-0 z-20 px-page-x py-3 lg:px-6">
            <div className="flex items-center justify-between gap-3">
              <div className={cn("flex min-w-0 items-center gap-2.5", !isRemoteAgent(user) && "lg:hidden")}>
                <LogoMark className="lg:hidden" />
                <p className="truncate text-sm font-semibold tracking-tight">
                  {visibleNav.find(item => item.href === pathname)?.label ?? pageTitle(pathname)}
                </p>
              </div>
              {user && (
                <div className="flex shrink-0 items-center gap-2 lg:flex-1 lg:gap-4">
                  {!isRemoteAgent(user) && !isBankruptcyExecutor(user) && <GlobalSearch />}
                  <div className="lg:ml-auto">{!isBankruptcyExecutor(user) && <NotificationBell />}</div>
                  <span className="hidden h-9 w-9 items-center justify-center rounded-full bg-brand-100 text-xs font-bold text-brand-800 lg:flex">
                    {user.full_name.trim().split(/\s+/).slice(0, 2).map(part => part[0]).join("").toUpperCase()}
                  </span>
                  <div className="text-right lg:text-left">
                    <p className="max-w-[90px] truncate text-xs font-semibold sm:max-w-[190px] lg:text-sm">
                      {user.full_name}
                    </p>
                    <p className="hidden text-xs text-muted lg:block">{statusLabel(user.role)}</p>
                    <button
                      onClick={logout}
                      className="interactive text-[11px] font-medium text-muted hover:text-foreground lg:hidden"
                    >
                      Выйти
                    </button>
                  </div>
                </div>
              )}
            </div>
          </header>

          <main className="mobile-shell-main min-w-0 flex-1 px-page-x pt-page-y lg:px-6 lg:py-5">
            {user && (user.role === "manager" || user.role === "head_manager" || user.role === "owner") ? (
              <LeadPushBanner />
            ) : null}
            {children}
          </main>

          <MobileBottomNav
            items={visibleNav}
            primaryHrefs={mobilePrimary}
            pathname={pathname}
            badges={{ "/tasks": openTasksCount, "/leads": waiting }}
            extraLinks={
              isRemoteAgent(user)
                ? [{ href: "#", label: "Показать подсказки", action: "tour" }]
                : undefined
            }
            onExtraAction={(id) => {
              if (id === "tour") startAgentTour();
            }}
          />
          {isRemoteAgent(user) ? <AgentOnboarding /> : null}
        </div>
      </div>
      <LeadArrivalAlert />
      {user && isCollectionStaff(user) && <DocumentRequestAlert key={user.id} />}
      {user && isContractStaffRole(user.role) && <ClientContactAlert key={user.id} />}
    </div>
  );
}
