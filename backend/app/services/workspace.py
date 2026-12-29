"""Read-only office views. Do not run list endpoints that mutate queues or schedules."""

from datetime import date, datetime, timedelta, timezone

from sqlalchemy import and_, case, func, or_, select
from sqlalchemy.orm import Session

from app.core.time import LOCAL_TZ, local_today, to_local_date
from app.models.civil_case import CivilCase
from app.models.client import Client
from app.models.client_questionnaire import ClientQuestionnaire as Lead
from app.models.collection_event import CollectionEvent
from app.models.enums import (
    CivilCaseStage,
    ClientStatus,
    EngagementStage,
    LeadStatus,
    PaymentScheduleStatus,
    TaskStatus,
    UserRole,
)
from app.models.installment_plan import InstallmentPlan
from app.models.manager_task import ManagerTask
from app.models.payment_schedule import PaymentSchedule
from app.models.user import User
from app.models.workspace import ClientContractNumber
from app.services.access import CLIENT_OWNER_ROLES, apply_client_visibility_filter
from app.services.phone import normalize_phone
from app.services.procedure import folder_status
from app.services.questionnaires import _apply_questionnaire_visibility_filter

EDITORS = CLIENT_OWNER_ROLES | {UserRole.OWNER}
CLIENT_READERS = EDITORS | {UserRole.CALL_CENTER, UserRole.COLLECTOR}
LEAD_READERS = EDITORS | {UserRole.CALL_CENTER, UserRole.OPERATOR}
CIVIL_READERS = {UserRole.OWNER, UserRole.MANAGER, UserRole.EXECUTOR}


def visible_leads(stmt, user: User):
    # A linked archived/deleted client must not resurface as a lead.
    active_clients = select(Client.id).where(
        Client.organization_id == user.organization_id,
        Client.is_deleted.is_(False),
        Client.archived_at.is_(None),
    )
    return _apply_questionnaire_visibility_filter(stmt, user).where(
        Lead.organization_id == user.organization_id,
        Lead.archived_at.is_(None),
        or_(Lead.client_id.is_(None), Lead.client_id.in_(active_clients)),
    )


def search_lower(db: Session):
    # SQLite's built-in lower() is ASCII-only.
    lower = func.lower
    if db.get_bind().dialect.name == "sqlite":
        connection = db.connection().connection.driver_connection
        connection.create_function("workspace_lower", 1, lambda s: s.lower() if s else s)
        lower = func.workspace_lower
    return lower


def search(db: Session, user: User, term: str) -> list[dict]:
    lower = search_lower(db)

    needle = term.lower()
    digits = normalize_phone(term)
    results = []

    def collect(model, path, stmt):
        filters = [lower(model.full_name).contains(needle, autoescape=True)]
        if digits and not any(c.isalpha() for c in term):
            phone = model.phone
            for symbol in " +-().\u00a0":
                phone = func.replace(phone, symbol, "")
            filters.append(phone.contains(digits[-10:]))
        if model is Client:
            number = lower(ClientContractNumber.number)
            by_number = number.contains(needle, autoescape=True)
            filters.append(by_number)
            stmt = stmt.order_by(case((number == needle, 0), (by_number, 1), else_=2))
        stmt = stmt.where(or_(*filters)).order_by(model.full_name, model.id).limit(8)
        for row in db.execute(stmt):
            results.append({
                "href": f"/{path}/{row.id}",
                "kind": path,
                "full_name": row.full_name,
                "phone": row.phone,
                "contract_number": row.number if model is Client else None,
            })

    if user.role in CLIENT_READERS:
        stmt = select(Client.id, Client.full_name, Client.phone, ClientContractNumber.number).outerjoin(
            ClientContractNumber, ClientContractNumber.client_id == Client.id
        )
        collect(Client, "clients", apply_client_visibility_filter(stmt, user))
    if user.role in LEAD_READERS:
        collect(Lead, "questionnaires", visible_leads(select(Lead.id, Lead.full_name, Lead.phone), user))
    if user.role in CIVIL_READERS:
        stmt = select(CivilCase.id, CivilCase.full_name, CivilCase.phone).where(
            CivilCase.organization_id == user.organization_id
        )
        if user.role == UserRole.EXECUTOR:
            stmt = stmt.where(CivilCase.assigned_executor_id == user.id)
        collect(CivilCase, "civil-cases", stmt)
    return results


