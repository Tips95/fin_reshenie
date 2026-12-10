import Image from "next/image";
import Link from "next/link";
import { useEffect, useLayoutEffect, useRef, useState, type ReactNode } from "react";

import { cn } from "@/lib/cn";
import { digitsOnly, groupAmountDigits } from "@/lib/format";
import { APP_LOGO_FULL, APP_LOGO_MARK, APP_NAME } from "@/lib/brand";
import { PHONE_PREFIX, applyPhoneInput } from "@/lib/phone";
import { applyPassportInput, PASSPORT_PLACEHOLDER } from "@/lib/passport";
import { DatePicker, MonthPicker } from "@/components/date-picker";

export function LogoMark({ className }: { className?: string }) {
  return (
    <span
      className={cn(
        "relative block h-7 w-7 shrink-0 overflow-hidden rounded-md border border-chrome-border bg-chrome shadow-soft",
        className,
      )}
    >
      <Image
        src={APP_LOGO_MARK}
        alt={APP_NAME}
        fill
        sizes="32px"
        unoptimized
        priority
        className="object-cover"
      />
    </span>
  );
}

/** Полный логотип с названием: подходит там, где есть горизонтальное место. */
export function LogoLockup({ className }: { className?: string }) {
  return (
    <span
      className={cn(
        "relative block aspect-[1024/420] w-full overflow-hidden rounded-lg border border-chrome-border bg-chrome shadow-card",
        className,
      )}
    >
      <Image
        src={APP_LOGO_FULL}
        alt={APP_NAME}
        fill
        sizes="(max-width: 640px) 90vw, 384px"
        unoptimized
        priority
        className="object-contain"
      />
    </span>
  );
}

export function Button({
  className,
  variant = "primary",
  size = "md",
  ...props
}: React.ButtonHTMLAttributes<HTMLButtonElement> & {
  variant?: "primary" | "secondary" | "danger" | "ghost";
  size?: "sm" | "md" | "lg";
}) {
  const variants = {
    primary: "btn-primary border",
    secondary:
      "border border-border-strong bg-surface text-foreground shadow-soft hover:border-border-strong hover:bg-surface-muted hover:shadow-card",
    danger:
      "border border-status-danger-solid bg-status-danger-solid text-white shadow-soft hover:opacity-90 hover:shadow-card",
    ghost:
      "border border-transparent bg-transparent text-muted hover:bg-surface-muted hover:text-foreground",
  };

  // На телефоне минимальная высота поднимается до комфортной для пальца.
  const sizes = {
    sm: "px-2.5 py-1 text-xs min-h-[30px] lg:min-h-0",
    md: "px-3.5 py-1.5 text-[13px] min-h-[40px] lg:min-h-[36px]",
    lg: "px-4 py-2.5 text-sm min-h-[44px]",
  };

  return (
    <button
      className={cn(
        "interactive inline-flex items-center justify-center gap-1.5 rounded-lg font-semibold tracking-tight disabled:cursor-not-allowed disabled:opacity-50",
        sizes[size],
        variants[variant],
        className,
      )}
      {...props}
    />
  );
}

export function CopyButton({
  text,
  label = "Скопировать",
  size = "sm",
}: {
  text: string;
  label?: string;
  size?: "sm" | "md";
}) {
  const [copied, setCopied] = useState(false);

  useEffect(() => {
    if (!copied) return;
    const timer = window.setTimeout(() => setCopied(false), 2000);
    return () => window.clearTimeout(timer);
  }, [copied]);

  return (
    <Button
      type="button"
      variant="secondary"
      size={size}
      onClick={() => {
        void navigator.clipboard.writeText(text).then(() => setCopied(true));
      }}
    >
      {copied ? "Скопировано ✓" : label}
    </Button>
  );
}

