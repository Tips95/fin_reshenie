"""Квитанция о получении денег по платежу рассрочки."""

from __future__ import annotations

from dataclasses import dataclass
from datetime import date
from decimal import Decimal
from pathlib import Path
from urllib.parse import quote
from uuid import UUID

from fpdf import FPDF

from app.services.money_words import amount_in_words
from app.services.questionnaire_pdf import FONT_BOLD, FONT_REGULAR

ASSETS_DIR = Path(__file__).resolve().parent.parent / "assets"
STAMP_PATH = ASSETS_DIR / "ip_stamp.png"

SELLER_NAME = "Дербишев Рустам Вахидович"
SELLER_INN = "201602728482"
SELLER_OGRNIP = "326774600350717"
SELLER_LEGAL_ADDRESS = "125373, г. Москва, Походный проезд, домовладение 3, стр. 2"
SELLER_POSTAL_ADDRESS = "г. Грозный, Лермонтова 103"
SELLER_ACCOUNT = "40802810700009647932"
SELLER_BANK = "АО «ТБанк»"
SELLER_BANK_INN = "7710140679"
SELLER_BIK = "044525974"
SELLER_CORR_ACCOUNT = "30101810145250000974"
SELLER_BANK_ADDRESS = "127287, г. Москва, ул. Хуторская 2-я, д. 38А, стр. 26"
CONTACT_PHONE = "+7 928 644-45-75"

MONTHS_RU = (
    "января",
    "февраля",
    "марта",
    "апреля",
    "мая",
    "июня",
    "июля",
    "августа",
    "сентября",
    "октября",
    "ноября",
    "декабря",
)


class ReceiptNotAvailable(ValueError):
    """Квитанция не строится для возврата или удалённого платежа."""


@dataclass(frozen=True, slots=True)
class ReceiptScheduleRow:
    month_number: int
    due_date: date
    planned: Decimal
    paid: Decimal

    @property
    def left(self) -> Decimal:
        remainder = self.planned - self.paid
        return remainder if remainder > 0 else Decimal("0.00")


@dataclass(frozen=True, slots=True)
class ReceiptData:
    payment_id: UUID
    amount: Decimal
    payment_date: date
    comment: str | None
    payer_name: str
    payer_phone: str
    contract_date: date | None
    schedule_month: int | None
    schedule_due_date: date | None
    schedule_rows: tuple[ReceiptScheduleRow, ...] = ()


def schedule_paid(rows: tuple[ReceiptScheduleRow, ...]) -> Decimal:
    return sum((row.paid for row in rows), Decimal("0.00"))


def schedule_left(rows: tuple[ReceiptScheduleRow, ...]) -> Decimal:
    return sum((row.left for row in rows), Decimal("0.00"))


def schedule_planned(rows: tuple[ReceiptScheduleRow, ...]) -> Decimal:
    return sum((row.planned for row in rows), Decimal("0.00"))


def receipt_number(payment_id: UUID, payment_date: date) -> str:
    return f"КВ-{payment_date.strftime('%Y%m%d')}-{payment_id.hex[:6].upper()}"


def format_receipt_money(amount: Decimal) -> str:
    quantized = amount.quantize(Decimal("0.01"))
    total_kopecks = int(abs(quantized) * 100)
    rubles = total_kopecks // 100
    kopecks = total_kopecks % 100
    grouped = f"{rubles:,}".replace(",", " ")
    sign = "−" if quantized < 0 else ""
    return f"{sign}{grouped},{kopecks:02d} руб."


def format_receipt_date(value: date) -> str:
    return f"{value.day} {MONTHS_RU[value.month - 1]} {value.year} г."


def payment_basis(data: ReceiptData) -> str:
    text = "Оплата услуг по договору"
    if data.contract_date is not None:
        text += f" от {data.contract_date.strftime('%d.%m.%Y')}"
    if data.schedule_month is not None:
        text += f", месяц {data.schedule_month}"
        if data.schedule_due_date is not None:
            text += f", срок {data.schedule_due_date.strftime('%d.%m.%Y')}"
    return text


def receipt_filename(data: ReceiptData) -> str:
    ascii_name = "".join(
        ch if ch.isascii() and (ch.isalnum() or ch in ("-", "_")) else "_"
        for ch in data.payer_name
    ).strip("_") or "client"
    return f"receipt_{ascii_name}_{data.payment_date.strftime('%Y%m%d')}_{data.payment_id.hex[:8]}.pdf"


