from datetime import date
from decimal import Decimal
from uuid import UUID

from fastapi import HTTPException, status
from sqlalchemy import select
from sqlalchemy.orm import Session

from app.models.client import Client
from app.models.client_questionnaire import ClientQuestionnaire
from app.models.document_collection import (
    DOCUMENT_COLLECTION_FEE,
    DOCUMENT_COLLECTION_MANAGER_COMMISSION,
    DOCUMENT_COLLECTION_NOTARY_FEE,
    DOCUMENT_COLLECTION_TOTAL,
    DocumentCollection,
)
from app.models.enums import DocumentCollectionStatus, EngagementStage, ProcedureStage, UserRole
from app.models.installment_plan import InstallmentPlan
from app.models.user import User
from app.schemas.document_collection import (
    DocumentCollectionResponse,
    ManagerCommissionItem,
    ManagerCommissionsOverview,
)
from app.services.agent_ranking import sync_agent_ranking_for_client
from app.services.mandatory_payments import create_default_mandatory_payments
from app.services.notifications import notify


def create_document_collection(db: Session, client_id: UUID) -> DocumentCollection:
    item = DocumentCollection(
        client_id=client_id,
        total_amount=DOCUMENT_COLLECTION_TOTAL,
        collection_fee=DOCUMENT_COLLECTION_FEE,
        notary_fee=DOCUMENT_COLLECTION_NOTARY_FEE,
        manager_commission=DOCUMENT_COLLECTION_MANAGER_COMMISSION,
        status=DocumentCollectionStatus.PENDING,
    )
    db.add(item)
    db.flush()
    return item


def get_document_collection(db: Session, client_id: UUID) -> DocumentCollection | None:
    return db.scalar(select(DocumentCollection).where(DocumentCollection.client_id == client_id))


def document_collections_by_client(
    db: Session,
    client_ids: list[UUID],
) -> dict[UUID, DocumentCollection]:
    if not client_ids:
        return {}
    rows = db.scalars(
        select(DocumentCollection).where(DocumentCollection.client_id.in_(client_ids))
    )
    return {item.client_id: item for item in rows}


def ensure_document_collection(db: Session, client: Client) -> DocumentCollection:
    item = get_document_collection(db, client.id)
    if item is None:
        if client.engagement_stage != EngagementStage.DOCUMENT_COLLECTION:
            raise HTTPException(
                status_code=status.HTTP_404_NOT_FOUND,
                detail="Сбор документов для клиента не найден",
            )
        item = create_document_collection(db, client.id)
    return item


def update_document_collection_amounts(
    db: Session,
    client: Client,
    *,
    collection_fee: Decimal,
    notary_fee: Decimal,
    manager_commission: Decimal,
    actor_role: UserRole = UserRole.OWNER,
    paid_date: date | None = None,
) -> DocumentCollection:
    item = ensure_document_collection(db, client)
    if actor_role != UserRole.OWNER and client.engagement_stage != EngagementStage.DOCUMENT_COLLECTION:
        raise HTTPException(
            status_code=status.HTTP_422_UNPROCESSABLE_ENTITY,
            detail="После перевода на банкротство суммы сбора может менять только руководитель",
        )

    total = collection_fee + notary_fee + manager_commission
    if total <= Decimal("0.00"):
        raise HTTPException(
            status_code=status.HTTP_422_UNPROCESSABLE_ENTITY,
            detail="Сумма сбора должна быть больше нуля",
        )

    item.collection_fee = collection_fee
    item.notary_fee = notary_fee
    item.manager_commission = manager_commission
    item.total_amount = total

    if paid_date is not None:
        if item.status != DocumentCollectionStatus.PAID:
            raise HTTPException(
                status_code=status.HTTP_422_UNPROCESSABLE_ENTITY,
                detail="Дату оплаты можно менять только после фиксации",
            )
        if actor_role != UserRole.OWNER and client.engagement_stage != EngagementStage.DOCUMENT_COLLECTION:
            raise HTTPException(
                status_code=status.HTTP_422_UNPROCESSABLE_ENTITY,
                detail="После перевода на банкротство дату оплаты может менять только руководитель",
            )
        item.paid_date = paid_date

    return item


def unrecord_document_collection_payment(db: Session, client: Client) -> DocumentCollection:
    if client.engagement_stage != EngagementStage.DOCUMENT_COLLECTION:
        raise HTTPException(
            status_code=status.HTTP_422_UNPROCESSABLE_ENTITY,
            detail="Нельзя снять оплату после перевода на банкротство",
        )

    item = ensure_document_collection(db, client)
    if item.status != DocumentCollectionStatus.PAID:
        raise HTTPException(
            status_code=status.HTTP_422_UNPROCESSABLE_ENTITY,
            detail="Оплата сбора ещё не зафиксирована",
        )

    item.status = DocumentCollectionStatus.PENDING
    item.paid_date = None
    item.payment_method = "unknown"
    return item


