"""Только SQLite в памяти и подменённая отправка. Не запускаем lifespan приложения."""

import json
from datetime import datetime, timedelta, timezone
from unittest.mock import Mock
from uuid import uuid4

import pytest
import requests
from fastapi import HTTPException
from pywebpush import WebPushException
from sqlalchemy import create_engine, select
from sqlalchemy.orm import Session

from app.api import push as api
from app.models import Base, ClientQuestionnaire, Organization, User
from app.models.enums import LeadStatus, UserRole
from app.models.push_subscription import PushDelivery, PushSubscription
from app.services import web_push as push

NOW = datetime.now(timezone.utc).replace(microsecond=0)
APPLE = "https://web.push.apple.com/secret-endpoint"
GOOGLE = "https://fcm.googleapis.com/fcm/send/second-phone"


@pytest.fixture
def send(monkeypatch):
    transport = Mock()
    monkeypatch.setattr(push, "webpush", transport)
    monkeypatch.setattr(push, "_now", lambda: NOW)
    monkeypatch.setattr(push.settings, "VAPID_PUBLIC_KEY", "public")
    monkeypatch.setattr(push.settings, "VAPID_PRIVATE_KEY", "private")
    return transport


def device(user_id, endpoint=APPLE):
    return PushSubscription(
        user_id=user_id, endpoint=endpoint, p256dh="old-key", auth="old-auth", created_at=NOW
    )


@pytest.fixture
def data(send):
    engine = create_engine("sqlite:///:memory:")
    Base.metadata.create_all(engine)
    with Session(engine, autoflush=False) as db:
        org = Organization(id=uuid4(), name="Тест")
        user = User(id=uuid4(), organization_id=org.id, role=UserRole.MANAGER,
                    full_name="Анна", password_hash="unused")
        lead = ClientQuestionnaire(
            organization_id=org.id, pool_intake=True, assigned_manager_id=user.id,
            pool_assigned_at=NOW, full_name="Персональное имя", notes="Закрытая заметка",
        )
        db.add_all([org, user, lead, device(user.id)])
        db.commit()
        yield db, user, lead
    engine.dispose()


def queue(db, user, lead):
    push.queue_lead_push(db, recipient_ids=[user.id], title=lead.full_name, body=lead.notes,
                         link="/leads", questionnaire_id=lead.id)


def rejected(status, reason="", delay=""):
    response = requests.Response()
    response.status_code = status
    response._content = json.dumps({"reason": reason}).encode()
    response.headers["Retry-After"] = delay
    return WebPushException("secret-endpoint", response=response)


def test_transactional_queue_and_safe_payload(data, send):
    db, user, lead = data
    queue(*data)
    db.flush()
    db.rollback()
    db.commit()
    assert not push.process_web_push(db)
    queue(*data)
    db.commit()
    send.assert_not_called()
    assert push.process_web_push(db)
    assert not push.process_web_push(db)
    args = send.call_args.kwargs
    assert 0 < args["ttl"] <= push.MAX_TTL
    assert lead.notes not in args["data"] and lead.full_name not in args["data"]
    assert json.loads(args["data"])["link"] == f"/leads?lead_id={lead.id}"
    assert db.scalar(select(PushDelivery)).state == "accepted"


@pytest.mark.parametrize("change", ["new_time", "transfer", "accepted", "closed", "converted",
                                    "deleted", "inactive", "logout", "archived", "attention", "not_pool"])
def test_stale_assignment_never_sent(data, send, change):
    db, user, lead = data
    queue(*data)
    db.commit()
    if change == "new_time":
        lead.pool_assigned_at = NOW + timedelta(seconds=1)
    elif change == "transfer":
        lead.assigned_manager_id = uuid4()
    elif change == "accepted":
        lead.pool_accepted_at = NOW
    elif change == "closed":
        lead.lead_status = LeadStatus.UNQUALIFIED
    elif change == "converted":
        lead.lead_status = LeadStatus.CONVERTED
    elif change == "deleted":
        db.delete(lead)
    elif change == "inactive":
        user.is_active = False
    elif change == "logout":
        api.push_unsubscribe(api.PushUnsubscribe(endpoint=APPLE), user, db)
    elif change == "archived":
        lead.archived_at = NOW
    elif change == "attention":
        lead.pool_needs_attention = True
    else:
        lead.pool_intake = False
    db.commit()
    assert push.process_web_push(db)
    send.assert_not_called()
    assert db.scalar(select(PushDelivery)).state == "cancelled"