export function ActionMenu({
  label = "Действия",
  children,
  align = "right",
  className,
  size = "md",
}: {
  label?: string;
  children: React.ReactNode;
  align?: "left" | "right";
  className?: string;
  size?: "sm" | "md";
}) {
  const [open, setOpen] = useState(false);
  const containerRef = useRef<HTMLDivElement | null>(null);

  useEffect(() => {
    if (!open) {
      return;
    }
    function onPointerDown(event: MouseEvent | TouchEvent) {
      if (!containerRef.current?.contains(event.target as Node)) {
        setOpen(false);
      }
    }
    function onKeyDown(event: KeyboardEvent) {
      if (event.key === "Escape") {
        setOpen(false);
      }
    }
    document.addEventListener("mousedown", onPointerDown);
    document.addEventListener("touchstart", onPointerDown);
    document.addEventListener("keydown", onKeyDown);
    return () => {
      document.removeEventListener("mousedown", onPointerDown);
      document.removeEventListener("touchstart", onPointerDown);
      document.removeEventListener("keydown", onKeyDown);
    };
  }, [open]);

  return (
    <div ref={containerRef} className={cn("relative inline-block", className)}>
      <Button
        type="button"
        variant="secondary"
        size={size}
        aria-haspopup="menu"
        aria-expanded={open}
        aria-label={label}
        onClick={() => setOpen((value) => !value)}
      >
        •••
      </Button>
      {open ? (
        <div
          role="menu"
          className={cn(
            "absolute z-40 mt-1 min-w-[180px] rounded-md border border-border bg-surface p-1 shadow-hover",
            align === "right" ? "right-0" : "left-0",
          )}
          onClick={() => setOpen(false)}
        >
          {children}
        </div>
      ) : null}
    </div>
  );
}

export function ActionMenuItem({
  tone = "default",
  className,
  ...props
}: React.ButtonHTMLAttributes<HTMLButtonElement> & { tone?: "default" | "danger" }) {
  return (
    <button
      type="button"
      role="menuitem"
      className={cn(tone === "danger" ? "action-menu-item-danger" : "action-menu-item", className)}
      {...props}
    />
  );
}

export function Modal({
  open,
  onClose,
  title,
  description,
  children,
  size = "md",
}: {
  open: boolean;
  onClose: () => void;
  title: string;
  description?: string;
  children: ReactNode;
  size?: "md" | "xl" | "2xl";
}) {
  useEffect(() => {
    if (!open) return;
    function onKeyDown(event: KeyboardEvent) {
      if (event.key === "Escape") onClose();
    }
    const previousOverflow = document.body.style.overflow;
    document.body.style.overflow = "hidden";
    document.addEventListener("keydown", onKeyDown);
    return () => {
      document.body.style.overflow = previousOverflow;
      document.removeEventListener("keydown", onKeyDown);
    };
  }, [open, onClose]);

  if (!open) return null;

  return (
    <div className="fixed inset-0 z-50 flex items-end justify-center p-3 sm:items-center sm:p-4">
      <button
        type="button"
        className="absolute inset-0 bg-black/40 backdrop-blur-[1px]"
        aria-label="Закрыть"
        onClick={onClose}
      />
      <div
        role="dialog"
        aria-modal="true"
        aria-labelledby="modal-title"
        className={cn(
          "relative z-10 max-h-[90vh] w-full overflow-y-auto rounded-xl border border-border bg-surface p-4 shadow-hover",
          size === "2xl" ? "max-w-4xl sm:p-5" : size === "xl" ? "max-w-2xl sm:p-5" : "max-w-lg",
        )}
      >
        <div className="mb-3 flex items-start justify-between gap-3">
          <div className="min-w-0">
            <h2 id="modal-title" className="text-sm font-semibold text-foreground">
              {title}
            </h2>
            {description ? <p className="mt-0.5 text-xs text-muted">{description}</p> : null}
          </div>
          <button
            type="button"
            className="interactive shrink-0 rounded-md px-2 py-1 text-lg leading-none text-muted hover:bg-surface-muted hover:text-foreground"
            onClick={onClose}
            aria-label="Закрыть"
          >
            ×
          </button>
        </div>
        {children}
      </div>
    </div>
  );
}

