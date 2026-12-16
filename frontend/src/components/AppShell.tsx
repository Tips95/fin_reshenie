"use client";

import Link from "next/link";
import { usePathname } from "next/navigation";

import { MobileBottomNav } from "@/components/MobileBottomNav";
import { LogoMark } from "@/components/ui";
import { APP_CREATOR } from "@/lib/brand";
import { statusLabel } from "@/lib/format";
import { cn } from "@/lib/cn";
import {
  canUseCivilCases,
  canUseQuestionnaires,
  canWorkOverdues,
  getOrganizationFeatures,
  isAgentPath,
  isCallOperator,
  isCivilExecutor,
  isCollectionStaff,
  isCollector,
  isRemoteAgent,
} from "@/lib/organization-features";
import { AgentOnboarding, startAgentTour } from "@/modules/agents/AgentOnboarding";
import { NotificationBell } from "@/modules/notifications/NotificationBell";
import { GlobalSearch } from "@/modules/workspace/GlobalSearch";
import { LeadArrivalAlert } from "@/modules/questionnaires/LeadArrivalAlert";
import { LeadPushBanner } from "@/modules/questionnaires/LeadPushBanner";
import { useOpenTasksCount } from "@/modules/tasks/useOpenTasksCount";
import { useAuth } from "@/modules/auth/AuthProvider";

const navItems = [
  { href: "/agent", label: "Мой кабинет", icon: "◈", shortLabel: "Кабинет", roles: ["agent"], group: "work" },
  { href: "/", label: "Дашборд", icon: "◈", shortLabel: "Дашборд", hideFor: ["call_center", "agent"], group: "work" },
  {
    href: "/overdues",
    label: "Просрочки",
    icon: "⚠",
    shortLabel: "Просрочки",
    roles: ["owner", "manager", "head_manager", "collector"],
    group: "work",
  },
  {
    href: "/leads",
    label: "Входящие",
    icon: "▹",
    shortLabel: "Входящие",
    roles: ["owner", "manager", "head_manager"],
    group: "work",
  },
  {
    href: "/questionnaires",
    label: "Анкеты и визиты",
    icon: "▤",
    shortLabel: "Анкеты",
    hideFor: ["collector"],
    group: "work",
  },
  { href: "/agent/chat", label: "Чат с куратором", icon: "✉", shortLabel: "Чат", roles: ["agent"], group: "work" },
  { href: "/agent/rating", label: "Рейтинг", icon: "★", shortLabel: "Рейтинг", roles: ["agent"], group: "work" },
  { href: "/agent/price", label: "Прайс", icon: "₽", shortLabel: "Прайс", roles: ["agent"], group: "work" },
  { href: "/agent/guide", label: "Регламент", icon: "▧", shortLabel: "Регламент", roles: ["agent"], group: "work" },
  { href: "/agent/learn", label: "Обучение", icon: "✎", shortLabel: "Обучение", roles: ["agent"], group: "work" },
  {
    href: "/clients/contracts",
    label: "Договоры",
    icon: "◎",
    shortLabel: "Договоры",
    roles: ["owner", "manager", "head_manager", "call_center", "collector"],
    group: "work",
  },
  {
    href: "/tasks",
    label: "Задачи",
    icon: "◐",
    shortLabel: "Задачи",
    roles: ["owner", "manager", "head_manager"],
    feature: "tasks" as const,
    group: "work",
  },
  {
    href: "/clients/collection",
    label: "Сбор документов",
    icon: "◫",
    shortLabel: "Сбор",
    feature: "document_collection" as const,
    hideFor: ["collector"],
    group: "work",
  },
  {
    href: "/civil-cases",
    label: "Гражданские дела",
    icon: "⚖",
    shortLabel: "Гражд.",
    roles: ["owner", "manager", "executor"],
    group: "work",
  },
  {
    href: "/questionnaires/stats",
    label: "Статистика лидов",
    icon: "◍",
    shortLabel: "Статист.",
    roles: ["owner", "manager", "head_manager"],
    group: "books",
  },
  {
    href: "/agents",
    label: "Удалённые менеджеры",
    icon: "◬",
    shortLabel: "Удалённые",
    roles: ["owner", "manager", "head_manager"],
    group: "books",
  },
  {
    href: "/analytics",
    label: "Аналитика",
    icon: "◉",
    ownerOnly: true,
    feature: "analytics" as const,
    group: "books",
  },
  {
    href: "/expenses",
    label: "Расходы",
    icon: "◇",
    ownerOnly: true,
    feature: "expenses" as const,
    group: "books",
  },
  { href: "/audit", label: "Журнал", icon: "▣", ownerOnly: true, group: "books" },
  { href: "/users", label: "Команда", icon: "◌", ownerOnly: true, group: "books" },
  {
    href: "/pricing",
    label: "Тарифы",
    icon: "◆",
    ownerOnly: true,
    feature: "pricing" as const,
    group: "books",
  },
  {
    href: "/settings",
    label: "Настройки",
    icon: "⚙",
    shortLabel: "Настр.",
    roles: ["owner", "collector"],
    group: "books",
  },
] as Array<{
  href: string;
  label: string;
  icon: string;
  shortLabel?: string;
  ownerOnly?: boolean;
  roles?: string[];
  hideFor?: string[];
  group?: "work" | "books";
  feature?: keyof ReturnType<typeof getOrganizationFeatures>;
}>;