@pytest.mark.parametrize("role", [UserRole.MANAGER, UserRole.HEAD_MANAGER, UserRole.OWNER])
def test_deadline_depends_on_role(data, send, monkeypatch, role):
    db, user, lead = data
    user.role = role
    lead.pool_assigned_at = NOW - timedelta(minutes=19)
    queue(*data)
    db.commit()
    monkeypatch.setattr(push, "_now", lambda: NOW + timedelta(minutes=1))
    assert push.process_web_push(db)
    assert send.call_count == int(role == UserRole.OWNER)
    if send.called:
        assert "20 минут" not in send.call_args.kwargs["data"]


@pytest.mark.parametrize("error", [requests.Timeout(), rejected(503), rejected(429, delay="12")])
def test_transient_retry_only_on_failed_phone(data, send, monkeypatch, error):
    db, user, lead = data
    db.add(device(user.id, GOOGLE))
    db.commit()
    queue(*data)
    db.commit()
    send.side_effect = [error, None, None]
    assert push.process_web_push(db)
    assert push.process_web_push(db)
    assert not push.process_web_push(db)
    job = db.scalar(select(PushDelivery).where(PushDelivery.state == "retry"))
    assert len(job.errors) == 1
    if isinstance(error, WebPushException) and error.response.status_code == 429:
        assert push.utc(job.next_attempt_at) == NOW + timedelta(seconds=12)
    monkeypatch.setattr(push, "_now", lambda: NOW + timedelta(seconds=15))
    assert push.process_web_push(db)
    assert not push.process_web_push(db)
    assert send.call_args_list[0].kwargs["subscription_info"] == send.call_args_list[2].kwargs["subscription_info"]
    status = api.push_status(api.PushStatusRequest(), user, db)
    assert len(status.errors) == 1 and len(status.devices) == 2
    assert all(d.state == "accepted" for d in status.devices)


def test_retry_rechecks_assignment_and_deadline(data, send, monkeypatch):
    db, user, lead = data
    lead.pool_assigned_at = NOW - timedelta(minutes=19, seconds=50)
    queue(*data)
    db.commit()
    send.side_effect = rejected(500)
    push.process_web_push(db)
    assert send.call_args.kwargs["ttl"] == 10
    lead.pool_accepted_at = NOW
    db.commit()
    monkeypatch.setattr(push, "_now", lambda: NOW + timedelta(seconds=6))
    assert push.process_web_push(db)
    assert send.call_count == 1


def test_no_retry_beyond_deadline(data, send):
    db, user, lead = data
    lead.pool_assigned_at = NOW - timedelta(minutes=19, seconds=59)
    queue(*data)
    db.commit()
    send.side_effect = rejected(503)
    push.process_web_push(db)
    assert db.scalar(select(PushDelivery)).next_attempt_at is None


def test_reclaim_after_crash_and_ignore_old_attempt(data, send, monkeypatch):
    db, user, lead = data
    queue(*data)
    db.commit()
    job = db.scalar(select(PushDelivery))
    job.state = "sending"
    job.attempts = 1
    job.next_attempt_at = NOW + timedelta(seconds=60)
    db.commit()
    assert not push.process_web_push(db)
    monkeypatch.setattr(push, "_now", lambda: NOW + timedelta(seconds=61))
    assert push.process_web_push(db)
    assert push._deliver(db, job.id, 1)
    assert send.call_count == 1
    assert db.scalar(select(PushDelivery)).attempts == 2


def test_old_subscription_survives_until_explicit_reconnect(data, send):
    db, user, _ = data
    current = api.PushStatusRequest(endpoint=APPLE, p256dh="old-key", auth="old-auth")
    assert not api.push_status(current, user, db).devices[0].reconnect
    current.p256dh = "replacement"
    assert api.push_status(current, user, db).devices[0].reconnect
    api.push_unsubscribe(api.PushUnsubscribe(endpoint=APPLE), user, db)
    api.push_subscribe(api.PushSubscribe(
        endpoint=APPLE, p256dh="replacement", auth="old-auth", vapid_key="public", device="iPhone",
    ), user, db)
    latest = api.push_status(current, user, db).devices[0]
    assert not latest.reconnect and latest.name == "iPhone"
    send.assert_not_called()


