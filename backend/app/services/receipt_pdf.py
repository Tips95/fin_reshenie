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
        f"ИП {SELLER_NAME}."
    )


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
    )


class ReceiptPDF(FPDF):
    def __init__(self) -> None:
        super().__init__(orientation="P", unit="mm", format="A4")
        if not FONT_REGULAR.exists() or not FONT_BOLD.exists():
            raise FileNotFoundError("Не найдены шрифты DejaVu для PDF квитанции")
        self.add_font("DejaVu", "", str(FONT_REGULAR))
        self.add_font("DejaVu", "B", str(FONT_BOLD))
        self.set_auto_page_break(auto=False)
        self.set_margins(18, 18, 18)


def _section(pdf: ReceiptPDF, title: str) -> None:
    pdf.ln(3)
    pdf.set_x(pdf.l_margin)
    pdf.set_fill_color(232, 239, 247)
    pdf.set_text_color(20, 42, 74)
    pdf.set_font("DejaVu", "B", 11)
    pdf.cell(pdf.epw, 7, f"  {title}", fill=True, new_x="LMARGIN", new_y="NEXT")
    pdf.set_text_color(0, 0, 0)
    pdf.ln(2)


def _line(pdf: ReceiptPDF, label: str, value: str) -> None:
    pdf.set_x(pdf.l_margin)
    pdf.set_font("DejaVu", "B", 10)
    label_text = f"{label}: "
    label_width = pdf.get_string_width(label_text) + 1
    pdf.cell(label_width, 5.6, label_text)
    pdf.set_font("DejaVu", "", 10)
    pdf.multi_cell(pdf.epw - label_width, 5.6, value)
    pdf.ln(0.6)


def build_receipt_pdf(data: ReceiptData) -> bytes:
    if not STAMP_PATH.exists():
        raise FileNotFoundError("Не найден файл печати")

    pdf = ReceiptPDF()
    pdf.add_page()
    pdf.set_title(f"Квитанция {receipt_number(data.payment_id, data.payment_date)}")
    pdf.set_author(f"ИП {SELLER_NAME}")

    pdf.set_draw_color(20, 42, 74)
    pdf.set_line_width(0.5)
    pdf.rect(12, 12, pdf.w - 24, pdf.h - 24)

    pdf.set_font("DejaVu", "B", 18)
    pdf.set_text_color(20, 42, 74)
    pdf.cell(0, 9, "КВИТАНЦИЯ", align="C", new_x="LMARGIN", new_y="NEXT")
    pdf.set_font("DejaVu", "", 11)
    pdf.cell(0, 6, "о получении денежных средств", align="C", new_x="LMARGIN", new_y="NEXT")
    pdf.ln(1)
    pdf.set_font("DejaVu", "", 10)
    pdf.set_text_color(0, 0, 0)
    number = receipt_number(data.payment_id, data.payment_date)
    pdf.cell(pdf.epw / 2, 6, f"№ {number}")
    pdf.cell(pdf.epw / 2, 6, format_receipt_date(data.payment_date), align="R", new_x="LMARGIN", new_y="NEXT")
    pdf.set_draw_color(20, 42, 74)
    pdf.set_line_width(0.3)
    y = pdf.get_y() + 1
    pdf.line(pdf.l_margin, y, pdf.w - pdf.r_margin, y)
    pdf.ln(3)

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
        _line(pdf, "Комментарий", data.comment[:300])
    pdf.ln(1)
    pdf.set_x(pdf.l_margin)
    pdf.set_font("DejaVu", "B", 12)
    pdf.cell(pdf.epw, 7, f"Сумма: {format_receipt_money(data.amount)}", new_x="LMARGIN", new_y="NEXT")
    pdf.set_font("DejaVu", "", 10)
    pdf.set_x(pdf.l_margin)
    pdf.multi_cell(pdf.epw, 5.6, amount_in_words(data.amount))

    stamp_y = pdf.get_y() + 4
    pdf.image(str(STAMP_PATH), x=pdf.l_margin, y=stamp_y, w=56)

    pdf.set_y(-24)
    pdf.set_font("DejaVu", "", 8)
    pdf.set_text_color(80, 80, 80)
    pdf.set_x(pdf.l_margin)
    pdf.multi_cell(
        pdf.epw,
        4,
        "Документ подтверждает получение денежных средств индивидуальным предпринимателем "
        "и не является фискальным кассовым чеком.",
    )
    return bytes(pdf.output())


def build_payment_receipt(payment, client) -> bytes:
    return build_receipt_pdf(receipt_data_from_payment(payment, client))