def record_document_collection_payment(
    db: Session,
    client: Client,
    *,
    payment_date: date,
    payment_method: str = "unknown",
) -> DocumentCollection:
    if client.engagement_stage != EngagementStage.DOCUMENT_COLLECTION:
        raise HTTPException(
            status_code=status.HTTP_422_UNPROCESSABLE_ENTITY,
            detail="Клиент уже переведён на банкротство",
        )

    item = ensure_document_collection(db, client)
    if item.status == DocumentCollectionStatus.PAID:
        raise HTTPException(
            status_code=status.HTTP_422_UNPROCESSABLE_ENTITY,
            detail="Оплата сбора документов уже зафиксирована",
        )

    item.status = DocumentCollectionStatus.PAID
    item.paid_date = payment_date
    item.payment_method = payment_method
    return item


def convert_client_to_bankruptcy(
    db: Session,
    client: Client,
    *,
    debt_amount: Decimal,
    contract_date: date | None,
) -> Client:
    if client.engagement_stage != EngagementStage.DOCUMENT_COLLECTION:
        raise HTTPException(
            status_code=status.HTTP_422_UNPROCESSABLE_ENTITY,
            detail="Клиент уже на этапе банкротства",
        )

    item = ensure_document_collection(db, client)
    if item.status != DocumentCollectionStatus.PAID:
        raise HTTPException(
            status_code=status.HTTP_422_UNPROCESSABLE_ENTITY,
            detail="Сначала зафиксируйте оплату сбора документов",
        )

    existing_plan = db.scalar(
        select(InstallmentPlan).where(InstallmentPlan.client_id == client.id).limit(1)
    )
    if existing_plan is not None:
        raise HTTPException(
            status_code=status.HTTP_422_UNPROCESSABLE_ENTITY,
            detail="У клиента уже есть график рассрочки",
        )

    if contract_date is None:
        raise HTTPException(
            status_code=status.HTTP_422_UNPROCESSABLE_ENTITY,
            detail="Укажите дату первого платежа — она станет датой договора",
        )

    client.debt_amount = debt_amount
    client.contract_date = contract_date
    client.engagement_stage = EngagementStage.BANKRUPTCY
    if not getattr(client, "folder_status", None):
        client.folder_status = "collecting"
    client.procedure_stage = ProcedureStage.CONTRACT_SIGNED

    db.add_all(create_default_mandatory_payments(client.id))
    _notify_agent_about_contract(db, client)
    sync_agent_ranking_for_client(db, client)
    return client


def _notify_agent_about_contract(db: Session, client: Client) -> None:
    if client.source_agent_id is None:
        return
    questionnaire_id = db.scalar(
        select(ClientQuestionnaire.id).where(ClientQuestionnaire.client_id == client.id).limit(1)
    )
    notify(
        db,
        recipient_ids=(client.source_agent_id,),
        organization_id=client.organization_id,
        kind="lead_contract",
        title=f"Договор с клиентом {client.full_name}",
        body="Вознаграждение начислится после первого платежа клиента",
        link=f"/questionnaires/{questionnaire_id}" if questionnaire_id else "/agent",
        questionnaire_id=questionnaire_id,
    )


