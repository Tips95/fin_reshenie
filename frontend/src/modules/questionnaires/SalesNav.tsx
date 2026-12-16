import Link from "next/link";

import { useAuth } from "@/modules/auth/AuthProvider";

const pages = [
  { id: "incoming", href: "/leads", label: "Входящие" },
  { id: "leads", href: "/questionnaires", label: "Лиды и анкеты" },
  { id: "desk", href: "/questionnaires?view=desk", label: "Колл-центр" },
] as const;

export function SalesNav({ active }: { active: (typeof pages)[number]["id"] }) {
  const { user } = useAuth();
  if (!user || !["owner", "head_manager", "manager"].includes(user.role)) return null;
  return (
    <nav aria-label="Продажи" className="flex flex-wrap gap-2">
      {pages.map(({ id, href, label }) => {
        if (id === "desk" && user.role !== "owner") return null;
        return (
          <Link key={id} href={href} aria-current={active === id ? "page" : undefined}
            className={`rounded-lg px-3 py-2 text-sm font-medium ${active === id
              ? "bg-brand-600 text-white" : "border border-border bg-surface hover:bg-surface-muted"}`}>
            {label}
          </Link>
        );
      })}
    </nav>
  );
}
