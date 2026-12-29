"""The paid deposit controls access. A sent request lives until acknowledged."""
from datetime import datetime, timezone
from uuid import UUID, uuid4

from fastapi import HTTPException
from sqlalchemy import and_, func, or_, select, update
from sqlalchemy.orm import Session, aliased

from app.models.bankruptcy import BankruptcyRecognition, BankruptcyRequest as Request
from app.models.client import Client
from app.models.client_mandatory_payment import ClientMandatoryPayment as Payment
from app.models.enums import AuditAction, ClientStatus, EngagementStage, MandatoryPaymentType, ProcedureStage, UserRole
from app.models.notification import Notification
from app.models.user import User
from app.models.workspace import ClientContractNumber as Contract
from app.schemas.bankruptcy import BankruptcyPage, DocumentRequest, PendingRequest, RecognitionResult
from app.services.audit import log_audit
from app.services.installment_schedule import lock_finances
from app.services.procedure import recognized
from app.services.workspace import search_lower


MANAGER_ROLES = (UserRole.MANAGER, UserRole.HEAD_MANAGER, UserRole.OWNER)


def contact_clients(user: User):
    """Completing the case does not confirm an outstanding client call."""
    return (
        Client.organization_id == user.organization_id,
        Client.is_deleted.is_(False),
        Client.archived_at.is_(None),
        Client.engagement_stage == EngagementStage.BANKRUPTCY,
        Client.status != ClientStatus.CANCELLED,
    )


def _working_clients(user: User):
    return (
        *contact_clients(user),
        Client.status != ClientStatus.COMPLETED,
        Client.procedure_stage != ProcedureStage.COMPLETED,
    )


def _cabinet(user: User):
    return select(Client.id, Client.full_name).join(Payment, Payment.client_id == Client.id).where(
        *_working_clients(user),
        Payment.payment_type == MandatoryPaymentType.DEPOSIT,
        Payment.fully_paid,
    )


def _notify_manager(db: Session, actor: User, client: Client, event: BankruptcyRecognition) -> bool:
    if event.client_notified_at or (event.notified_manager_id and event.notified_manager_id == client.assigned_manager_id):
        return True
    if event.notified_manager_id:
        # A previous assignee must no longer see an actionable instruction or a client link.
        db.execute(update(Notification).where(
            Notification.organization_id == client.organization_id,
            Notification.recipient_id == event.notified_manager_id,
            Notification.kind == "bankruptcy_recognized", Notification.link == f"/clients/{client.id}",
        ).values(kind="bankruptcy_reassigned", title="Поручение снято", link=None,
                 body="Ответственный за клиента изменился.", read_at=datetime.now(timezone.utc)))
        log_audit(db, user=actor, entity_type="bankruptcy", entity_id=client.id, action=AuditAction.UPDATE,
                  field_name="bankruptcy_contact_reassigned", new_value=client.full_name)
        event.notified_manager_id = None
        event.contact_id = None
    manager = db.scalar(select(User).where(
        User.id == client.assigned_manager_id,
        User.organization_id == client.organization_id,
        User.is_active.is_(True), User.deleted_at.is_(None),
    ))
    # UserRoleType normalizes both historic uppercase and current lowercase roles.
    if not manager or manager.role not in MANAGER_ROLES:
        return False
    event.notified_manager_id = manager.id
    event.contact_id = uuid4()
    db.add(Notification(
        organization_id=client.organization_id, recipient_id=manager.id, actor_id=event.actor_id,
        kind="bankruptcy_recognized", title="Ваш клиент признан банкротом",
        body=f"{client.full_name}. Поздравьте клиента и напомните, что нужно прекратить любые переводы денежных средств на карту.",
        link=f"/clients/{client.id}",
    ))
    log_audit(db, user=actor, entity_type="bankruptcy", entity_id=client.id, action=AuditAction.CREATE,
              field_name="bankruptcy_manager_notice", new_value=f"{client.full_name} · {manager.full_name}")
    return True


def deliver_pending_notices(db: Session, actor: User, manager: User) -> None:
    if not manager.is_active or manager.role not in MANAGER_ROLES:
        return
    db.flush()
    stmt = (
        select(Client, BankruptcyRecognition)
        .join(BankruptcyRecognition, BankruptcyRecognition.client_id == Client.id)
        .where(*contact_clients(actor), Client.assigned_manager_id == manager.id,
               BankruptcyRecognition.notified_manager_id.is_(None))
        .order_by(Client.id).with_for_update()
    )
    for client, event in db.execute(stmt):
        _notify_manager(db, actor, client, event)