def revert_client_to_document_collection(db: Session, client: Client) -> Client:
    """Случайный перевод на банкротство → обратно на сбор.

    Оплата сбора сохраняется. График и обязательные платежи удаляются только
    если по ним ещё не было реальных оплат.
    """
    from datetime import date as date_cls

    from app.models.client_mandatory_payment import ClientMandatoryPayment
    from app.models.client_mandatory_payment_record import ClientMandatoryPaymentRecord
    from app.models.enums import TaskStatus, TaskType
    from app.models.manager_task import ManagerTask
    from app.models.payment import Payment
    from app.models.payment_schedule import PaymentSchedule

    if client.engagement_stage != EngagementStage.BANKRUPTCY:
        raise HTTPException(
            status_code=status.HTTP_422_UNPROCESSABLE_ENTITY,
            detail="Клиент не на этапе банкротства",
        )

    collection = get_document_collection(db, client.id)
    if collection is None or collection.status != DocumentCollectionStatus.PAID:
        raise HTTPException(
            status_code=status.HTTP_422_UNPROCESSABLE_ENTITY,
            detail="Вернуть на сбор можно только клиента с зафиксированной оплатой сбора",
        )

    live_payment = db.scalar(
        select(Payment.id).where(
            Payment.client_id == client.id,
            Payment.is_deleted.is_(False),
        ).limit(1)
    )
    if live_payment is not None:
        raise HTTPException(
            status_code=status.HTTP_422_UNPROCESSABLE_ENTITY,
            detail="Нельзя вернуть на сбор: по договору есть платежи или возвраты. Возврат денег не отменяет историю операций.",
        )

    mandatory_funded = db.scalar(
        select(ClientMandatoryPayment.id).where(
            ClientMandatoryPayment.client_id == client.id,
            ClientMandatoryPayment.paid_amount > Decimal("0.00"),
        ).limit(1)
    )
    mandatory_record = db.scalar(
        select(ClientMandatoryPaymentRecord.id)
        .join(
            ClientMandatoryPayment,
            ClientMandatoryPayment.id == ClientMandatoryPaymentRecord.mandatory_payment_id,
        )
        .where(ClientMandatoryPayment.client_id == client.id)
        .limit(1)
    )
    if mandatory_funded is not None or mandatory_record is not None:
        raise HTTPException(
            status_code=status.HTTP_422_UNPROCESSABLE_ENTITY,
            detail="Нельзя вернуть на сбор: уже есть оплаты обязательных платежей (депозит / ФУ / суд).",
        )

    mandatory_rows = list(
        db.scalars(
            select(ClientMandatoryPayment).where(ClientMandatoryPayment.client_id == client.id)
        )
    )

    plans = list(
        db.scalars(select(InstallmentPlan).where(InstallmentPlan.client_id == client.id))
    )
    plan_ids = [plan.id for plan in plans]
    if plan_ids:
        schedules = list(
            db.scalars(
                select(PaymentSchedule).where(PaymentSchedule.installment_plan_id.in_(plan_ids))
            )
        )
        for schedule in schedules:
            db.delete(schedule)
        for plan in plans:
            db.delete(plan)

    for item in mandatory_rows:
        db.delete(item)

    open_tasks = list(
        db.scalars(
            select(ManagerTask).where(
                ManagerTask.client_id == client.id,
                ManagerTask.task_type == TaskType.FIRST_PAYMENT_RECORD,
                ManagerTask.status == TaskStatus.OPEN,
            )
        )
    )
    today = date_cls.today()
    for task in open_tasks:
        task.status = TaskStatus.DISMISSED
        task.completed_at = today
        task.completion_note = "Клиент возвращён на сбор документов"

    client.engagement_stage = EngagementStage.DOCUMENT_COLLECTION
    client.debt_amount = Decimal("0.00")
    return client


def get_manager_commissions_overview(
    db: Session,
    user: User,
    *,
    months: int = 6,
) -> ManagerCommissionsOverview:
    today = date.today()
    period_start = date(today.year, today.month, 1)
    for _ in range(months - 1):
        if period_start.month == 1:
            period_start = date(period_start.year - 1, 12, 1)
        else:
            period_start = date(period_start.year, period_start.month - 1, 1)

    stmt = (
        select(DocumentCollection, Client)
        .join(Client, Client.id == DocumentCollection.client_id)
        .where(
            DocumentCollection.status == DocumentCollectionStatus.PAID,
            DocumentCollection.paid_date.is_not(None),
            DocumentCollection.paid_date >= period_start,
            Client.is_deleted.is_(False),
            Client.organization_id == user.organization_id,
        )
        .order_by(DocumentCollection.paid_date.desc())
    )
    if user.role == UserRole.MANAGER:
        stmt = stmt.where(Client.assigned_manager_id == user.id)

    rows = list(db.execute(stmt))
    items: list[ManagerCommissionItem] = []
    total = Decimal("0.00")

    for collection, client in rows:
        manager = client.assigned_manager
        commission = collection.manager_commission
        total += commission
        items.append(
            ManagerCommissionItem(
                manager_id=client.assigned_manager_id,
                manager_name=manager.full_name if manager else "Не назначен",
                client_id=client.id,
                client_name=client.full_name,
                commission_amount=commission,
                paid_date=collection.paid_date,
                document_collection_id=collection.id,
            )
        )

    return ManagerCommissionsOverview(
        total_commission=total,
        paid_count=len(items),
        items=items,
    )


def to_document_collection_response(item: DocumentCollection) -> DocumentCollectionResponse:
    return DocumentCollectionResponse.model_validate(item)