def receipt_content_disposition(data: ReceiptData) -> str:
    filename = receipt_filename(data)
    utf_name = (
        f"Квитанция_{data.payer_name}_{data.payment_date.isoformat()}.pdf".replace('"', "")
    )
    return f"attachment; filename=\"{filename}\"; filename*=UTF-8''{quote(utf_name)}"


def receipt_caption(data: ReceiptData) -> str:
    return (
        f"Квитанция {receipt_number(data.payment_id, data.payment_date)} "
        f"на {format_receipt_money(data.amount)} от {format_receipt_date(data.payment_date)}. "
        f"ИП {SELLER_NAME}. "
        f"По всем вопросам обращаться по номеру {CONTACT_PHONE}."
    )


def _latest_plan(client):
    plans = list(getattr(client, "installment_plans", None) or [])
    if not plans:
        return None
    dated = [plan for plan in plans if getattr(plan, "created_at", None) is not None]
    if dated:
        return max(dated, key=lambda plan: plan.created_at)
    return plans[-1]


def _schedule_rows(client) -> tuple[ReceiptScheduleRow, ...]:
    plan = _latest_plan(client)
    if plan is None:
        return ()
    rows: list[ReceiptScheduleRow] = []
    for item in list(getattr(plan, "payment_schedules", None) or []):
        due = getattr(item, "deferred_until", None) or item.due_date
        rows.append(
            ReceiptScheduleRow(
                month_number=int(item.month_number),
                due_date=due,
                planned=Decimal(item.planned_amount),
                paid=Decimal(item.paid_amount),
            )
        )
    rows.sort(key=lambda row: row.month_number)
    return tuple(rows)


def receipt_data_from_payment(payment, client) -> ReceiptData:
    if payment.is_deleted or payment.is_refund:
        raise ReceiptNotAvailable("Квитанция формируется только по поступившему платежу")
    schedule = payment.payment_schedule
    comment = (payment.comment or "").strip()
    return ReceiptData(
        payment_id=payment.id,
        amount=Decimal(payment.amount),
        payment_date=payment.payment_date,
        comment=comment or None,
        payer_name=client.full_name.strip(),
        payer_phone=client.phone.strip(),
        contract_date=client.contract_date,
        schedule_month=None if schedule is None else schedule.month_number,
        schedule_due_date=None if schedule is None else schedule.due_date,
        schedule_rows=_schedule_rows(client),
    )


class ReceiptPDF(FPDF):
    def __init__(self) -> None:
        super().__init__(orientation="P", unit="mm", format="A4")
        if not FONT_REGULAR.exists() or not FONT_BOLD.exists():
            raise FileNotFoundError("Не найдены шрифты DejaVu для PDF квитанции")
        self.add_font("DejaVu", "", str(FONT_REGULAR))
        self.add_font("DejaVu", "B", str(FONT_BOLD))
        self.set_auto_page_break(auto=False)
        self.set_margins(14, 12, 14)


def _section(pdf: ReceiptPDF, title: str) -> None:
    pdf.ln(1.4)
    pdf.set_x(pdf.l_margin)
    pdf.set_fill_color(232, 239, 247)
    pdf.set_text_color(20, 42, 74)
    pdf.set_font("DejaVu", "B", 9)
    pdf.cell(pdf.epw, 5, f"  {title}", fill=True, new_x="LMARGIN", new_y="NEXT")
    pdf.set_text_color(0, 0, 0)
    pdf.ln(0.6)


def _line(pdf: ReceiptPDF, label: str, value: str) -> None:
    pdf.set_x(pdf.l_margin)
    pdf.set_font("DejaVu", "B", 8)
    label_text = f"{label}: "
    label_width = pdf.get_string_width(label_text) + 0.8
    pdf.cell(label_width, 4.1, label_text)
    pdf.set_font("DejaVu", "", 8)
    pdf.multi_cell(pdf.epw - label_width, 4.1, value, new_x="LMARGIN", new_y="NEXT")
    pdf.ln(0.15)