const INPUT_CLASS =
  "interactive min-h-[40px] w-full rounded-lg border border-border bg-surface px-3 py-2 text-[13px] outline-none placeholder:text-muted focus:border-brand-600 focus:shadow-[var(--focus-ring)] focus:ring-0 lg:min-h-[36px]";

export function Input({
  className,
  type,
  onWheel,
  value,
  onChange,
  ...props
}: React.InputHTMLAttributes<HTMLInputElement>) {
  if (type === "date") {
    return (
      <DatePicker
        className={className}
        value={typeof value === "string" ? value : undefined}
        onChange={onChange}
        {...props}
      />
    );
  }
  if (type === "month") {
    return (
      <MonthPicker
        className={className}
        value={typeof value === "string" ? value : undefined}
        onChange={onChange}
        {...props}
      />
    );
  }

  return (
    <input
      type={type}
      value={value}
      onChange={onChange}
      className={cn(
        INPUT_CLASS,
        type === "number" &&
          "[appearance:textfield] [&::-webkit-inner-spin-button]:appearance-none [&::-webkit-outer-spin-button]:appearance-none",
        className,
      )}
      onWheel={(event) => {
        if (type === "number") {
          event.currentTarget.blur();
        }
        onWheel?.(event);
      }}
      {...props}
    />
  );
}

/**
 * Поле суммы: на экране «35 000», наружу отдаёт «35000».
 * Текстовое, а не числовое, потому что number-поле не принимает разделитель
 * разрядов и молча стирает такое значение.
 */
export function AmountInput({
  className,
  value,
  onValueChange,
  ...props
}: Omit<React.InputHTMLAttributes<HTMLInputElement>, "type" | "value" | "onChange"> & {
  value: string;
  onValueChange: (value: string) => void;
}) {
  const ref = useRef<HTMLInputElement>(null);
  const caret = useRef<number | null>(null);

  // Пробелы сдвигают текст, поэтому курсор возвращаем по числу цифр слева от
  // него, иначе при правке середины суммы он улетал бы в конец.
  useLayoutEffect(() => {
    if (caret.current !== null && ref.current) {
      ref.current.setSelectionRange(caret.current, caret.current);
      caret.current = null;
    }
  });

  return (
    <input
      ref={ref}
      type="text"
      inputMode="numeric"
      autoComplete="off"
      className={cn(INPUT_CLASS, className)}
      value={groupAmountDigits(value)}
      onChange={(event) => {
        const element = event.target;
        const digitsBeforeCaret = digitsOnly(
          element.value.slice(0, element.selectionStart ?? element.value.length),
        ).length;
        const raw = digitsOnly(element.value);
        const shown = groupAmountDigits(raw);

        let position = 0;
        let counted = 0;
        while (position < shown.length && counted < digitsBeforeCaret) {
          if (/\d/.test(shown[position])) counted += 1;
          position += 1;
        }
        caret.current = position;
        onValueChange(raw);
      }}
      {...props}
    />
  );
}

export { DatePicker, MonthPicker } from "@/components/date-picker";

export function PhoneInput({
  className,
  value,
  onValueChange,
  onFocus,
  onBlur,
  allowEmpty = false,
  ...props
}: Omit<React.InputHTMLAttributes<HTMLInputElement>, "type" | "value" | "onChange"> & {
  value: string;
  onValueChange: (value: string) => void;
  allowEmpty?: boolean;
}) {
  return (
    <Input
      type="tel"
      className={className}
      value={value}
      placeholder="+7 928 000-00-00"
      inputMode="tel"
      autoComplete="tel"
      onFocus={(event) => {
        if (!value && !allowEmpty) {
          onValueChange(PHONE_PREFIX);
        }
        onFocus?.(event);
      }}
      onBlur={(event) => {
        if (allowEmpty && value === PHONE_PREFIX) {
          onValueChange("");
        }
        onBlur?.(event);
      }}
      onChange={(event) => onValueChange(applyPhoneInput(value, event.target.value))}
      {...props}
    />
  );
}

