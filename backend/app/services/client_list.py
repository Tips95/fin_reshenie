from collections import defaultdict
from datetime import date
from enum import Enum
from uuid import UUID

from sqlalchemy import Select, case, func, or_, select
from sqlalchemy.orm import Session

from app.models.client import Client
from app.models.document_collection import DocumentCollection
from app.models.enums import ClientStatus, DocumentCollectionStatus, EngagementStage, ProcedureStage
from app.models.installment_plan import InstallmentPlan
from app.models.payment import Payment
from app.models.payment_schedule import PaymentSchedule
from app.models.user import User
from app.services.access import apply_client_visibility_filter, clients_overdue_map
from app.services.phone import month_bounds, normalize_phone
from app.services.procedure import folder_status, procedure_stage as effective_stage


class ClientSortField(str, Enum):
    FULL_NAME = "full_name"
    CONTRACT_DATE = "contract_date"
    DEBT_AMOUNT = "debt_amount"
    STATUS = "status"
    OVERDUE = "overdue"
    CREATED_AT = "created_at"


class SortDirection(str, Enum):
    ASC = "asc"
    DESC = "desc"


class CollectionViewFilter(str, Enum):
    ACTIVE = "active"
    PAID = "paid"
    FIRST_PAYMENT = "first_payment"
    CONVERTED = "converted"
    HANDED = "handed"
    PROBLEM = "problem"
    REVIEW = "review"
    ALL = "all"


_SQL_SORTABLE = {
    ClientSortField.FULL_NAME: Client.full_name,
    ClientSortField.CONTRACT_DATE: Client.contract_date,
    ClientSortField.DEBT_AMOUNT: Client.debt_amount,
    ClientSortField.STATUS: Client.status,
    ClientSortField.CREATED_AT: Client.created_at,
}


def sort_clients(
    db: Session,
    clients: list[Client],
    *,
    sort_by: ClientSortField = ClientSortField.CREATED_AT,
    sort_dir: SortDirection = SortDirection.DESC,
) -> list[Client]:
    reverse = sort_dir == SortDirection.DESC

    if sort_by == ClientSortField.FULL_NAME:
        clients.sort(key=lambda client: client.full_name.casefold(), reverse=reverse)
    elif sort_by == ClientSortField.CONTRACT_DATE:
        clients.sort(key=lambda client: client.contract_date, reverse=reverse)
    elif sort_by == ClientSortField.DEBT_AMOUNT:
        clients.sort(key=lambda client: client.debt_amount, reverse=reverse)
    elif sort_by == ClientSortField.STATUS:
        clients.sort(key=lambda client: client.status.value, reverse=reverse)
    elif sort_by == ClientSortField.OVERDUE:
        overdue_map = clients_overdue_map(db, [client.id for client in clients])
        clients.sort(
            key=lambda client: overdue_map.get(client.id, False),
            reverse=reverse,
        )
    else:
        clients.sort(key=lambda client: client.created_at, reverse=reverse)

    return clients


def _paid_contracts() -> Select:
    # Исключаем удалённые операции и договоры, по которым вернули всю сумму.
    net = func.sum(case((Payment.is_refund, -Payment.amount), else_=Payment.amount))
    first_date = func.min(case((Payment.is_refund.is_(False), Payment.payment_date)))
    return (
        select(Payment.client_id, first_date.label("first_payment_date"))
        .join(Client, Client.id == Payment.client_id)
        .where(
            Payment.is_deleted.is_(False),
            Client.engagement_stage == EngagementStage.BANKRUPTCY,
            Client.status != ClientStatus.CANCELLED,
        )
        .group_by(Payment.client_id)
        .having(net > 0)
    )


def first_payment_dates(db: Session, client_ids: list[UUID]) -> dict[UUID, date]:
    if not client_ids:
        return {}
    return dict(db.execute(_paid_contracts().where(Payment.client_id.in_(client_ids))).all())


