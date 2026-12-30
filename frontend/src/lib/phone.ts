export const PHONE_PREFIX = "+7";

export function applyPhoneInput(_current: string, next: string): string {
  if (next.length < PHONE_PREFIX.length) {
    return PHONE_PREFIX;
  }

  if (!next.startsWith("+")) {
    return limitPhoneLength(ensurePhonePrefix(next));
  }

  if (!next.startsWith(PHONE_PREFIX)) {
    return limitPhoneLength(ensurePhonePrefix(next));
  }

  const digits = next.slice(PHONE_PREFIX.length).replace(/\D/g, "").slice(0, 10);
  return digits ? `${PHONE_PREFIX}${digits}` : PHONE_PREFIX;
}

function limitPhoneLength(value: string): string {
  if (!value.startsWith(PHONE_PREFIX)) {
    return PHONE_PREFIX;
  }
  const digits = value.slice(PHONE_PREFIX.length).replace(/\D/g, "").slice(0, 10);
  return digits ? `${PHONE_PREFIX}${digits}` : PHONE_PREFIX;
}

export function ensurePhonePrefix(value: string): string {
  const trimmed = value.trim();
  if (!trimmed) {
    return PHONE_PREFIX;
  }

  const digits = trimmed.replace(/\D/g, "");
  if (!digits) {
    return PHONE_PREFIX;
  }
  if (digits.startsWith("7")) {
    return limitPhoneLength(`+${digits}`);
  }
  if (digits.startsWith("8")) {
    return limitPhoneLength(`${PHONE_PREFIX}${digits.slice(1)}`);
  }
  return limitPhoneLength(`${PHONE_PREFIX}${digits}`);
}

/** Сохраняем согласованное число, даже если предыдущий месяц был коротким. */
export function addOneMonth(dateStr: string, agreedDay?: number | null): string {
  const [yearStr, monthStr] = dateStr.split("-");
  const year = Number(yearStr);
  const month = Number(monthStr);
  const nextYear = month === 12 ? year + 1 : year;
  const nextMonth = month === 12 ? 1 : month + 1;
  const lastDay = new Date(nextYear, nextMonth, 0).getDate();
  const day = Math.min(agreedDay ?? 30, lastDay);
  return `${nextYear}-${String(nextMonth).padStart(2, "0")}-${String(day).padStart(2, "0")}`;
}

/** E.164 digits for WhatsApp Web (e.g. 79001234567). */
export function phoneToWhatsAppDigits(phone: string): string | null {
  const digits = phone.replace(/\D/g, "");
  if (digits.length < 10) {
    return null;
  }
  if (digits.length === 11 && digits.startsWith("8")) {
    return `7${digits.slice(1)}`;
  }
  if (digits.length === 10) {
    return `7${digits}`;
  }
  if (digits.length === 11 && digits.startsWith("7")) {
    return digits;
  }
  return null;
}

export function phoneToWhatsAppWebUrl(phone: string): string | null {
  const digits = phoneToWhatsAppDigits(phone);
  if (!digits) {
    return null;
  }
  return `https://web.whatsapp.com/send?phone=${digits}`;
}

/** Display: «+7 928 111-22-33». NBSP and non-breaking hyphens keep the number on one line. */
export function formatPhoneDisplay(phone: string): string {
  const trimmed = phone.trim();
  if (!trimmed) return "—";
  const digits = phoneToWhatsAppDigits(trimmed);
  if (!digits || digits.length !== 11) return trimmed;
  const national = digits.slice(1);
  const nbsp = "\u00a0";
  const nbhyphen = "\u2011";
  return `+7${nbsp}${national.slice(0, 3)}${nbsp}${national.slice(3, 6)}${nbhyphen}${national.slice(6, 8)}${nbhyphen}${national.slice(8)}`;
}

export function phoneToTelHref(phone: string): string | null {
  const digits = phoneToWhatsAppDigits(phone);
  return digits ? `tel:+${digits}` : null;
}

export function telegramHref(nick: string): string {
  return `https://t.me/${nick.replace(/^@/, "")}`;
}