export function PassportInput({
  className,
  value,
  onValueChange,
  ...props
}: Omit<React.InputHTMLAttributes<HTMLInputElement>, "type" | "value" | "onChange" | "inputMode"> & {
  value: string;
  onValueChange: (value: string) => void;
}) {
  return (
    <Input
      type="text"
      className={className}
      value={value}
      placeholder={PASSPORT_PLACEHOLDER}
      inputMode="numeric"
      autoComplete="off"
      maxLength={12}
      onChange={(event) => onValueChange(applyPassportInput(value, event.target.value))}
      {...props}
    />
  );
}

export function Toast({
  message,
  tone = "success",
  onClose,
}: {
  message: ReactNode;
  tone?: "success" | "error" | "info";
  onClose?: () => void;
}) {
  const onCloseRef = useRef(onClose);
  onCloseRef.current = onClose;

  useEffect(() => {
    const timer = window.setTimeout(() => onCloseRef.current?.(), tone === "error" ? 5200 : 2400);
    return () => window.clearTimeout(timer);
  }, [message, tone]);

  const tones = {
    success: "border-status-success-border bg-status-success-bg text-status-success-text",
    error: "border-status-danger-border bg-status-danger-bg text-status-danger-text",
    info: "border-border bg-surface text-foreground",
  };
  const marks = { success: "✓", error: "!", info: "i" };

  return (
    <div className="pointer-events-none fixed inset-x-0 top-3 z-[80] flex justify-center px-3">
      <div
        className={cn(
          "pointer-events-auto flex w-full max-w-md items-center gap-2.5 rounded-xl border px-3.5 py-3 text-sm font-semibold shadow-hover",
          tones[tone],
        )}
        role="status"
      >
        <span className="grid h-7 w-7 shrink-0 place-items-center rounded-full bg-current/10 text-base leading-none">
          {marks[tone]}
        </span>
        <span className="min-w-0 flex-1 leading-snug">{message}</span>
        {onClose && (
          <button
            type="button"
            className="interactive px-1 text-lg leading-none text-current/50 hover:text-current"
            onClick={onClose}
            aria-label="Закрыть"
          >
            ×
          </button>
        )}
      </div>
    </div>
  );
}

export function Select({
  className,
  ...props
}: React.SelectHTMLAttributes<HTMLSelectElement>) {
  return (
    <select
      className={cn(
        "interactive min-h-[40px] w-full rounded-lg border border-border bg-surface px-3 py-2 text-[13px] outline-none focus:border-brand-600 focus:shadow-[var(--focus-ring)] focus:ring-0 lg:min-h-[36px]",
        className,
      )}
      {...props}
    />
  );
}

export function Card({
  id,
  className,
  children,
  variant = "default",
}: {
  id?: string;
  className?: string;
  children: React.ReactNode;
  variant?: "default" | "accent";
}) {
  const variants = {
    default: "surface-card-hover",
    // Выделенная зона действия: нейтральная подложка, чтобы красный остался
    // только у кнопок, активного меню и просрочки.
    accent:
      "interactive rounded-xl border border-border-strong bg-surface-muted shadow-soft hover:shadow-card",
  };
  // cn не сливает конфликтующие классы: p-card победил бы переданный p-0 по порядку в CSS.
  const ownPadding = /(^|\s)p-/.test(className ?? "");

  return (
    <div id={id} className={cn(variants[variant], !ownPadding && "p-card", className)}>
      {children}
    </div>
  );
}

export function Badge({
  children,
  tone = "default",
}: {
  children: React.ReactNode;
  tone?: "default" | "success" | "warning" | "danger";
}) {
  const tones = {
    default: "border border-status-neutral-border bg-status-neutral-bg text-status-neutral-text",
    success: "border border-status-success-border bg-status-success-bg text-status-success-text",
    warning: "border border-status-warning-border bg-status-warning-bg text-status-warning-text",
    danger: "border border-status-danger-border bg-status-danger-bg text-status-danger-text",
  };

  return (
    <span
      className={cn(
        "inline-flex items-center rounded-full px-2.5 py-0.5 text-[11px] font-semibold tracking-wide",
        tones[tone],
      )}
    >
      {children}
    </span>
  );
}