def _reverse_recognition(db: Session, actor: User, client: Client, source: str) -> None:
    # Withdraw the instruction if a mistaken mark/payment has been corrected.
    event = db.get(BankruptcyRecognition, client.id)
    if event:
        if event.notified_manager_id:
            db.execute(update(Notification).where(
                Notification.organization_id == client.organization_id,
                Notification.recipient_id == event.notified_manager_id,
                Notification.kind == "bankruptcy_recognized", Notification.link == f"/clients/{client.id}",
            ).values(kind="bankruptcy_reversed", title="Отметка о признании отменена",
                     body=f"{client.full_name}. Предыдущее поручение отменено. Уточните статус дела у руководителя.",
                     read_at=None, created_at=datetime.now(timezone.utc), actor_id=actor.id))
        db.delete(event)
    log_audit(db, user=actor, entity_type="bankruptcy", entity_id=client.id, action=AuditAction.UPDATE,
              field_name="bankruptcy_reversed", new_value=f"{client.full_name} · {source}")


def _record_recognition(db: Session, actor: User, client: Client, source: str) -> bool:
    # All writers hold the same client lock as the payment routes. One notice per client.
    event = db.get(BankruptcyRecognition, client.id)
    if event is None:
        event = BankruptcyRecognition(client_id=client.id, actor_id=actor.id)
        db.add(event)
    log_audit(db, user=actor, entity_type="bankruptcy", entity_id=client.id, action=AuditAction.UPDATE,
              field_name="bankruptcy_recognized", new_value=f"{client.full_name} · {source}")
    sent = _notify_manager(db, actor, client, event)
    if not sent:
        log_audit(db, user=actor, entity_type="bankruptcy", entity_id=client.id, action=AuditAction.UPDATE,
                  field_name="bankruptcy_notice_pending", new_value=f"{client.full_name} · Нет активного менеджера")
    return sent


def is_recognized(db: Session, client_id: UUID) -> bool:
    return bool(db.scalar(select(recognized()).select_from(Client).where(Client.id == client_id)))


def on_client_change(db: Session, actor: User, client: Client, *, was_recognized: bool) -> None:
    """Owner's manual stage change or assignment of a manager to a previously unassigned case."""
    db.flush()
    current = db.scalar(select(recognized()).select_from(Client).where(Client.id == client.id, *contact_clients(actor)))
    if current is None:
        return
    event = db.get(BankruptcyRecognition, client.id)
    if client.procedure_stage == ProcedureStage.COMPLETED or client.status == ClientStatus.COMPLETED:
        if event:
            _notify_manager(db, actor, client, event)
    elif not current:
        if was_recognized or event:
            _reverse_recognition(db, actor, client, "Изменён этап в карточке")
    elif event:
        _notify_manager(db, actor, client, event)
    elif not was_recognized:
        _record_recognition(db, actor, client, "Ручная отметка в карточке")


def on_payment_change(db: Session, user: User, payment: Payment, was_paid: bool) -> None:
    if was_paid == payment.fully_paid:
        return
    if payment.payment_type == MandatoryPaymentType.FINANCIAL_MANAGEMENT:
        client = db.scalar(select(Client).where(Client.id == payment.client_id, *_working_clients(user)))
        if client and client.procedure_stage != ProcedureStage.FINANCIAL_MANAGEMENT:
            if payment.fully_paid:
                _record_recognition(db, user, client, "Полная оплата финансового управления")
            else:
                _reverse_recognition(db, user, client, "Исправлена оплата финансового управления")
        return
    if payment.payment_type != MandatoryPaymentType.DEPOSIT:
        return
    name = db.scalar(select(Client.full_name).where(*_working_clients(user), Client.id == payment.client_id))
    if name:
        change = ("Депозит оплачен, клиент передан исполнителям" if payment.fully_paid else
                  "Оплата депозита отменена или неполная, клиент снят с исполнения")
        log_audit(db, user=user, entity_type="bankruptcy", entity_id=payment.client_id,
                  action=AuditAction.UPDATE, field_name="bankruptcy_handoff", new_value=f"{name} · {change}")


def list_clients(db: Session, user: User, q: str, pending_only: bool, offset: int, limit: int,
                 recognized_only: bool | None = None) -> BankruptcyPage:
    counts = (
        select(Request.client_id, func.count().label("total"),
               func.count().filter(Request.accepted_at.is_(None)).label("pending"))
        .join(Client, Client.id == Request.client_id)
        .where(Client.organization_id == user.organization_id)
        .group_by(Request.client_id).subquery()
    )
    stmt = (
        _cabinet(user).outerjoin(Contract, Contract.client_id == Client.id)
        .outerjoin(BankruptcyRecognition, BankruptcyRecognition.client_id == Client.id)
        .outerjoin(counts, counts.c.client_id == Client.id)
        .add_columns(Contract.number.label("contract_number"), Client.contract_date,
                     Payment.paid_date.label("deposit_date"),
                     recognized().label("recognized"),
                     and_(BankruptcyRecognition.client_id.is_not(None),
                          BankruptcyRecognition.notified_manager_id.is_(None)).label("manager_notice_pending"),
                     func.coalesce(counts.c.total, 0).label("total_requests"),
                     func.coalesce(counts.c.pending, 0).label("pending_requests"))
    )
    if term := q.strip().lower():
        lower = search_lower(db)
        stmt = stmt.where(or_(lower(Client.full_name).contains(term, autoescape=True),
                              lower(Contract.number).contains(term, autoescape=True)))
    if pending_only:
        stmt = stmt.where(counts.c.pending > 0)
    if recognized_only is not None:
        stmt = stmt.where(recognized() if recognized_only else ~recognized())
    total = db.scalar(select(func.count()).select_from(stmt.subquery()))
    stmt = stmt.order_by(Payment.paid_date.desc().nulls_last(), Payment.updated_at.desc(), Client.id)
    return BankruptcyPage(total=total, items=db.execute(stmt.offset(offset).limit(limit)).mappings().all())


