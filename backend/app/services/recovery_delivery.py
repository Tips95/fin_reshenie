"""Доставка кода только через каналы, заданные на сервере."""

import re
import smtplib
import ssl
from email.message import EmailMessage

from app.core.config import settings
from app.schemas.auth import PasswordResetChannel
from app.services.green_api import GreenApiCredentials, credentials_from_env, send_text_message


def _whatsapp() -> GreenApiCredentials | None:
    # Настройки рассылок из карточки организации могут менять сотрудники.
    credentials = credentials_from_env()
    if credentials and re.fullmatch(
        r"https://(?:[a-z0-9-]+\.)*api\.(?:green-api\.com|greenapi\.com|greenapi\.ru)/?",
        credentials.api_url, re.IGNORECASE,
    ):
        return credentials
    return None


def channel_for(login: str) -> PasswordResetChannel | None:
    """Выбор зависит только от ввода и конфигурации, без поиска сотрудника."""
    mail = all((settings.SMTP_HOST, settings.SMTP_USER, settings.SMTP_PASSWORD))
    if mail and "@" in login:
        return PasswordResetChannel(channel="email")
    if _whatsapp():
        return PasswordResetChannel(channel="whatsapp")
    if mail:
        return PasswordResetChannel(channel="email")
    return None


def _send_email(recipient: str, text: str) -> None:
    message = EmailMessage()
    message["From"] = settings.SMTP_FROM or settings.SMTP_USER
    message["To"] = recipient
    message["Subject"] = "Восстановление пароля · Правовой центр Решение"
    message.set_content(text)
    context = ssl.create_default_context()
    host, port = settings.SMTP_HOST, settings.SMTP_PORT
    server = (smtplib.SMTP_SSL(host, port, timeout=10, context=context)
              if port == 465 else smtplib.SMTP(host, port, timeout=10))
    with server:
        if port != 465:
            server.starttls(context=context)
        server.login(settings.SMTP_USER, settings.SMTP_PASSWORD)
        server.send_message(message, to_addrs=[recipient])


def deliver_code(channel: PasswordResetChannel, recipient: str, code: str) -> None:
    text = f"Правовой центр Решение\nКод для смены пароля на 15 минут\n{code}\n"
    # Публичный адрес не берём из заголовков запроса. Фрагмент не попадёт в HTTP-логи.
    origin = settings.PASSWORD_RESET_PUBLIC_URL.strip().rstrip("/")
    if re.fullmatch(r"https://[a-zA-Z0-9.-]+(?::\d{1,5})?", origin):
        text += f"\nЗадать новый пароль\n{origin}/login#reset={code}\n"
    text += "\nНикому не передавайте код. Если вы не запрашивали смену пароля, проигнорируйте сообщение."
    if channel.channel == "email":
        _send_email(recipient, text)
    else:
        credentials = _whatsapp()
        if credentials is None:
            raise RuntimeError("WhatsApp не настроен")
        send_text_message(recipient, text, credentials=credentials, timeout=10)