export function PageHeader({
  title,
  subtitle,
  action,
  back,
}: {
  title: string;
  subtitle?: string;
  action?: React.ReactNode;
  back?: React.ReactNode;
}) {
  return (
    <div className="space-y-1.5">
      {back}
      <div className="flex flex-wrap items-end justify-between gap-3 border-b border-border pb-3">
        <div className="min-w-0">
          <h1 className="type-page-title">{title}</h1>
          {subtitle && <p className="mt-1 type-hint">{subtitle}</p>}
        </div>
        {action}
      </div>
    </div>
  );
}

export function BackLink({
  href,
  children,
}: {
  href: string;
  children: React.ReactNode;
}) {
  return (
    <Link href={href} className="back-link">
      <span aria-hidden>←</span>
      {children}
    </Link>
  );
}

export function SectionTitle({
  title,
  description,
  action,
}: {
  title: string;
  description?: string;
  action?: React.ReactNode;
}) {
  return (
    <div className="mb-2.5 flex flex-wrap items-start justify-between gap-2 border-b border-border pb-2">
      <div className="min-w-0">
        <h2 className="section-title">{title}</h2>
        {description && <p className="mt-1 type-hint">{description}</p>}
      </div>
      {action}
    </div>
  );
}

export function EmptyState({
  children,
  action,
}: {
  children: React.ReactNode;
  action?: React.ReactNode;
}) {
  return (
    <div className="empty-state">
      <span>{children}</span>
      {action}
    </div>
  );
}

export function ProgressBar({
  value,
  tone = "default",
}: {
  value: number;
  tone?: "default" | "success" | "warning" | "danger";
}) {
  const fills = {
    default: "bg-status-neutral-solid",
    success: "bg-status-success-solid",
    warning: "bg-status-warning-solid",
    danger: "bg-status-danger-solid",
  };

  return (
    <div className="h-1 overflow-hidden rounded-sm bg-surface-muted">
      <div
        className={cn("interactive h-full", fills[tone])}
        style={{ width: `${Math.min(100, Math.max(0, value))}%` }}
      />
    </div>
  );
}

export function FormField({
  label,
  children,
  error,
  required,
}: {
  label: string;
  children: React.ReactNode;
  error?: string | null;
  required?: boolean;
}) {
  return (
    <div>
      <label className="mb-0.5 block text-xs font-medium text-muted">
        {label}
        {required ? <span className="text-brand-600"> *</span> : null}
      </label>
      {children}
      {error ? <p className="mt-0.5 text-[11px] text-status-danger-text">{error}</p> : null}
    </div>
  );
}

export function StatCard({
  label,
  value,
  tone = "default",
  hint,
}: {
  label: string;
  value: React.ReactNode;
  tone?: "default" | "success" | "warning" | "danger" | "brand";
  hint?: string;
}) {
  const valueColors = {
    default: "text-foreground",
    success: "text-status-success-text",
    warning: "text-status-warning-text",
    danger: "text-status-danger-text",
    // Тёмно-вишнёвый: фирменный оттенок без тревоги, красный остаётся
    // за просрочкой и главными кнопками.
    brand: "text-brand-900",
  };

  return (
    <Card className="flex flex-col gap-1.5 p-4">
      {/* Подпись занимает две строки всегда, иначе крупные суммы в соседних
          карточках встают на разной высоте. */}
      <p className="type-caption line-clamp-2 min-h-[2.7em]">{label}</p>
      <p className={cn("metric-value", valueColors[tone])}>{value}</p>
      {hint && <p className="type-hint mt-auto line-clamp-2">{hint}</p>}
    </Card>
  );
}

type MetricTone = "default" | "success" | "warning" | "danger" | "brand" | "muted";

const METRIC_TONES: Record<MetricTone, string> = {
  default: "text-foreground",
  success: "text-status-success-text",
  warning: "text-status-warning-text",
  danger: "text-status-danger-text",
  brand: "text-brand-900",
  muted: "text-muted",
};

