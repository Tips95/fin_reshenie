const paths = {
  home: "M3 10 12 3l9 7v10a1 1 0 0 1-1 1h-5v-8H9v8H4a1 1 0 0 1-1-1Z",
  chart: "M3 3v18h18M8 16v-5m5 5V6m5 10V9",
  pie: "M10 3a9 9 0 1 0 11 11H10V3ZM14 2v8h8a9 9 0 0 0-8-8Z",
  users: "M15 21v-2a5 5 0 0 0-5-5H7a5 5 0 0 0-5 5v2M12.5 7a4 4 0 1 1-8 0 4 4 0 1 1 8 0ZM16 4a4 4 0 0 1 0 7m1 4a5 5 0 0 1 5 5v1",
  file: "M5 3h9l5 5v13H5ZM14 3v6h5M9 13h6m-6 4h5",
  folder: "M2 6a2 2 0 0 1 2-2h5l2 3h9a2 2 0 0 1 2 2v9a2 2 0 0 1-2 2H4a2 2 0 0 1-2-2Z",
  check: "M20 12v7a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2V6a2 2 0 0 1 2-2h10M8 11l4 4L22 4",
  wallet: "M20 8V5a2 2 0 0 0-2-2L5 6a2 2 0 0 0 0 4h16v11H5a2 2 0 0 1-2-2V8m18 6h-5v3h5",
  alert: "M22 12a10 10 0 1 1-20 0 10 10 0 1 1 20 0ZM12 7v6m0 4v-.5",
  calendar: "M5 5h14a2 2 0 0 1 2 2v12a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2V7a2 2 0 0 1 2-2ZM3 10h18M8 3v4m8-4v4",
  settings: "M3 6h4m4 0h10M3 12h10m4 0h4M3 18h4m4 0h10M11 6a2 2 0 1 1-4 0 2 2 0 1 1 4 0Zm6 6a2 2 0 1 1-4 0 2 2 0 1 1 4 0Zm-6 6a2 2 0 1 1-4 0 2 2 0 1 1 4 0Z",
  inbox: "M2 12 6 4h12l4 8v8H2ZM2 12h6l2 3h4l2-3h6",
  message: "M3 4h18v14H9l-6 4ZM7 9h10M7 13h6",
  trend: "M3 18l7-7 4 4 7-9M14 6h7v7",
  menu: "M3 6h18M3 12h18M3 18h18",
  arrow: "m9 6 6 6-6 6",
  scale: "M12 3v18M6 21h12M3 6h18M6 6l-4 9h8L6 6Zm12 0-4 9h8l-4-9Z",
};

export type IconName = keyof typeof paths;

export function LineIcon({ name, className = "h-5 w-5" }: { name: IconName; className?: string }) {
  return (
    <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.7" strokeLinecap="round"
      strokeLinejoin="round" className={`shrink-0 ${className}`} aria-hidden="true">
      <path d={paths[name]} />
    </svg>
  );
}
