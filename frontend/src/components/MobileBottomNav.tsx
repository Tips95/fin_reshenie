"use client";

import Link from "next/link";
import { useState } from "react";

import { cn } from "@/lib/cn";
import { LineIcon, type IconName } from "./LineIcon";

export type MobileNavItem = {
  href: string;
  label: string;
  icon: IconName;
  shortLabel?: string;
};

function isActive(pathname: string, href: string): boolean {
  if (href === "/") return pathname === "/";
  if (href === "/leads" && pathname.startsWith("/questionnaires") && !pathname.startsWith("/questionnaires/stats")) return true;
  if (href === "/clients/collection") return pathname.startsWith("/clients/collection");
  if (href === "/clients/contracts") {
    return (
      pathname.startsWith("/clients/contracts") ||
      (pathname.startsWith("/clients/") && !pathname.startsWith("/clients/collection"))
    );
  }
  return pathname.startsWith(href);
}

export function MobileBottomNav({
  items,
  primaryHrefs,
  pathname,
  badges,
  extraLinks,
  onExtraAction,
}: {
  items: MobileNavItem[];
  primaryHrefs: string[];
  pathname: string;
  badges?: Record<string, number>;
  extraLinks?: Array<{ href: string; label: string; action?: string }>;
  onExtraAction?: (id: string) => void;
}) {
  const [menuOpen, setMenuOpen] = useState(false);
  const primaryItems = primaryHrefs
    .map((href) => items.find((item) => item.href === href))
    .filter((item): item is MobileNavItem => item !== undefined);
  const secondaryItems = items.filter((item) => !primaryHrefs.includes(item.href));
  const showMore = secondaryItems.length > 0 || (extraLinks?.length ?? 0) > 0;

  function renderBadge(href: string) {
    const count = badges?.[href] ?? 0;
    if (count <= 0) return null;
    return (
      <span className="absolute -right-1 -top-1 flex h-4 min-w-4 items-center justify-center rounded-full bg-status-danger-solid px-1 text-[11px] font-semibold text-white">
        {count > 99 ? "99+" : count}
      </span>
    );
  }

  return (
    <>
      {menuOpen && (
        <button
          type="button"
          className="fixed inset-0 z-40 bg-black/30 lg:hidden"
          aria-label="Закрыть меню"
          onClick={() => setMenuOpen(false)}
        />
      )}

      {menuOpen && (
        <div className="mobile-menu-sheet lg:hidden">
          <p className="mb-2 text-[11px] font-semibold uppercase tracking-wide text-chrome-muted">
            Разделы
          </p>
          <div className="space-y-1">
            {secondaryItems.map((item) => {
              const count = badges?.[item.href] ?? 0;
              return (
                <Link
                  key={item.href}
                  href={item.href}
                  className={cn(
                    "interactive flex items-center justify-between rounded-md px-3 py-2 text-sm font-medium",
                    isActive(pathname, item.href)
                      ? "bg-white/10 text-chrome-text shadow-[inset_2px_0_0_rgb(255_255_255/0.9)]"
                      : "text-chrome-text hover:bg-chrome-hover",
                  )}
                  onClick={() => setMenuOpen(false)}
                >
                  <span className="flex items-center gap-2">
                    <LineIcon name={item.icon} />
                    {item.label}
                  </span>
                  {count > 0 ? (
                    <span className="rounded-full bg-status-danger-solid px-1.5 py-0.5 text-[11px] font-semibold text-white">
                      {count > 99 ? "99+" : count}
                    </span>
                  ) : null}
                </Link>
              );
            })}
            {extraLinks?.map((link) =>
              link.action ? (
                <button
                  key={link.action}
                  type="button"
                  className="interactive block w-full rounded-md px-3 py-2 text-left text-sm font-medium text-foreground hover:bg-surface-muted"
                  onClick={() => {
                    setMenuOpen(false);
                    onExtraAction?.(link.action!);
                  }}
                >
                  {link.label}
                </button>
              ) : (
                <Link
                  key={link.href}
                  href={link.href}
                  className="interactive block rounded-md px-3 py-2 text-sm font-medium text-foreground hover:bg-surface-muted"
                  onClick={() => setMenuOpen(false)}
                >
                  {link.label}
                </Link>
              ),
            )}
          </div>
        </div>
      )}

      <nav className="mobile-bottom-nav lg:hidden" aria-label="Основная навигация">
        {primaryItems.map((item) => {
          const active = isActive(pathname, item.href);
          return (
            <Link
              key={item.href}
              href={item.href}
              data-tour={`nav-${item.href}`}
              className={cn(
                "mobile-bottom-nav-item relative",
                active && "mobile-bottom-nav-item-active",
              )}
            >
              <LineIcon name={item.icon} />
              <span>{item.shortLabel ?? item.label}</span>
              {renderBadge(item.href)}
            </Link>
          );
        })}
        {showMore && (
          <button
            type="button"
            data-tour="nav-more"
            className={cn("mobile-bottom-nav-item", menuOpen && "mobile-bottom-nav-item-active")}
            onClick={() => setMenuOpen((open) => !open)}
          >
            <LineIcon name="menu" />
            <span>Ещё</span>
          </button>
        )}
      </nav>
    </>
  );
}