def _build_clients_stmt(
    db: Session,
    user: User,
    *,
    status_filter: ClientStatus | None = None,
    procedure_stage: ProcedureStage | None = None,
    engagement_stage: EngagementStage | None = None,
    manager_id: UUID | None = None,
    phone: str | None = None,
    name: str | None = None,
    contract_month: str | None = None,
    due_month: str | None = None,
    collection_view: CollectionViewFilter | None = None,
    collection_paid_month: str | None = None,
) -> Select:
    stmt = select(Client)
    stmt = apply_client_visibility_filter(stmt, user)

    # Поиск по ФИО/телефону — ищем по всей компании. Иначе фильтры «договоры /
    # текущий месяц / сбор» прячут человека, а проверка дублей его всё равно находит.
    searching = bool((phone and phone.strip()) or (name and name.strip()))

    if status_filter is not None:
        stmt = stmt.where(Client.status == status_filter)
    if procedure_stage is not None and not searching:
        stmt = stmt.where(effective_stage() == procedure_stage)
    if engagement_stage is not None and collection_view is None and not searching:
        stmt = stmt.where(Client.engagement_stage == engagement_stage)
    if manager_id is not None:
        stmt = stmt.where(Client.assigned_manager_id == manager_id)
    if phone and phone.strip():
        normalized = normalize_phone(phone)
        if normalized:
            # Как в проверке дублей: сравниваем последние 10 цифр, чтобы
            # 8928… и +7928… находили одного и того же клиента.
            last10 = normalized[-10:] if len(normalized) >= 10 else normalized
            phone_digits = func.replace(
                func.replace(func.replace(Client.phone, " ", ""), "-", ""),
                "+",
                "",
            )
            stmt = stmt.where(
                or_(
                    phone_digits.like(f"%{last10}%"),
                    Client.phone.ilike(f"%{phone.strip()}%"),
                )
            )
    if name and name.strip():
        stmt = stmt.where(Client.full_name.ilike(f"%{name.strip()}%"))
    if contract_month and not searching:
        start, end = month_bounds(contract_month)
        stmt = stmt.where(Client.contract_date >= start, Client.contract_date <= end)
    if due_month and not searching:
        start, end = month_bounds(due_month)
        client_ids = db.scalars(
            select(InstallmentPlan.client_id)
            .join(PaymentSchedule, PaymentSchedule.installment_plan_id == InstallmentPlan.id)
            .where(
                InstallmentPlan.is_current(),
                func.coalesce(PaymentSchedule.deferred_until, PaymentSchedule.due_date) >= start,
                func.coalesce(PaymentSchedule.deferred_until, PaymentSchedule.due_date) <= end,
            )
            .distinct()
        )
        stmt = stmt.where(Client.id.in_(list(client_ids)))

    if collection_view == CollectionViewFilter.FIRST_PAYMENT:
        paid = _paid_contracts().where(Client.organization_id == user.organization_id).subquery()
        stmt = stmt.join(paid, paid.c.client_id == Client.id).add_columns(paid.c.first_payment_date)

    collection_joined = False
    if (collection_view not in (None, CollectionViewFilter.FIRST_PAYMENT) or collection_paid_month) and not searching:
        # OUTER JOIN: клиент на сборе без записи DocumentCollection иначе
        # не виден ни в сборе, ни в договорах, но дубль его блокирует.
        stmt = stmt.outerjoin(
            DocumentCollection,
            DocumentCollection.client_id == Client.id,
        )
        collection_joined = True

    if collection_joined and collection_view is not None:
        if collection_view == CollectionViewFilter.ACTIVE:
            stmt = stmt.where(or_(
                folder_status() == "collecting",
                (Client.folder_status.is_(None)) & (Client.engagement_stage == EngagementStage.DOCUMENT_COLLECTION),
            ))
        elif collection_view in (CollectionViewFilter.HANDED, CollectionViewFilter.PROBLEM):
            stmt = stmt.where(folder_status() == collection_view.value)
        elif collection_view == CollectionViewFilter.REVIEW:
            stmt = stmt.where(
                folder_status().is_(None),
                Client.engagement_stage == EngagementStage.BANKRUPTCY,
                DocumentCollection.client_id.is_not(None),
            )
        elif collection_view == CollectionViewFilter.PAID:
            stmt = stmt.where(
                Client.engagement_stage == EngagementStage.DOCUMENT_COLLECTION,
                DocumentCollection.status == DocumentCollectionStatus.PAID,
            )
        elif collection_view == CollectionViewFilter.CONVERTED:
            stmt = stmt.where(
                Client.engagement_stage == EngagementStage.BANKRUPTCY,
                DocumentCollection.status == DocumentCollectionStatus.PAID,
            )

    if collection_joined and collection_paid_month:
        # Ровно та же выборка, что стоит за счётчиком «Оплатили сбор» на дашборде:
        # по дате поступления в кассу и независимо от текущего этапа клиента.
        paid_from, paid_to = month_bounds(collection_paid_month)
        stmt = stmt.where(
            DocumentCollection.status == DocumentCollectionStatus.PAID,
            DocumentCollection.paid_date >= paid_from,
            DocumentCollection.paid_date <= paid_to,
        )

    return stmt