const PANEL_DOTS = {
  neutral: "bg-status-neutral-solid",
  success: "bg-status-success-solid",
  warning: "bg-status-warning-solid",
  danger: "bg-status-danger-solid",
  brand: "bg-brand-600",
} as const;

export function Panel({
  id,
  title,
  description,
  action,
  dot = "neutral",
  footer,
  children,
  className,
  bodyClassName,
}: {
  id?: string;
  title: ReactNode;
  description?: ReactNode;
  action?: ReactNode;
  dot?: keyof typeof PANEL_DOTS;
  footer?: ReactNode;
  children?: ReactNode;
  className?: string;
  bodyClassName?: string;
}) {
  return (
    <section id={id} className={cn("panel", className)}>
      <header className="panel-header">
        <div className="min-w-0 flex-1">
          <h2 className="panel-title">
            <span className={cn("panel-dot", PANEL_DOTS[dot])} aria-hidden />
            {title}
          </h2>
          {description ? (
            <p className="mt-1 max-w-3xl pl-4 type-hint">{description}</p>
          ) : null}
        </div>
        {action ? <div className="flex flex-wrap items-center gap-2">{action}</div> : null}
      </header>
      {children ? <div className={cn("panel-body", bodyClassName)}>{children}</div> : null}
      {footer ? <div className="panel-footer">{footer}</div> : null}
    </section>
  );
}

const METRIC_COLUMNS = {
  2: "grid-cols-2",
  3: "grid-cols-2 lg:grid-cols-3",
  4: "grid-cols-2 lg:grid-cols-4",
  5: "grid-cols-2 lg:grid-cols-5",
} as const;

export function MetricStrip({
  columns = 4,
  children,
  className,
}: {
  columns?: keyof typeof METRIC_COLUMNS;
  children: ReactNode;
  className?: string;
}) {
  return (
    <div className={cn("metric-strip", METRIC_COLUMNS[columns], className)}>{children}</div>
  );
}

export function Metric({
  label,
  value,
  hint,
  tone = "default",
  size = "md",
  className,
}: {
  label: ReactNode;
  value: ReactNode;
  hint?: ReactNode;
  tone?: MetricTone;
  size?: "md" | "lg";
  className?: string;
}) {
  return (
    <div className={cn("metric-cell", className)}>
      <p className="type-caption truncate">{label}</p>
      <p
        className={cn(
          "metric-cell-value",
          size === "lg" && "metric-cell-value-lg",
          METRIC_TONES[tone],
        )}
      >
        {value}
      </p>
      {hint ? <p className="type-hint line-clamp-2">{hint}</p> : null}
    </div>
  );
}

/** Якорная навигация длинной страницы с подсветкой раздела, который сейчас на экране. */
export function SectionNav({
  items,
  activeId,
  onSelect,
}: {
  items: ReadonlyArray<{ id: string; label: string }>;
  activeId?: string;
  onSelect?: (id: string) => void;
}) {
  const [active, setActive] = useState<string | null>(items[0]?.id ?? null);
  const controlled = activeId !== undefined;

  useEffect(() => {
    if (controlled) return;
    function update() {
      let current: string | null = items[0]?.id ?? null;
      for (const item of items) {
        const element = document.getElementById(item.id);
        if (element && element.getBoundingClientRect().top <= 140) current = item.id;
      }
      setActive(current);
    }
    update();
    window.addEventListener("scroll", update, { passive: true });
    return () => window.removeEventListener("scroll", update);
  }, [items, controlled]);

  const current = controlled ? activeId : active;

  return (
    <nav className="section-nav" aria-label="Разделы страницы">
      <div className="section-nav-track">
        {items.map((item) => (
          <button
            key={item.id}
            type="button"
            className={cn("section-nav-item", current === item.id && "section-nav-item-active")}
            onClick={() => {
              if (!controlled) setActive(item.id);
              if (onSelect) {
                onSelect(item.id);
                return;
              }
              document.getElementById(item.id)?.scrollIntoView({ behavior: "smooth", block: "start" });
            }}
          >
            {item.label}
          </button>
        ))}
      </div>
    </nav>
  );
}