def as_local(value: datetime) -> datetime:
    if value.tzinfo is None:
        value = value.replace(tzinfo=timezone.utc)
    return value.astimezone(LOCAL_TZ)


def work_today(db: Session, user: User) -> list[dict]:
    if user.role == UserRole.OWNER:
        return []
    today = local_today()
    horizon = today + timedelta(days=7)
    items = []

    def add(row, action, due=None, path="clients"):
        items.append(dict(
            href=f"/{path}/{row.id}", full_name=row.full_name or "Без имени", action=action, due=due,
        ))

    if user.role in CLIENT_OWNER_ROLES and user.organization.feature_tasks:
        tasks = select(Client.id, Client.full_name, ManagerTask.title, ManagerTask.due_date).join(
            ManagerTask, ManagerTask.client_id == Client.id
        ).where(
            ManagerTask.organization_id == user.organization_id,
            ManagerTask.assigned_manager_id == user.id,
            ManagerTask.status == TaskStatus.OPEN,
            or_(ManagerTask.due_date.is_(None), ManagerTask.due_date <= horizon),
        ).order_by(ManagerTask.due_date.asc().nulls_last(), ManagerTask.id).limit(12)
        for row in db.execute(apply_client_visibility_filter(tasks, user)):
            add(row, row.title, row.due_date)

    if user.role in LEAD_READERS:
        leads = visible_leads(select(
            Lead.id, Lead.full_name, Lead.next_call_at, Lead.next_call_time, Lead.appointment_at,
            Lead.appointment_confirmed_at, Lead.pool_assigned_at, Lead.pool_accepted_at,
            Lead.followup_requested_at,
        ), user).where(
            Lead.lead_status != LeadStatus.UNQUALIFIED,
            or_(Lead.lead_status != LeadStatus.CONVERTED,
                and_(Lead.followup_requested_at.is_not(None), Lead.next_call_at.is_not(None),
                     or_(Lead.converted_at.is_(None), Lead.followup_requested_at > Lead.converted_at)))
            if user.role == UserRole.OPERATOR else Lead.lead_status != LeadStatus.CONVERTED,
            Lead.showed_at.is_(None), Lead.pool_needs_attention.is_(False),
        )
        if user.role in CLIENT_OWNER_ROLES:
            leads = leads.where(Lead.assigned_manager_id == user.id)
        elif user.role == UserRole.OPERATOR:
            leads = leads.where(or_(Lead.created_by_id == user.id, Lead.followup_by_id == user.id,
                                    Lead.followup_requested_at.is_not(None)))
        else:
            leads = leads.where(or_(Lead.created_by_id == user.id, Lead.followup_by_id == user.id))
        waiting = and_(Lead.pool_intake.is_(True), Lead.pool_assigned_at.is_not(None), Lead.pool_accepted_at.is_(None))
        due = case(
            (Lead.next_call_at.is_(None), Lead.appointment_at),
            (Lead.appointment_at < Lead.next_call_at, Lead.appointment_at),
            else_=Lead.next_call_at,
        )
        filters = [due <= horizon]
        if user.role in CLIENT_OWNER_ROLES:
            filters.append(waiting)
        if user.role == UserRole.OPERATOR:
            filters.append(and_(Lead.followup_requested_at.is_not(None),
                                Lead.next_call_at.is_(None), Lead.appointment_at.is_(None)))
        for row in db.execute(leads.where(or_(*filters)).order_by(
            waiting.desc(), due.asc().nulls_last(), Lead.id
        ).limit(24)):
            if row.pool_assigned_at and not row.pool_accepted_at and user.role in CLIENT_OWNER_ROLES:
                add(row, "Принять лид", to_local_date(row.pool_assigned_at), "questionnaires")
                continue
            if row.next_call_at and row.next_call_at <= horizon:
                label = f"Перезвонить в {row.next_call_time}" if row.next_call_time else "Перезвонить"
                add(row, label, row.next_call_at, "questionnaires")
            if row.appointment_at and row.appointment_at <= horizon:
                label = "Визит"
                if user.role == UserRole.OPERATOR and not row.appointment_confirmed_at:
                    label = "Подтвердить визит"
                add(row, label, row.appointment_at, "questionnaires")
            elif not row.next_call_at and not row.appointment_at and row.followup_requested_at and user.role == UserRole.OPERATOR:
                add(row, "Связаться по запросу", to_local_date(row.followup_requested_at), "questionnaires")

    if user.role == UserRole.COLLECTOR:
        # Promises are personal to the employee who took the current promise.
        author = select(CollectionEvent.author_id).where(
            CollectionEvent.payment_schedule_id == PaymentSchedule.id,
            CollectionEvent.client_id == Client.id,
            CollectionEvent.promised_pay_date == PaymentSchedule.promised_pay_date,
        ).order_by(CollectionEvent.created_at.desc(), CollectionEvent.id.desc()).limit(1).scalar_subquery()
        promises = select(Client.id, Client.full_name, PaymentSchedule.promised_pay_date).join(
            InstallmentPlan, InstallmentPlan.client_id == Client.id
        ).join(PaymentSchedule, PaymentSchedule.installment_plan_id == InstallmentPlan.id).where(
            InstallmentPlan.is_current(),
            Client.status.notin_([ClientStatus.COMPLETED, ClientStatus.CANCELLED]),
            PaymentSchedule.promised_pay_date <= horizon,
            PaymentSchedule.status != PaymentScheduleStatus.PAID,
            PaymentSchedule.paid_amount < PaymentSchedule.planned_amount,
            or_(
                PaymentSchedule.promised_amount.is_(None),
                PaymentSchedule.promise_paid_baseline.is_(None),
                PaymentSchedule.paid_amount - PaymentSchedule.promise_paid_baseline < PaymentSchedule.promised_amount,
            ),
            PaymentSchedule.overdue_waived.is_(False),
            author == user.id,
        ).order_by(PaymentSchedule.promised_pay_date, PaymentSchedule.id).limit(12)
        for row in db.execute(apply_client_visibility_filter(promises, user)):
            add(row, "Проверить обещанную оплату", row.promised_pay_date)

    if user.role == UserRole.CALL_CENTER and user.organization.feature_document_collection:
        documents = select(Client.id, Client.full_name, Client.folder_status, Client.folder_check_on).where(
            or_(folder_status().in_(("collecting", "problem")),
                and_(Client.folder_status.is_(None), Client.engagement_stage == EngagementStage.DOCUMENT_COLLECTION)),
            or_(Client.folder_check_on.is_(None), Client.folder_check_on <= horizon),
            Client.status == ClientStatus.ACTIVE,
        ).order_by(Client.folder_check_on.asc().nulls_last(), Client.folder_status.desc().nulls_last(),
                   Client.created_at.desc()).limit(12)
        for row in db.execute(apply_client_visibility_filter(documents, user)):
            add(row, "Проверить проблему по папке" if row.folder_status == "problem" else "Сбор документов",
                row.folder_check_on)

    if user.role in CIVIL_READERS:
        cases = select(CivilCase.id, CivilCase.full_name).where(
            CivilCase.organization_id == user.organization_id,
            CivilCase.assigned_executor_id == user.id,
            CivilCase.stage != CivilCaseStage.COMPLETED,
        ).order_by(CivilCase.updated_at, CivilCase.id).limit(12)
        for row in db.execute(cases):
            add(row, "Гражданское дело", path="civil-cases")

    items.sort(key=lambda item: (item["due"] or date.max, item["full_name"]))
    return items[:12]