def query_clients(
    db: Session,
    user: User,
    *,
    status_filter: ClientStatus | None = None,
    procedure_stage: ProcedureStage | None = None,
    engagement_stage: EngagementStage | None = None,
    manager_id: UUID | None = None,
    overdue: bool | None = None,
    phone: str | None = None,
    name: str | None = None,
    contract_month: str | None = None,
    due_month: str | None = None,
    collection_view: CollectionViewFilter | None = None,
    collection_paid_month: str | None = None,
    sort_by: ClientSortField = ClientSortField.CREATED_AT,
    sort_dir: SortDirection = SortDirection.DESC,
) -> list[Client]:
    """Full filtered+sorted list (exports). Prefer query_clients_page for UI lists."""
    stmt = _build_clients_stmt(
        db,
        user,
        status_filter=status_filter,
        procedure_stage=procedure_stage,
        engagement_stage=engagement_stage,
        manager_id=manager_id,
        phone=phone,
        name=name,
        contract_month=contract_month,
        due_month=due_month,
        collection_view=collection_view,
        collection_paid_month=collection_paid_month,
    )
    clients = list(db.scalars(stmt).unique())

    if overdue is not None:
        overdue_map = clients_overdue_map(db, [client.id for client in clients])
        clients = [
            client
            for client in clients
            if overdue_map.get(client.id, False) == overdue
        ]

    if collection_view == CollectionViewFilter.FIRST_PAYMENT and sort_by == ClientSortField.CREATED_AT:
        dates = first_payment_dates(db, [client.id for client in clients])
        return sorted(clients, key=lambda client: (dates[client.id], client.created_at),
                      reverse=sort_dir == SortDirection.DESC)
    return sort_clients(db, clients, sort_by=sort_by, sort_dir=sort_dir)


