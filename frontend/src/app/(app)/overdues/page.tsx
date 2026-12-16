"use client";

import { Suspense, useEffect } from "react";
import { useRouter } from "next/navigation";

import { LoadingState } from "@/components/ui";
import { canWorkOverdues, getOrganizationFeatures, legalHomePath } from "@/lib/organization-features";
import { FinanceNav } from "@/modules/expenses/FinanceNav";
import { useAuth } from "@/modules/auth/AuthProvider";
import { OverduesQueue } from "@/modules/overdues/OverduesQueue";

export default function OverduesPage() {
  const { user } = useAuth();
  const router = useRouter();
  const allowed = canWorkOverdues(user);

  useEffect(() => {
    if (!allowed) router.replace(legalHomePath(user));
  }, [allowed, router, user]);

  if (!allowed) return <LoadingState text="Перенаправление..." />;
  return (
    <Suspense fallback={<LoadingState text="Загрузка просрочек..." />}>
      <div className="page-stack">
        {user?.role === "owner" && getOrganizationFeatures(user).expenses && <FinanceNav section="overdues" />}
        <OverduesQueue />
      </div>
    </Suspense>
  );
}
