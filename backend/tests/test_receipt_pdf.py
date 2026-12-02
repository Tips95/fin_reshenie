from datetime import date
from decimal import Decimal
from types import SimpleNamespace
from uuid import UUID

import pytest

from app.services.green_api import GreenApiCredentials, send_file_message
from app.services.money_words import amount_in_words
from app.services.receipt_pdf import (
    SELLER_INN,
    ReceiptData,
    ReceiptNotAvailable,
    build_receipt_pdf,
    payment_basis,
    receipt_data_from_payment,
    receipt_number,
)

PAYMENT_ID = UUID("11111111-1111-1111-1111-111111111111")


def test_amount_in_words():
    assert amount_in_words(Decimal("20000")) == "Двадцать тысяч рублей 00 копеек"
    assert amount_in_words(Decimal("1")) == "Один рубль 00 копеек"
    assert amount_in_words(Decimal("2")) == "Два рубля 00 копеек"
    assert amount_in_words(Decimal("5")) == "Пять рублей 00 копеек"
    assert amount_in_words(Decimal("11")) == "Одиннадцать рублей 00 копеек"
    assert amount_in_words(Decimal("21")) == "Двадцать один рубль 00 копеек"
    assert amount_in_words(Decimal("1000")) == "Одна тысяча рублей 00 копеек"
    assert amount_in_words(Decimal("2100")) == "Две тысячи сто рублей 00 копеек"
    assert amount_in_words(Decimal("1000000")) == "Один миллион рублей 00 копеек"
    assert amount_in_words(Decimal("1500.05")) == "Одна тысяча пятьсот рублей 05 копеек"
    assert amount_in_words(Decimal("0")) == "Ноль рублей 00 копеек"


def test_receipt_pdf_uses_confirmed_inn_and_schedule_month():
    data = ReceiptData(
        payment_id=PAYMENT_ID,
        amount=Decimal("15000.00"),
        payment_date=date(2026, 12, 2),
        comment=None,
        payer_name="Иванов Иван",
        payer_phone="+7 928 000-00-00",
        contract_date=date(2026, 10, 1),
        schedule_month=3,
        schedule_due_date=date(2026, 12, 1),
    )

    assert SELLER_INN == "201602728482"
    assert receipt_number(PAYMENT_ID, date(2026, 12, 2)) == "КВ-20261202-111111"
    assert (
        payment_basis(data)
        == "Оплата услуг по договору от 01.10.2026, месяц 3, срок 01.12.2026"
    )

    content = build_receipt_pdf(data)
    assert content.startswith(b"%PDF")
    assert len(content) > 10_000


def test_refund_has_no_receipt():
    payment = SimpleNamespace(
        is_deleted=False,
        is_refund=True,
        payment_schedule=None,
        id=PAYMENT_ID,
        amount=Decimal("1"),
        payment_date=date(2026, 12, 2),
        comment=None,
    )
    client = SimpleNamespace(full_name="Иванов", phone="1", contract_date=None)
    with pytest.raises(ReceiptNotAvailable):
        receipt_data_from_payment(payment, client)


def test_send_file_uploads_pdf(monkeypatch):
    captured: dict = {}

    class FakeResponse:
        status_code = 200
        text = ""

        def json(self):
            return {"idMessage": "msg-1"}

    class FakeClient:
        def __init__(self, *args, **kwargs):
            pass

        def __enter__(self):
            return self

        def __exit__(self, *args):
            return False

        def post(self, url, data=None, files=None, json=None):
            captured["url"] = url
            captured["data"] = data
            captured["files"] = files
            return FakeResponse()

    monkeypatch.setattr("app.services.green_api.httpx.Client", FakeClient)
    result = send_file_message(
        "+7 928 111-22-33",
        b"%PDF",
        "receipt.pdf",
        caption="Квитанция",
        credentials=GreenApiCredentials(
            api_url="https://api.green-api.com",
            id_instance="123",
            api_token="token",
        ),
    )

    assert result.id_message == "msg-1"
    assert captured["url"].endswith("/waInstance123/sendFileByUpload/token")
    assert captured["data"]["chatId"] == "79281112233@c.us"
    assert captured["data"]["fileName"] == "receipt.pdf"
    assert captured["data"]["caption"] == "Квитанция"
    assert captured["files"]["file"][0] == "receipt.pdf"
    assert captured["files"]["file"][1] == b"%PDF"