def _requests(user: User):
    recipient = aliased(User)
    return (
        select(Request.id, Request.comment, Request.created_at, Request.accepted_at,
               User.full_name.label("author"), recipient.full_name.label("accepted_by"))
        .join(Client, Client.id == Request.client_id)
        .join(User, User.id == Request.author_id)
        .outerjoin(recipient, recipient.id == Request.accepted_by_id)
        .where(Client.organization_id == user.organization_id)
    )


def history(db: Session, user: User, client_id: UUID) -> list[DocumentRequest]:
    if not db.scalar(_cabinet(user).where(Client.id == client_id)):
        raise HTTPException(404, "Клиент больше не доступен в кабинете")
    stmt = _requests(user).where(Request.client_id == client_id).order_by(Request.created_at.desc(), Request.id)
    return [DocumentRequest.model_validate(row) for row in db.execute(stmt).mappings()]


def _lock_case(db: Session, user: User, client_id: UUID) -> Client:
    # Check scope before taking a lock. Recheck after any concurrent deposit correction.
    if not db.scalar(_cabinet(user).where(Client.id == client_id)):
        raise HTTPException(404, "Клиент больше не доступен в кабинете")
    client = lock_finances(db, client_id)
    if not db.scalar(_cabinet(user).where(Client.id == client_id)):
        raise HTTPException(409, "Клиент больше не доступен в кабинете")
    return client


def recognize(db: Session, user: User, client_id: UUID) -> RecognitionResult:
    client = _lock_case(db, user, client_id)
    if is_recognized(db, client_id):
        return RecognitionResult(changed=False)
    client.procedure_stage = ProcedureStage.FINANCIAL_MANAGEMENT
    sent = _record_recognition(db, user, client, "Отметка исполнителя")
    db.commit()
    return RecognitionResult(changed=True, manager_notified=sent)


def send_request(db: Session, user: User, client_id: UUID, comment: str) -> DocumentRequest:
    client = _lock_case(db, user, client_id)
    request = Request(client_id=client.id, author_id=user.id, comment=comment)
    db.add(request)
    db.flush()
    log_audit(db, user=user, entity_type="bankruptcy", entity_id=client.id, action=AuditAction.CREATE,
              field_name="bankruptcy_documents",
              new_value=f"{client.full_name} · №{request.id.hex[:8]} · {comment}")
    result = DocumentRequest(id=request.id, comment=comment, author=user.full_name,
                             created_at=request.created_at, accepted_at=None, accepted_by=None)
    db.commit()
    return result


def next_pending(db: Session, user: User) -> PendingRequest | None:
    # Never dismiss an outstanding request on a payment correction or an archive operation.
    stmt = (
        _requests(user).outerjoin(Contract, Contract.client_id == Client.id)
        .add_columns(Client.full_name, Client.contract_date, Contract.number.label("contract_number"),
                     func.count().over().label("total_pending"))
        .where(Request.accepted_at.is_(None))
        .order_by(Request.created_at, Request.id).limit(1)
    )
    row = db.execute(stmt).mappings().first()
    return PendingRequest.model_validate(row) if row else None


def accept_request(db: Session, user: User, request_id: UUID) -> None:
    # A conditional update makes two tabs or two employees produce just one receipt.
    stmt = (
        update(Request).where(
            Request.id == request_id, Request.accepted_at.is_(None),
            Request.client_id.in_(select(Client.id).where(Client.organization_id == user.organization_id)),
        )
        .values(accepted_at=datetime.now(timezone.utc), accepted_by_id=user.id)
        .execution_options(synchronize_session=False)
    )
    changed = db.execute(stmt).rowcount
    row = db.execute(
        select(Client.id, Client.full_name, Request.comment).join(Request, Request.client_id == Client.id)
        .where(Request.id == request_id, Client.organization_id == user.organization_id)
    ).first()
    if not row:
        raise HTTPException(404, "Запрос не найден")
    if changed:
        log_audit(db, user=user, entity_type="bankruptcy", entity_id=row.id, action=AuditAction.UPDATE,
                  field_name="bankruptcy_accepted",
                  new_value=f"{row.full_name} · №{request_id.hex[:8]} · {row.comment}")
    db.commit()