def _money_short(amount: Decimal) -> str:
    quantized = amount.quantize(Decimal("0.01"))
    if quantized == quantized.to_integral():
        return f"{int(quantized):,}".replace(",", " ")
    rubles = int(quantized)
    kopecks = int(round((quantized - rubles) * 100))
    return f"{rubles:,}".replace(",", " ") + f",{kopecks:02d}"


def _table_row(
    pdf: ReceiptPDF,
    x: float,
    y: float,
    widths: list[float],
    values: list[str],
    aligns: list[str],
    height: float,
    *,
    fill: bool,
    bold: bool,
) -> float:
    pdf.set_font("DejaVu", "B" if bold else "", 7.5)
    cursor = x
    for width, value, align in zip(widths, values, aligns):
        pdf.set_xy(cursor, y)
        pdf.cell(width, height, value, align=align, fill=fill, new_x="RIGHT", new_y="TOP")
        cursor += width
    return y + height


def _schedule_column(
    pdf: ReceiptPDF,
    rows: tuple[ReceiptScheduleRow, ...],
    *,
    x: float,
    y: float,
    width: float,
    highlight_month: int | None,
) -> float:
    weights = [8, 20, 24, 24, 24]
    scale = width / sum(weights)
    widths = [item * scale for item in weights]
    headers = ["№", "Срок", "План", "Оплачено", "Остаток"]
    aligns = ["C", "L", "R", "R", "R"]
    height = 4.15
    pdf.set_fill_color(20, 42, 74)
    pdf.set_text_color(255, 255, 255)
    y = _table_row(pdf, x, y, widths, headers, aligns, height, fill=True, bold=True)
    pdf.set_text_color(0, 0, 0)
    for index, row in enumerate(rows):
        current = highlight_month is not None and row.month_number == highlight_month
        if current:
            pdf.set_fill_color(214, 232, 214)
        elif index % 2 == 0:
            pdf.set_fill_color(245, 248, 252)
        else:
            pdf.set_fill_color(255, 255, 255)
        values = [
            str(row.month_number),
            row.due_date.strftime("%d.%m.%Y"),
            _money_short(row.planned),
            _money_short(row.paid),
            _money_short(row.left),
        ]
        y = _table_row(pdf, x, y, widths, values, aligns, height, fill=True, bold=current)
    return y


def _draw_schedule(pdf: ReceiptPDF, data: ReceiptData) -> None:
    _section(pdf, "График платежей")
    rows = data.schedule_rows
    if not rows:
        pdf.set_x(pdf.l_margin)
        pdf.set_font("DejaVu", "", 8)
        pdf.cell(pdf.epw, 4.2, "График по договору не задан", new_x="LMARGIN", new_y="NEXT")
        return

    start_y = pdf.get_y()
    if len(rows) > 10:
        gap = 3
        column_width = (pdf.epw - gap) / 2
        midpoint = (len(rows) + 1) // 2
        left_end = _schedule_column(
            pdf,
            rows[:midpoint],
            x=pdf.l_margin,
            y=start_y,
            width=column_width,
            highlight_month=data.schedule_month,
        )
        right_end = _schedule_column(
            pdf,
            rows[midpoint:],
            x=pdf.l_margin + column_width + gap,
            y=start_y,
            width=column_width,
            highlight_month=data.schedule_month,
        )
        pdf.set_y(max(left_end, right_end) + 1.2)
    else:
        end_y = _schedule_column(
            pdf,
            rows,
            x=pdf.l_margin,
            y=start_y,
            width=pdf.epw,
            highlight_month=data.schedule_month,
        )
        pdf.set_y(end_y + 1.2)

    pdf.set_x(pdf.l_margin)
    pdf.set_font("DejaVu", "B", 9)
    pdf.cell(
        pdf.epw,
        5,
        "Оплачено: "
        f"{format_receipt_money(schedule_paid(rows))}"
        "     Осталось: "
        f"{format_receipt_money(schedule_left(rows))}",
        new_x="LMARGIN",
        new_y="NEXT",
    )


