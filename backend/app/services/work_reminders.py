"""Personal in-app reminders. A deadline has one identity across polls and devices."""
from datetime import datetime, timezone
from uuid import NAMESPACE_URL, uuid5

from sqlalchemy import and_, or_, select, update
from sqlalchemy.dialects.postgresql import insert as pg_insert
from sqlalchemy.dialects.sqlite import insert as sqlite_insert
from sqlalchemy.orm import Session

from app.core.time import local_now
from app.models.civil_case import CivilCase
from app.models.client import Client
from app.models.client_questionnaire import ClientQuestionnaire as Lead
from app.models.enums import CivilCaseStage, ClientStatus, LeadStatus, TaskStatus, UserRole
from app.models.manager_task import ManagerTask
from app.models.notification import Notification
from app.models.user import User
from app.services.access import apply_client_visibility_filter
from app.services.funnel import sync_manager_tasks_if_needed
from app.services.procedure import folder_status
from app.services.workspace import visible_leads

KINDS = ("due_call", "missed_visit", "work_task", "folder_check", "case_assigned")
MANAGERS = {UserRole.MANAGER, UserRole.HEAD_MANAGER}


def sync_work_reminders(db: Session, user: User) -> None:
    now = local_now()
    today = now.date()
    org = user.organization_id
    reminders = {}

    def add(kind, key, title, body, link, lead_id=None):
        uid = uuid5(NAMESPACE_URL, f"work/{org}/{user.id}/{kind}/{key}")
        reminders[uid] = dict(id=uid, organization_id=org, recipient_id=user.id,
                              kind=kind, title=title[:255], body=body, link=link,
                              questionnaire_id=lead_id, created_at=now.astimezone(timezone.utc))

    if user.role in MANAGERS | {UserRole.OPERATOR}:
        operator = user.role == UserRole.OPERATOR
        call_due = or_(Lead.next_call_at < today, and_(
            Lead.next_call_at == today,
            or_(Lead.next_call_time.is_(None), Lead.next_call_time <= now.strftime("%H:%M")),
        ))
        missed = and_(Lead.appointment_at < today, Lead.lead_status != LeadStatus.CONVERTED,
                      Lead.next_call_at.is_(None))
        stmt = visible_leads(select(
            Lead.id, Lead.full_name, Lead.phone, Lead.appointment_at, Lead.next_call_at,
            Lead.next_call_time, Lead.followup_requested_at,
        ), user).where(
            Lead.showed_at.is_(None), Lead.lead_status != LeadStatus.UNQUALIFIED,
            Lead.pool_needs_attention.is_(False),
            or_(Lead.pool_intake.is_(False), Lead.pool_accepted_at.is_not(None)),
        )
        if operator:
            mine = or_(Lead.created_by_id == user.id, Lead.followup_by_id == user.id, Lead.desk_owner_id == user.id,
                       Lead.followup_requested_at.is_not(None))
            stmt = stmt.where(or_(missed, and_(call_due, mine)),
                              or_(Lead.lead_status != LeadStatus.CONVERTED,
                                  and_(Lead.followup_requested_at.is_not(None),
                                       or_(Lead.converted_at.is_(None), Lead.followup_requested_at > Lead.converted_at))))
        else:
            stmt = stmt.where(Lead.assigned_manager_id == user.id, Lead.lead_status != LeadStatus.CONVERTED,
                              or_(missed, and_(call_due, Lead.followup_requested_at.is_(None))))
        for row in db.execute(stmt):
            name = row.full_name or row.phone
            link = f"/questionnaires/{row.id}"
            if operator:
                tab = "followup" if row.followup_requested_at else "lead"
                link = f"/questionnaires?{tab}={row.id}"
            if row.next_call_at:
                when = f"{row.next_call_at:%d.%m} {row.next_call_time or ''}".strip()
                add("due_call", f"{row.id}/{row.next_call_at}/{row.next_call_time}",
                    f"Перезвонить · {name}", f"Запланировано на {when} МСК", link, row.id)
            else:
                add("missed_visit", f"{row.id}/{row.appointment_at}", f"Проверить явку · {name}",
                    f"Визит за {row.appointment_at:%d.%m} не отмечен. Уточните результат встречи.", link, row.id)

    if user.role in MANAGERS | {UserRole.OWNER} and user.organization.feature_tasks:
        sync_manager_tasks_if_needed(db, user)
        task = ManagerTask
        target = task.assigned_manager_id == user.id
        if user.role in {UserRole.OWNER, UserRole.HEAD_MANAGER}:
            target = or_(target, task.assigned_manager_id.is_(None))
        stmt = select(task.id, task.title, task.due_date, Client.full_name).join(
            Client, Client.id == task.client_id
        ).where(task.organization_id == org, task.status == TaskStatus.OPEN, target)
        for row in db.execute(apply_client_visibility_filter(stmt, user)):
            late = row.due_date and row.due_date < today
            due = row.due_date == today
            phase = "Просрочено" if late else "Сегодня" if due else "Новая задача"
            when = f" · срок {row.due_date:%d.%m.%Y}" if row.due_date else ""
            add("work_task", f"{row.id}/{row.due_date}/{phase}", f"{phase} · {row.title}",
                f"{row.full_name}{when}", f"/tasks#task-{row.id}")

    if user.role == UserRole.CALL_CENTER and user.organization.feature_document_collection:
        stmt = select(Client.id, Client.full_name, Client.folder_status, Client.folder_check_on,
                      Client.folder_note).where(
            Client.status == ClientStatus.ACTIVE, folder_status().in_(("collecting", "problem")),
            or_(Client.folder_check_on <= today, Client.folder_status == "problem"),
        )
        for row in db.execute(apply_client_visibility_filter(stmt, user)):
            due = bool(row.folder_check_on and row.folder_check_on <= today)
            title = "Проверить папку" if due else "Проблемная папка"
            add("folder_check", f"{row.id}/{row.folder_status}/{row.folder_check_on}/{due}",
                f"{title} · {row.full_name}", (row.folder_note or "Проверьте документы")[:200],
                f"/clients/{row.id}")

    if user.role in {UserRole.EXECUTOR, UserRole.MANAGER, UserRole.OWNER}:
        cases = select(CivilCase.id, CivilCase.full_name, CivilCase.stage).where(
            CivilCase.organization_id == org, CivilCase.assigned_executor_id == user.id,
            CivilCase.stage != CivilCaseStage.COMPLETED,
        )
        for row in db.execute(cases):
            add("case_assigned", f"{row.id}/{row.stage.value}", f"Гражданское дело · {row.full_name}",
                "Проверьте следующий этап по вашему делу.", f"/civil-cases/{row.id}")

    # Keep read receipts. Closed and rescheduled tasks stop contributing to the badge.
    previous = set(db.scalars(select(Notification.id).where(
        Notification.recipient_id == user.id, Notification.organization_id == org,
        Notification.kind.in_(KINDS), Notification.read_at.is_(None),
    )))
    stale = previous - reminders.keys()
    if stale:
        db.execute(update(Notification).where(Notification.id.in_(stale)).values(read_at=now.astimezone(timezone.utc)))
    candidates = reminders.keys() - previous
    rows = []
    if candidates:
        existing = set(db.scalars(select(Notification.id).where(Notification.id.in_(candidates))))
        rows = [values for uid, values in reminders.items() if uid in candidates and uid not in existing]
        if rows:
            insert = sqlite_insert if db.get_bind().dialect.name == "sqlite" else pg_insert
            db.execute(insert(Notification.__table__).on_conflict_do_nothing(index_elements=["id"]), rows)
    if stale or rows:
        db.commit()