@pytest.mark.parametrize(("code", "reason", "disabled"), [
    (403, "BadJwtToken", False), (403, "VapidPkHashMismatch", True),
    (410, "Unregistered", True), (404, "NotFound", True),
])
def test_apple_errors_are_specific_and_private(data, send, code, reason, disabled):
    db, user, _ = data
    send.side_effect = rejected(code, reason)
    result = api.push_test(api.PushUnsubscribe(endpoint=APPLE), user, db)
    assert not result.sent and reason in result.errors[0] and str(code) in result.errors[0]
    status = api.push_status(api.PushStatusRequest(endpoint=APPLE), user, db)
    assert status.devices[0].reconnect is disabled
    assert status.devices[0].current and status.errors[0].message == result.errors[0]
    assert all(secret not in status.model_dump_json() for secret in ("secret-endpoint", "old-key", "old-auth"))
    other = User(id=uuid4())
    assert api.push_status(api.PushStatusRequest(endpoint=APPLE), other, db).errors == []
    assert not api.push_test(api.PushUnsubscribe(endpoint=APPLE), other, db).sent
    assert send.call_count == 1


def test_test_push_only_current_phone_and_opened_by_recipient(data, send):
    db, user, _ = data
    db.add(device(user.id, GOOGLE))
    db.commit()
    result = api.push_test(api.PushUnsubscribe(endpoint=GOOGLE), user, db)
    assert result.sent == 1 and send.call_count == 1
    assert send.call_args.kwargs["subscription_info"]["endpoint"] == GOOGLE
    job = db.scalar(select(PushDelivery))
    assert job.accepted_at and not job.opened_at
    api.push_opened(job.id, User(id=uuid4()), db)
    assert not job.opened_at
    api.push_opened(job.id, user, db)
    assert job.opened_at


def test_detect_changed_keys_and_prevent_silent_rebinding(data, send):
    db, user, _ = data
    row = db.scalar(select(PushSubscription))
    rotated = api.PushStatusRequest(endpoint=APPLE, p256dh="rotated", auth="rotated")
    device = api.push_status(rotated, user, db).devices[0]
    assert device.current and device.can_refresh and device.reconnect
    api.push_subscribe(api.PushSubscribe(endpoint=APPLE, p256dh="rotated", auth="rotated"), user, db)
    refreshed = api.push_status(rotated, user, db).devices[0]
    assert not refreshed.reconnect and not refreshed.can_refresh
    row.vapid_key = "old"
    db.commit()
    assert api.push_status(api.PushStatusRequest(endpoint=APPLE), user, db).devices[0].reconnect
    assert not api.push_status(rotated, user, db).devices[0].can_refresh
    assert not api.push_test(api.PushUnsubscribe(endpoint=APPLE), user, db).sent
    send.assert_not_called()
    with pytest.raises(HTTPException) as exc:
        api.push_subscribe(api.PushSubscribe(endpoint=APPLE, p256dh="key", auth="auth"), User(id=uuid4()), db)
    assert exc.value.status_code == 409


@pytest.mark.parametrize("endpoint", [
    "http://web.push.apple.com/path", "https://web.push.apple.com:8080/path",
    "https://web.push.apple.com.invalid/path", "https://user@web.push.apple.com/path",
    "https://example.org/path", "https://fcm.googleapis.com/not-push",
])
def test_unsupported_endpoints_rejected_including_legacy(data, send, endpoint):
    db, user, _ = data
    with pytest.raises(HTTPException) as exc:
        api.push_subscribe(api.PushSubscribe(endpoint=endpoint, p256dh="key", auth="auth"), user, db)
    assert exc.value.status_code == 422
    db.add(device(user.id, endpoint))
    db.commit()
    assert not api.push_test(api.PushUnsubscribe(endpoint=endpoint), user, db).sent
    send.assert_not_called()


@pytest.mark.parametrize("cancel", [True, False])
def test_visit_push_contains_only_time_and_link(data, send, monkeypatch, cancel):
    from app.core.time import LOCAL_TZ
    from app.services import appointment_reminders as reminders
    db, user, lead = data
    now = NOW.astimezone(LOCAL_TZ)
    monkeypatch.setattr(reminders, "local_now", lambda: now)
    start = now + timedelta(minutes=45)
    lead.appointment_at = start.date()
    lead.appointment_time = start.strftime("%H:%M")
    lead.appointment_note = "private-note"
    db.commit()
    reminders.sync_appointments(db)
    if cancel:
        lead.appointment_at = lead.appointment_time = None
        db.commit()
    assert push.process_web_push(db)
    if cancel:
        send.assert_not_called()
        return
    payload = json.loads(send.call_args.kwargs["data"])
    assert payload["link"] == f"/questionnaires/{lead.id}"
    assert payload["appointment_time"] == lead.appointment_time
    assert all(value not in str(payload) for value in (lead.full_name, lead.notes, lead.appointment_note))