def build_receipt_pdf(data: ReceiptData) -> bytes:
    if not STAMP_PATH.exists():
        raise FileNotFoundError("Не найден файл печати")

    pdf = ReceiptPDF()
    pdf.add_page()
    pdf.set_title(f"Квитанция {receipt_number(data.payment_id, data.payment_date)}")
    pdf.set_author(f"ИП {SELLER_NAME}")

    pdf.set_draw_color(20, 42, 74)
    pdf.set_line_width(0.4)
    pdf.rect(8, 8, pdf.w - 16, pdf.h - 16)

    pdf.set_font("DejaVu", "B", 16)
    pdf.set_text_color(20, 42, 74)
    pdf.cell(0, 7, "КВИТАНЦИЯ", align="C", new_x="LMARGIN", new_y="NEXT")
    pdf.set_font("DejaVu", "", 9)
    pdf.cell(0, 4.5, "о получении денежных средств", align="C", new_x="LMARGIN", new_y="NEXT")
    pdf.set_font("DejaVu", "", 8)
    pdf.set_text_color(0, 0, 0)
    number = receipt_number(data.payment_id, data.payment_date)
    pdf.cell(pdf.epw / 2, 4.5, f"№ {number}")
    pdf.cell(
        pdf.epw / 2,
        4.5,
        format_receipt_date(data.payment_date),
        align="R",
        new_x="LMARGIN",
        new_y="NEXT",
    )
    pdf.set_draw_color(20, 42, 74)
    pdf.set_line_width(0.3)
    y = pdf.get_y() + 0.6
    pdf.line(pdf.l_margin, y, pdf.w - pdf.r_margin, y)
    pdf.ln(1.2)

    _section(pdf, "Получатель")
    _line(pdf, "Исполнитель", f"Индивидуальный предприниматель {SELLER_NAME}")
    _line(pdf, "ИНН", SELLER_INN)
    _line(pdf, "ОГРНИП", SELLER_OGRNIP)
    _line(pdf, "Юридический адрес", SELLER_LEGAL_ADDRESS)
    _line(pdf, "Адрес для корреспонденции", SELLER_POSTAL_ADDRESS)
    _line(pdf, "Р/с", SELLER_ACCOUNT)
    _line(pdf, "Банк", SELLER_BANK)
    _line(pdf, "ИНН банка", SELLER_BANK_INN)
    _line(pdf, "БИК", SELLER_BIK)
    _line(pdf, "К/с", SELLER_CORR_ACCOUNT)
    _line(pdf, "Адрес банка", SELLER_BANK_ADDRESS)

    _section(pdf, "Плательщик")
    _line(pdf, "ФИО", data.payer_name or "—")
    _line(pdf, "Телефон", data.payer_phone or "—")

    _section(pdf, "Платёж")
    _line(pdf, "Основание", payment_basis(data))
    if data.comment:
        _line(pdf, "Комментарий", data.comment[:120])
    pdf.set_x(pdf.l_margin)
    pdf.set_font("DejaVu", "B", 10)
    pdf.cell(pdf.epw, 5, f"Сумма: {format_receipt_money(data.amount)}", new_x="LMARGIN", new_y="NEXT")
    pdf.set_font("DejaVu", "", 8)
    pdf.set_x(pdf.l_margin)
    pdf.multi_cell(pdf.epw, 4, amount_in_words(data.amount), new_x="LMARGIN", new_y="NEXT")

    _draw_schedule(pdf, data)

    footer_top = pdf.h - 24
    stamp_y = pdf.get_y() + 1.5
    stamp_size = min(46, footer_top - stamp_y - 1)
    if stamp_size >= 28:
        pdf.image(str(STAMP_PATH), x=pdf.l_margin, y=stamp_y, w=stamp_size)

    pdf.set_y(-22)
    pdf.set_font("DejaVu", "", 8)
    pdf.set_text_color(20, 42, 74)
    pdf.set_x(pdf.l_margin)
    pdf.multi_cell(
        pdf.epw,
        3.6,
        f"По всем вопросам обращайтесь по номеру {CONTACT_PHONE}.",
        new_x="LMARGIN",
        new_y="NEXT",
    )
    pdf.set_font("DejaVu", "", 7)
    pdf.set_text_color(80, 80, 80)
    pdf.set_x(pdf.l_margin)
    pdf.multi_cell(
        pdf.epw,
        3.4,
        "Документ подтверждает получение денежных средств индивидуальным предпринимателем "
        "и не является фискальным кассовым чеком.",
    )
    return bytes(pdf.output())


def build_payment_receipt(payment, client) -> bytes:
    return build_receipt_pdf(receipt_data_from_payment(payment, client))