def query_clients_page(
    db: Session,
    user: User,
    *,
    page: int,
    page_size: int,
    status_filter: ClientStatus | None = None,
    procedure_stage: ProcedureStage | None = None,
    engagement_stage: EngagementStage | None = None,
    manager_id: UUID | None = None,
    overdue: bool | None = None,
    phone: str | None = None,
    name: str | None = None,
    contract_month: str | None = None,
    due_month: str | None = None,
    collection_view: CollectionViewFilter | None = None,
    collection_paid_month: str | None = None,
    sort_by: ClientSortField = ClientSortField.CREATED_AT,
    sort_dir: SortDirection = SortDirection.DESC,
) -> tuple[list[Client], int, list[UUID]]:
    """Page of clients + total + all matching IDs (for due_month summary).

    Uses SQL LIMIT/OFFSET when overdue filter/sort is not required.
    Falls back to in-memory path for overdue (same semantics as before).
    """
    needs_overdue_memory = overdue is not None or sort_by == ClientSortField.OVERDUE
    if needs_overdue_memory:
        clients = query_clients(
            db,
            user,
            status_filter=status_filter,
            procedure_stage=procedure_stage,
            engagement_stage=engagement_stage,
            manager_id=manager_id,
            overdue=overdue,
            phone=phone,
            name=name,
            contract_month=contract_month,
            due_month=due_month,
            collection_view=collection_view,
            collection_paid_month=collection_paid_month,
            sort_by=sort_by,
            sort_dir=sort_dir,
        )
        all_ids = [client.id for client in clients]
        page_clients, total = paginate_clients(clients, page=page, page_size=page_size)
        return page_clients, total, all_ids

    stmt = _build_clients_stmt(
        db,
        user,
        status_filter=status_filter,
        procedure_stage=procedure_stage,
        engagement_stage=engagement_stage,
        manager_id=manager_id,
        phone=phone,
        name=name,
        contract_month=contract_month,
        due_month=due_month,
        collection_view=collection_view,
        collection_paid_month=collection_paid_month,
    )

    order_col = _SQL_SORTABLE.get(sort_by, Client.created_at)
    if collection_view == CollectionViewFilter.FIRST_PAYMENT and sort_by == ClientSortField.CREATED_AT:
        # В очереди первых взносов наверху свежие поступления, в том числе по старым договорам.
        order_col = stmt.selected_columns.first_payment_date
    order_expr = order_col.desc() if sort_dir == SortDirection.DESC else order_col.asc()

    total = int(
        db.scalar(
            select(func.count()).select_from(
                stmt.with_only_columns(Client.id).distinct().order_by(None).subquery()
            )
        )
        or 0
    )
    if total == 0:
        return [], 0, []

    all_ids = list(db.scalars(stmt.with_only_columns(Client.id).distinct().order_by(None)))

    offset = (page - 1) * page_size
    page_stmt = stmt.order_by(order_expr, Client.id.asc()).offset(offset).limit(page_size)
    page_clients = list(db.scalars(page_stmt).unique())
    return page_clients, total, all_ids


def clients_latest_notes_map(
    db: Session,
    client_ids: list[UUID],
    *,
    due_month: str | None = None,
) -> dict[UUID, tuple[str | None, int]]:
    """Latest non-empty schedule note per client: (text, notes_count).

    If due_month is set, prefer a note on a month that falls into that window.
    """
    if not client_ids:
        return {}

    rows = db.execute(
        select(
            InstallmentPlan.client_id,
            PaymentSchedule.manager_note,
            PaymentSchedule.due_date,
            PaymentSchedule.deferred_until,
            PaymentSchedule.month_number,
        )
        .join(PaymentSchedule, PaymentSchedule.installment_plan_id == InstallmentPlan.id)
        .where(InstallmentPlan.client_id.in_(client_ids), InstallmentPlan.is_current())
    ).all()

    grouped: dict[UUID, list[tuple[str, date, int]]] = defaultdict(list)
    for client_id, note, due_date, deferred_until, month_number in rows:
        text = (note or "").strip()
        if not text:
            continue
        grouped[client_id].append((text, deferred_until or due_date, month_number))

    month_start = month_end = None
    if due_month:
        month_start, month_end = month_bounds(due_month)

    result: dict[UUID, tuple[str | None, int]] = {}
    for client_id in client_ids:
        notes = grouped.get(client_id, [])
        if not notes:
            result[client_id] = (None, 0)
            continue
        notes.sort(key=lambda item: (item[1], item[2]), reverse=True)
        chosen = notes[0]
        if month_start is not None and month_end is not None:
            in_month = [item for item in notes if month_start <= item[1] <= month_end]
            if in_month:
                chosen = in_month[0]
        result[client_id] = (chosen[0], len(notes))
    return result


def paginate_clients(
    clients: list[Client],
    *,
    page: int,
    page_size: int,
) -> tuple[list[Client], int]:
    total = len(clients)
    if total == 0:
        return [], 0
    start = (page - 1) * page_size
    return clients[start : start + page_size], total
