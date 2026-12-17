"use client";

import { useEffect, useState } from "react";
import { addDaysIsoDate, todayIsoDate } from "./format";

export function useMoscowToday() {
  const [today, setToday] = useState(todayIsoDate);

  useEffect(() => {
    let timer: number;
    function refresh() {
      window.clearTimeout(timer);
      const day = todayIsoDate();
      setToday(day);
      const midnight = Date.parse(addDaysIsoDate(1, day) + "T00:00:00+03:00");
      timer = window.setTimeout(refresh, Math.max(100, midnight - Date.now() + 100));
    }
    refresh();
    document.addEventListener("visibilitychange", refresh);
    window.addEventListener("pageshow", refresh);
    return () => {
      window.clearTimeout(timer);
      document.removeEventListener("visibilitychange", refresh);
      window.removeEventListener("pageshow", refresh);
    };
  }, []);

  return today;
}