function pageTitle(pathname: string): string {
  if (pathname === "/") return "Дашборд";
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
  if (pathname.startsWith("/clients/collection")) return "Сбор документов";
  if (pathname.startsWith("/clients/contracts")) return "Договоры";
  if (pathname.startsWith("/clients/")) return "Карточка клиента";
  if (pathname.startsWith("/leads")) return "Входящие";
  if (pathname.startsWith("/clients")) return "Клиенты";
  if (pathname.startsWith("/analytics")) return "Аналитика";
  if (pathname.startsWith("/tasks")) return "Задачи";
  if (pathname.startsWith("/expenses")) return "Расходы";
  if (pathname.startsWith("/audit")) return "Журнал";
  if (pathname.startsWith("/users")) return "Команда";
  if (pathname.startsWith("/pricing")) return "Тарифы";
  if (pathname.startsWith("/settings")) return "Настройки";
  return "Панель управления";
}

function isNavActive(pathname: string, href: string): boolean {
  if (href === "/") return pathname === "/";
  if (href === "/agent") return pathname === "/agent";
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

  const visibleNav = navItems
    .filter((item) => {
      if (isCivilExecutor(user)) return item.href === "/civil-cases";
      if (isCallOperator(user)) return item.href === "/questionnaires";
      if (isRemoteAgent(user)) return isAgentPath(item.href);
      if (item.hideFor?.includes(user?.role ?? "")) return false;
      if (item.href === "/questionnaires") return canUseQuestionnaires(user);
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
        return { ...item, label: "Дожим", shortLabel: "Дожим" };
      }
      return item;
    });

  const mobilePrimary = (
    isCivilExecutor(user)
      ? ["/civil-cases"]
      : isRemoteAgent(user)
        ? ["/agent", "/questionnaires", "/agent/chat", "/agent/price"]
        : isCallOperator(user)
        ? ["/questionnaires"]
        : isCollector(user)
          ? ["/", "/overdues", "/clients/contracts"]
          : isCollectionStaff(user)
            ? ["/questionnaires", "/clients/collection", "/clients/contracts"]
            : canWorkOverdues(user)
              ? ["/", "/leads", "/overdues", "/clients/contracts"]
              : ["/", "/questionnaires", "/questionnaires/stats", "/clients/contracts"]
  ).filter((href) => visibleNav.some((item) => item.href === href));

  return (
    <div className="min-h-screen mesh-bg">
      <div className="mx-auto flex min-h-screen w-full max-w-[1440px]">
        <aside className="app-sidebar sticky top-0 hidden h-screen w-56 shrink-0 flex-col px-2.5 py-3 shadow-card lg:flex">
          <div className="flex items-center gap-2.5 border-b border-chrome-border px-1 pb-3">
            <LogoMark />
            <div className="min-w-0">
              <p className="truncate text-sm font-semibold leading-tight tracking-tight">{companyName}</p>
              <p className="mt-0.5 text-[11px] leading-tight text-chrome-muted">Компания</p>
            </div>
          </div>

          <nav className="mt-3 min-h-0 flex-1 space-y-1 overflow-y-auto pr-0.5">
            {visibleNav.some((item) => item.group === "books") ? (
              <p className="px-2.5 pb-1 text-[10px] font-semibold uppercase tracking-[0.08em] text-chrome-muted">
                Работа
              </p>
            ) : null}
            {visibleNav
              .filter((item) => item.group !== "books")
              .map((item) => {
                const active = isNavActive(pathname, item.href);
                const badge = item.href === "/tasks" ? openTasksCount : 0;
                return (
                  <Link
                    key={item.href}
                    href={item.href}
                    data-tour={`nav-${item.href}`}
                    className={cn(active ? "nav-item-active" : "nav-item-inactive", "relative")}
                  >
                    <span className="w-4 text-center text-[11px] opacity-70">{item.icon}</span>
                    <span className="min-w-0 truncate">{item.label}</span>
                    {badge > 0 ? (
                      <span className="ml-auto flex h-5 min-w-5 items-center justify-center rounded-full bg-status-danger-solid px-1 text-[10px] font-bold text-white">
                        {badge > 99 ? "99+" : badge}
                      </span>
                    ) : null}
                  </Link>
                );
              })}
            {visibleNav.some((item) => item.group === "books") ? (
              <p className="px-2.5 pb-1 pt-3 text-[10px] font-semibold uppercase tracking-[0.08em] text-chrome-muted">
                Учёт
              </p>
            ) : null}
            {visibleNav
              .filter((item) => item.group === "books")
              .map((item) => {
                const active = isNavActive(pathname, item.href);
                return (
                  <Link
                    key={item.href}
                    href={item.href}
                    data-tour={`nav-${item.href}`}
                    className={cn(active ? "nav-item-active" : "nav-item-inactive", "relative")}
                  >
                    <span className="w-4 text-center text-[11px] opacity-70">{item.icon}</span>
                    <span className="min-w-0 truncate">{item.label}</span>
                  </Link>
                );
              })}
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
          <header className="app-header sticky top-0 z-20 px-page-x py-2.5 shadow-soft lg:px-4">
            <div className="flex items-center justify-between gap-3">
              <div className="flex min-w-0 items-center gap-2.5">
                <LogoMark className="lg:hidden" />
                <div className="min-w-0">
                  <p className="truncate text-sm font-semibold tracking-tight text-chrome-text lg:text-[13px] lg:font-medium lg:text-chrome-muted">
                    {pageTitle(pathname)}
                  </p>
                  <p className="truncate text-[11px] text-chrome-muted lg:hidden">{companyName}</p>
                </div>
              </div>
              {user && (
                <div className="flex shrink-0 items-center gap-2">
                  {!isRemoteAgent(user) && <GlobalSearch />}
                  <NotificationBell />
                  <div className="text-right">
                    <p className="max-w-[92px] truncate text-xs font-semibold tracking-tight text-chrome-text sm:max-w-[200px]">
                      {user.full_name}
                    </p>
                    <button
                      onClick={logout}
                      className="interactive text-[11px] font-medium text-chrome-muted hover:text-chrome-text lg:hidden"
                    >
                      Выйти
                    </button>
                  </div>
                </div>
              )}
            </div>
          </header>

          <main className="mobile-shell-main min-w-0 flex-1 px-page-x pt-page-y lg:px-4 lg:py-3">
            {user && (user.role === "manager" || user.role === "head_manager" || user.role === "owner") ? (
              <LeadPushBanner />
            ) : null}
            {children}
          </main>

          <MobileBottomNav
            items={visibleNav}
            primaryHrefs={mobilePrimary}
            pathname={pathname}
            badges={{ "/tasks": openTasksCount }}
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
    </div>
  );
}