export function SegmentedControl<T extends string>({
  options,
  value,
  onChange,
}: {
  options: ReadonlyArray<readonly [T, React.ReactNode]>;
  value: T;
  onChange: (value: T) => void;
}) {
  return (
    <div className="inline-flex w-fit rounded-lg border border-border bg-surface-muted p-0.5">
      {options.map(([option, label]) => (
        <button
          key={option}
          type="button"
          onClick={() => onChange(option)}
          className={cn(
            "rounded-md px-3.5 py-1.5 text-sm font-medium transition-colors",
            value === option ? "bg-surface text-foreground shadow-soft" : "text-muted hover:text-foreground",
          )}
        >
          {label}
        </button>
      ))}
    </div>
  );
}

export function LoadingState({ text = "Загрузка..." }: { text?: string }) {
  return (
    <div className="interactive flex items-center gap-2 rounded-md border border-border bg-surface px-3 py-2 text-xs text-muted shadow-soft">
      <span className="inline-flex h-3.5 w-3.5 animate-spin rounded-full border-2 border-border border-t-brand-700" />
      {text}
    </div>
  );
}

export function BrandFooter({ onDark = false }: { onDark?: boolean }) {
  return (
    <p className={cn("text-center text-[11px]", onDark ? "text-chrome-muted" : "text-muted")}>
      {APP_NAME} · платформа учёта рассрочки для компаний
    </p>
  );
}

export function Pagination({
  page,
  pageSize,
  total,
  totalPages,
  onPageChange,
}: {
  page: number;
  pageSize: number;
  total: number;
  totalPages: number;
  onPageChange: (page: number) => void;
}) {
  if (total <= pageSize) {
    return null;
  }

  const from = total === 0 ? 0 : (page - 1) * pageSize + 1;
  const to = Math.min(page * pageSize, total);

  return (
    <div className="flex flex-wrap items-center justify-between gap-2 border-t border-border pt-2 text-xs text-muted">
      <p>
        Показано {from}–{to} из {total}
      </p>
      <div className="flex items-center gap-1">
        <Button
          type="button"
          variant="secondary"
          disabled={page <= 1}
          onClick={() => onPageChange(page - 1)}
        >
          ← Назад
        </Button>
        <span className="px-2">
          {page} / {totalPages}
        </span>
        <Button
          type="button"
          variant="secondary"
          disabled={page >= totalPages}
          onClick={() => onPageChange(page + 1)}
        >
          Вперёд →
        </Button>
      </div>
    </div>
  );
}

export function CollapsibleCard({
  id,
  title,
  description,
  badge,
  defaultOpen = false,
  open,
  onOpenChange,
  children,
  className,
}: {
  id?: string;
  title: string;
  description?: string;
  badge?: React.ReactNode;
  defaultOpen?: boolean;
  open?: boolean;
  onOpenChange?: (open: boolean) => void;
  children: React.ReactNode;
  className?: string;
}) {
  const [internalOpen, setInternalOpen] = useState(defaultOpen);
  const isOpen = open ?? internalOpen;

  function toggleOpen() {
    const next = !isOpen;
    if (open === undefined) {
      setInternalOpen(next);
    }
    onOpenChange?.(next);
  }

  return (
    <Card id={id} className={cn("overflow-hidden p-0", className)}>
      <button
        type="button"
        className="collapsible-summary w-full text-left"
        aria-expanded={isOpen}
        onClick={toggleOpen}
      >
        <div className="min-w-0 flex-1">
          <div className="flex flex-wrap items-center gap-2">
            <h2 className="section-title">{title}</h2>
            {badge}
          </div>
          {description && <p className="mt-0.5 type-hint">{description}</p>}
        </div>
        <span className={cn("collapsible-chevron", isOpen && "rotate-180")} aria-hidden>
          ▼
        </span>
      </button>
      {isOpen ? <div className="border-t border-border p-card">{children}</div> : null}
    </Card>
  );
}
