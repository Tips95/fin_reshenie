from datetime import date, datetime, timezone
from decimal import Decimal
from uuid import UUID

from fastapi import APIRouter, Depends, HTTPException, Query, status
from sqlalchemy import select
from sqlalchemy.orm import Session, selectinload

from app.api.deps import get_current_active_user, require_owner, require_owner_or_manager, require_roles
from app.core.database import get_db
from app.models.client import MANAGER_FIRST_COMMISSION_SINCE, Client
from app.models.client_mandatory_payment import ClientMandatoryPayment
from app.models.enums import AuditAction, ClientStatus, EngagementStage, ProcedureStage, UserRole
from app.models.installment_plan import InstallmentPlan
from app.models.payment import Payment
from app.models.collection_event import CollectionEvent
from app.models.payment_schedule import PaymentSchedule
from app.models.pricing_tier import PricingTier
from app.models.user import User
from app.schemas.client import (
    ClientCreate,
    ClientDetailResponse,
    FolderUpdate,
    ClientListResponse,
    ClientResponse,
    ClientUpdate,
    ManagerFirstCommissionBulkResult,
    ManagerFirstCommissionBulkUpdate,
    ManagerFirstCommissionUpdate,
)
from app.services.access import (
    client_has_overdue_payments,
    clients_overdue_map,
    ensure_client_read_access,
    ensure_client_write_access,
    find_pricing_tier,
    get_organization_client,
    get_organization_user,
    user_owns_created_clients,
    pricing_tier_not_found_message,
)
from app.services.audit import log_audit
from app.services.bankruptcy import is_recognized, on_client_change
from app.services.client_list import (
    ClientSortField,
    CollectionViewFilter,
    SortDirection,
    clients_latest_notes_map,
    first_payment_dates,
    query_clients_page,
)
from app.schemas.installment_plan import InstallmentPlanResponse
from app.schemas.payment import PaymentAlignResult, PaymentResponse
from app.services.installment_schedule import create_tier_plan, lock_finances, single_plan
from app.services.client_deletion import set_client_archived
from app.services.client_finances import financial_review
from app.services.client_duplicates import (
    INCOMPLETE_PHONE_MESSAGE,
    duplicate_client_payload,
    find_existing_client,
    phone_has_minimum_digits,
)
from app.services.funnel import try_ensure_first_payment_task_for_manager_client
from app.services.mandatory_payments import build_mandatory_payment_response, create_default_mandatory_payments
from app.services.procedure import folder_with_executors, progress_by_client
from app.services.document_collection import (
    create_document_collection,
    document_collections_by_client,
    get_document_collection,
    to_document_collection_response,
)
from app.services.default_pricing_tiers import MIN_DEBT_AMOUNT
from app.services.payment_status import display_schedule_status
from app.services.payment_dates import realign_client_legacy_finances
from app.services.schedule_rebuild import rebuild_schedule_dates_from_contract
from app.services.client_finances import contract_totals_by_client, get_client_contract_total
from app.services.client_month_stats import compute_due_month_stats
from app.services.overdues import clients_overdue_summaries, schedule_to_response

router = APIRouter()


def _build_client_detail(db: Session, client: Client) -> ClientDetailResponse:
    plan = db.scalar(
        select(InstallmentPlan)
        .where(InstallmentPlan.client_id == client.id)
        .order_by(InstallmentPlan.created_at.desc(), InstallmentPlan.id.desc())
        .limit(1)
    )

    installment_plan = None
    payment_schedule: list[PaymentSchedule] = []
    matched_tier = None

    if plan is not None:
        installment_plan = InstallmentPlanResponse.model_validate(plan)
        payment_schedule = list(
            db.scalars(
                select(PaymentSchedule)
                .options(
                    selectinload(PaymentSchedule.collection_events).joinedload(
                        CollectionEvent.author
                    )
                )
                .where(PaymentSchedule.installment_plan_id == plan.id)
                .order_by(PaymentSchedule.month_number)
            )
        )

        if plan.pricing_tier_id is not None:
            tier = db.get(PricingTier, plan.pricing_tier_id)
            if tier is not None:
                matched_tier = {
                    "id": tier.id,
                    "min_amount": tier.min_amount,
                    "max_amount": tier.max_amount,
                    "total_cost": tier.total_cost,
                    "total_months": tier.total_months,
                }

    payments = list(
        db.scalars(
            select(Payment)
            .options(selectinload(Payment.allocations))
            .where(Payment.client_id == client.id, Payment.is_deleted.is_(False))
            .order_by(Payment.payment_date.desc())
        )
    )

    mandatory_payments = list(
        db.scalars(
            select(ClientMandatoryPayment)
            .options(selectinload(ClientMandatoryPayment.payment_records))
            .where(ClientMandatoryPayment.client_id == client.id)
            .order_by(ClientMandatoryPayment.payment_type)
        )
    )

    document_collection = get_document_collection(db, client.id)
    doc_collection_response = (
        to_document_collection_response(document_collection)
        if document_collection is not None
        else None
    )

    base = _to_client_response(
        client,
        db,
        first_payment_date=first_payment_dates(db, [client.id]).get(client.id),
        document_collection=document_collection,
        document_collection_loaded=True,
    )
    return ClientDetailResponse(
        **base.model_dump(),
        installment_plan=installment_plan,
        payment_schedule=[
            schedule_to_response(item).model_copy(update={"status": display_schedule_status(item)})
            for item in payment_schedule
        ],
        matched_tier=matched_tier,
        payments=[PaymentResponse.model_validate(p) for p in payments],
        mandatory_payments=[
            build_mandatory_payment_response(item) for item in mandatory_payments
        ],
        document_collection=doc_collection_response,
    )


def _to_client_response(
    client: Client,
    db: Session,
    document_collection=None,
    *,
    document_collection_loaded: bool = False,
    first_payment_date: date | None = None,
    has_overdue: bool | None = None,
    contract_total: Decimal | None = None,
    contract_total_loaded: bool = False,
    commission_collector_name: str | None = None,
    commission_collector_loaded: bool = False,
    progress: tuple[ProcedureStage, bool] | None = None,
) -> ClientResponse:
    data = ClientResponse.model_validate(client)
    data.manual_procedure_stage = client.procedure_stage
    if client.engagement_stage == EngagementStage.BANKRUPTCY:
        data.procedure_stage, data.folder_with_executors = progress or progress_by_client(db, [client.id])[client.id]
        if data.folder_with_executors and data.folder_status != "problem":
            data.folder_status = "handed"
            data.folder_check_on = None
    data.has_overdue = (
        has_overdue
        if has_overdue is not None
        else client_has_overdue_payments(db, client.id)
    )
    if not document_collection_loaded:
        document_collection = get_document_collection(db, client.id)
        first_payment_date = first_payment_dates(db, [client.id]).get(client.id)
    data.first_payment_date = first_payment_date
    if document_collection is not None:
        data.document_collection_status = document_collection.status
        data.document_collection_paid_date = document_collection.paid_date
    if contract_total_loaded:
        data.contract_total = contract_total
    else:
        data.contract_total = get_client_contract_total(db, client.id)
    if commission_collector_loaded:
        data.manager_first_commission_collected_by_name = commission_collector_name
    elif client.manager_first_commission_collected_by is not None:
        collector = db.get(User, client.manager_first_commission_collected_by)
        if collector is not None:
            data.manager_first_commission_collected_by_name = collector.full_name
    return data


def _apply_month_stats(
    response: ClientResponse,
    month_stats: dict,
) -> ClientResponse:
    stats = month_stats.get(response.id)
    if stats is None:
        return response
    response.month_planned = stats.planned_amount
    response.month_paid = stats.paid_amount
    response.month_remainder = stats.remainder
    response.payments_remaining = stats.payments_remaining
    return response


def _create_installment_for_client(
    db: Session,
    *,
    client: Client,
    organization_id: UUID,
) -> InstallmentPlan:
    tier = find_pricing_tier(
        db,
        organization_id=organization_id,
        debt_amount=client.debt_amount,
        contract_date=client.contract_date,
    )
    if tier is None:
        raise HTTPException(
            status_code=status.HTTP_422_UNPROCESSABLE_ENTITY,
            detail=pricing_tier_not_found_message(
                db,
                organization_id=organization_id,
                debt_amount=client.debt_amount,
                contract_date=client.contract_date,
            ),
        )

    return create_tier_plan(db, client=client, tier=tier)


def _create_manual_installment_for_client(
    db: Session,
    *,
    client: Client,
    contract_total: Decimal | None = None,
) -> InstallmentPlan:
    total = contract_total if contract_total is not None else Decimal("0.00")
    plan = InstallmentPlan(
        client_id=client.id,
        pricing_tier_id=None,
        total_amount=total,
        start_date=client.contract_date,
        total_months=0,
    )
    db.add(plan)
    db.flush()
    return plan


@router.get("", response_model=ClientListResponse)
def list_clients(
    status_filter: ClientStatus | None = Query(default=None, alias="status"),
    procedure_stage: ProcedureStage | None = Query(default=None),
    engagement_stage: EngagementStage | None = Query(default=None),
    manager_id: UUID | None = Query(default=None),
    overdue: bool | None = Query(default=None),
    phone: str | None = Query(default=None, min_length=3),
    name: str | None = Query(default=None, min_length=2),
    contract_month: str | None = Query(default=None, pattern=r"^\d{4}-\d{2}$"),
    due_month: str | None = Query(default=None, pattern=r"^\d{4}-\d{2}$"),
    collection_view: CollectionViewFilter | None = Query(default=None),
    collection_paid_month: str | None = Query(default=None, pattern=r"^\d{4}-\d{2}$"),
    sort_by: ClientSortField = Query(default=ClientSortField.CREATED_AT),
    sort_dir: SortDirection = Query(default=SortDirection.DESC),
    page: int = Query(default=1, ge=1),
    page_size: int = Query(default=25, ge=1, le=100),
    current_user: User = Depends(get_current_active_user),
    db: Session = Depends(get_db),
) -> ClientListResponse:
    if manager_id is not None and current_user.role not in (UserRole.OWNER, UserRole.HEAD_MANAGER):
        raise HTTPException(
            status_code=status.HTTP_403_FORBIDDEN,
            detail="Фильтр по менеджеру только для руководителя или начальника отдела",
        )

    page_clients, total, all_ids = query_clients_page(
        db,
        current_user,
        page=page,
        page_size=page_size,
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
    total_pages = max(1, (total + page_size - 1) // page_size) if total else 1

    due_month_summary = None
    month_stats_by_client: dict = {}
    if due_month and current_user.role != UserRole.CALL_CENTER:
        due_month_summary, month_stats_by_client = compute_due_month_stats(
            db,
            all_ids,
            due_month,
        )

    page_ids = [client.id for client in page_clients]
    overdue_map = clients_overdue_map(db, page_ids)
    overdue_summaries = clients_overdue_summaries(db, page_ids)
    totals_map = contract_totals_by_client(db, page_ids)
    collections_map = document_collections_by_client(db, page_ids)
    paid_dates = first_payment_dates(db, page_ids) if collection_view is not None else {}
    progress = progress_by_client(db, page_ids)
    collector_ids = [
        client.manager_first_commission_collected_by
        for client in page_clients
        if client.manager_first_commission_collected_by is not None
    ]
    collectors = {
        user.id: user.full_name
        for user in db.scalars(select(User).where(User.id.in_(collector_ids)))
    } if collector_ids else {}

    items = [
        _apply_month_stats(
            _to_client_response(
                client,
                db,
                document_collection=collections_map.get(client.id),
                first_payment_date=paid_dates.get(client.id),
                document_collection_loaded=True,
                progress=progress.get(client.id),
                has_overdue=overdue_map.get(client.id, False),
                contract_total=totals_map.get(client.id),
                contract_total_loaded=True,
                commission_collector_name=collectors.get(
                    client.manager_first_commission_collected_by
                )
                if client.manager_first_commission_collected_by
                else None,
                commission_collector_loaded=True,
            ),
            month_stats_by_client,
        )
        for client in page_clients
    ]
    notes_map = clients_latest_notes_map(
        db,
        page_ids,
        due_month=due_month,
    )
    for item in items:
        note, notes_count = notes_map.get(item.id, (None, 0))
        item.latest_manager_note = note
        item.manager_notes_count = notes_count
        summary = overdue_summaries.get(item.id)
        if summary is not None:
            item.overdue_amount = summary["overdue_amount"]
            item.overdue_days = summary["overdue_days"]
            item.promised_pay_date = summary["promised_pay_date"]
            result = summary["last_call_result"]
            item.last_call_result = result.value if result is not None else None

    return ClientListResponse(
        items=items,
        total=total,
        page=page,
        page_size=page_size,
        total_pages=total_pages,
        due_month_summary=due_month_summary,
    )


@router.post("", status_code=status.HTTP_201_CREATED)
def create_client(
    payload: ClientCreate,
    current_user: User = Depends(require_owner_or_manager),
    db: Session = Depends(get_db),
) -> ClientResponse:
    assigned_manager_id = payload.assigned_manager_id
    if user_owns_created_clients(current_user):
        assigned_manager_id = current_user.id
    elif assigned_manager_id is not None:
        get_organization_user(
            db, user_id=assigned_manager_id, organization_id=current_user.organization_id
        )

    if not phone_has_minimum_digits(payload.phone):
        raise HTTPException(
            status_code=status.HTTP_422_UNPROCESSABLE_ENTITY,
            detail=INCOMPLETE_PHONE_MESSAGE,
        )

    existing = find_existing_client(
        db,
        organization_id=current_user.organization_id,
        phone=payload.phone,
        full_name=payload.full_name,
    )
    if existing is not None:
        raise HTTPException(
            status_code=status.HTTP_409_CONFLICT,
            detail=duplicate_client_payload(existing),
        )

    client = Client(
        organization_id=current_user.organization_id,
        assigned_manager_id=assigned_manager_id,
        full_name=payload.full_name,
        phone=payload.phone,
        contract_date=payload.contract_date,
        debt_amount=payload.debt_amount,
        status=payload.status,
        engagement_stage=payload.engagement_stage,
        procedure_stage=payload.procedure_stage,
    )
    db.add(client)
    db.flush()

    log_audit(
        db,
        user=current_user,
        entity_type="client",
        entity_id=client.id,
        action=AuditAction.CREATE,
    )

    try:
        if payload.engagement_stage == EngagementStage.DOCUMENT_COLLECTION:
            create_document_collection(db, client.id)
        if payload.engagement_stage == EngagementStage.BANKRUPTCY:
            db.add_all(create_default_mandatory_payments(client.id))
            if client.procedure_stage == ProcedureStage.FINANCIAL_MANAGEMENT:
                on_client_change(db, current_user, client, was_recognized=False)
            if payload.create_installment_plan:
                if payload.debt_amount < MIN_DEBT_AMOUNT:
                    raise HTTPException(
                        status_code=status.HTTP_422_UNPROCESSABLE_ENTITY,
                        detail=f"Для банкротства сумма долга от {MIN_DEBT_AMOUNT} ₽",
                    )
                _create_installment_for_client(
                    db, client=client, organization_id=current_user.organization_id
                )
        db.commit()
    except HTTPException:
        db.rollback()
        raise

    db.refresh(client)
    try_ensure_first_payment_task_for_manager_client(
        db,
        client=client,
        actor=current_user,
    )
    return _to_client_response(client, db)


@router.get("/financial-review")
def list_financial_issues(
    current_user: User = Depends(require_owner),
    db: Session = Depends(get_db),
) -> list[dict]:
    return financial_review(db, current_user.organization_id)


@router.get("/archive")
def list_archived_clients(
    current_user: User = Depends(require_owner),
    db: Session = Depends(get_db),
) -> list[dict]:
    rows = db.execute(
        select(Client.id, Client.full_name, Client.phone, Client.archived_at, Client.engagement_stage)
        .where(
            Client.organization_id == current_user.organization_id,
            Client.is_deleted.is_(False),
            Client.archived_at.is_not(None),
        )
        .order_by(Client.archived_at.desc())
    )
    return [dict(row) for row in rows.mappings()]


@router.post("/{client_id}/restore", status_code=status.HTTP_204_NO_CONTENT)
def restore_client(
    client_id: UUID,
    current_user: User = Depends(require_owner),
    db: Session = Depends(get_db),
) -> None:
    set_client_archived(db, current_user, client_id, archived=False)


@router.patch("/{client_id}/folder", response_model=ClientResponse)
def update_folder(
    client_id: UUID,
    payload: FolderUpdate,
    current_user: User = Depends(require_roles(UserRole.CALL_CENTER, UserRole.OWNER)),
    db: Session = Depends(get_db),
) -> ClientResponse:
    client = ensure_client_read_access(db, current_user, client_id)
    if payload.status == "collecting" and db.scalar(
        select(Client.id).where(Client.id == client_id, folder_with_executors())
    ):
        raise HTTPException(409, "Депозит оплачен. Папка уже у исполнителей.")
    if payload.status == "problem" and not payload.note:
        raise HTTPException(422, "Укажите, чего не хватает или что мешает подаче")
    fields = ("folder_status", "folder_note", "folder_check_on")
    old = {field: getattr(client, field) for field in fields}
    client.folder_status = payload.status
    client.folder_note = payload.note or None
    client.folder_check_on = None if payload.status == "handed" else payload.check_on
    client.folder_updated_at = datetime.now(timezone.utc)
    client.folder_author = current_user.full_name
    log_audit(
        db, user=current_user, entity_type="client", entity_id=client.id,
        action=AuditAction.UPDATE, field_name="document_folder",
        old_value=old, new_value={field: getattr(client, field) for field in fields},
    )
    db.commit()
    return _to_client_response(client, db)


@router.get("/{client_id}/detail", response_model=ClientDetailResponse)
def get_client_detail(
    client_id: UUID,
    current_user: User = Depends(get_current_active_user),
    db: Session = Depends(get_db),
) -> ClientDetailResponse:
    client = ensure_client_read_access(db, current_user, client_id)
    return _build_client_detail(db, client)


@router.post(
    "/{client_id}/payments/align-schedule-dates",
    response_model=PaymentAlignResult,
)
def align_client_payment_dates_route(
    client_id: UUID,
    current_user: User = Depends(require_owner),
    db: Session = Depends(get_db),
) -> PaymentAlignResult:
    client = ensure_client_write_access(db, current_user, client_id)
    lock_finances(db, client_id)
    schedule_dates_updated, schedule_payments_updated, mandatory_updated = (
        realign_client_legacy_finances(db, client)
    )
    log_audit(
        db,
        user=current_user,
        entity_type="client",
        entity_id=client.id,
        action=AuditAction.UPDATE,
        field_name="payment_dates_aligned",
        new_value=(
            f"schedule_dates={schedule_dates_updated}, "
            f"payments={schedule_payments_updated}, mandatory={mandatory_updated}"
        ),
    )
    db.commit()
    return PaymentAlignResult(
        schedule_dates_updated=schedule_dates_updated,
        schedule_payments_updated=schedule_payments_updated,
        mandatory_records_updated=mandatory_updated,
    )


@router.get("/{client_id}")
def get_client(
    client_id: UUID,
    current_user: User = Depends(get_current_active_user),
    db: Session = Depends(get_db),
) -> ClientResponse:
    client = ensure_client_read_access(db, current_user, client_id)
    return _to_client_response(client, db)


@router.patch("/{client_id}", response_model=ClientResponse)
def update_client(
    client_id: UUID,
    payload: ClientUpdate,
    current_user: User = Depends(require_owner_or_manager),
    db: Session = Depends(get_db),
) -> ClientResponse:
    client = ensure_client_write_access(db, current_user, client_id)
    updates = payload.model_dump(exclude_unset=True)
    check_recognition = bool({"procedure_stage", "assigned_manager_id"} & updates.keys())
    if check_recognition or "contract_date" in updates or "status" in updates:
        client = lock_finances(db, client_id)
    was_recognized = check_recognition and is_recognized(db, client.id)
    if "contract_date" in updates:
        single_plan(db, client_id)

    owner_only_fields = {"full_name", "debt_amount", "procedure_stage"}
    if current_user.role != UserRole.OWNER:
        forbidden = owner_only_fields.intersection(updates.keys())
        if forbidden:
            raise HTTPException(
                status_code=status.HTTP_403_FORBIDDEN,
                detail="Изменение ФИО, суммы долга и этапа процедуры доступно только руководителю",
            )

    if "phone" in updates and updates["phone"] is not None:
        if not phone_has_minimum_digits(updates["phone"]):
            raise HTTPException(
                status_code=status.HTTP_422_UNPROCESSABLE_ENTITY,
                detail=INCOMPLETE_PHONE_MESSAGE,
            )

    duplicate_phone = updates.get("phone", client.phone)
    duplicate_name = updates.get("full_name", client.full_name)
    if "phone" in updates or "full_name" in updates:
        existing = find_existing_client(
            db,
            organization_id=current_user.organization_id,
            phone=duplicate_phone,
            full_name=duplicate_name,
            exclude_client_id=client.id,
        )
        if existing is not None:
            raise HTTPException(
                status_code=status.HTTP_409_CONFLICT,
                detail=duplicate_client_payload(existing),
            )

    if "assigned_manager_id" in updates:
        if user_owns_created_clients(current_user):
            new_manager_id = updates["assigned_manager_id"]
            if new_manager_id != current_user.id:
                raise HTTPException(
                    status_code=status.HTTP_403_FORBIDDEN,
                    detail="Менеджер может только закрепить клиента за собой",
                )
            if (
                client.assigned_manager_id is not None
                and client.assigned_manager_id != current_user.id
            ):
                raise HTTPException(
                    status_code=status.HTTP_403_FORBIDDEN,
                    detail="Клиент уже закреплён за другим менеджером",
                )
        elif updates["assigned_manager_id"] is not None:
            get_organization_user(
                db,
                user_id=updates["assigned_manager_id"],
                organization_id=current_user.organization_id,
            )

    for field, value in updates.items():
        old_value = getattr(client, field)
        if old_value != value:
            log_audit(
                db,
                user=current_user,
                entity_type="client",
                entity_id=client.id,
                action=AuditAction.UPDATE,
                field_name=field,
                old_value=old_value,
                new_value=value,
            )
            setattr(client, field, value)

    if "contract_date" in updates:
        rebuild_schedule_dates_from_contract(db, client)

    if check_recognition:
        on_client_change(db, current_user, client, was_recognized=was_recognized)

    if updates.get("status") == ClientStatus.CANCELLED:
        from app.services.schedule_management import clear_overdue_for_cancelled_client

        clear_overdue_for_cancelled_client(db, client.id)

    db.commit()
    db.refresh(client)
    return _to_client_response(client, db)


def _apply_manager_first_commission(
    db: Session,
    *,
    client: Client,
    collected: bool,
    current_user: User,
) -> bool:
    if client.engagement_stage != EngagementStage.BANKRUPTCY:
        raise HTTPException(
            status_code=status.HTTP_400_BAD_REQUEST,
            detail="Менеджерские 10 000 ₽ относятся только к клиентам на этапе банкротства",
        )
    if client.contract_date < MANAGER_FIRST_COMMISSION_SINCE:
        raise HTTPException(
            status_code=status.HTTP_400_BAD_REQUEST,
            detail="Менеджерские 10 000 ₽ учитываются только с октября 2026",
        )
    if collected == client.manager_first_commission_collected:
        return False

    old_value = client.manager_first_commission_collected
    client.manager_first_commission_collected = collected
    if collected:
        client.manager_first_commission_collected_at = datetime.now(timezone.utc)
        client.manager_first_commission_collected_by = current_user.id
    else:
        client.manager_first_commission_collected_at = None
        client.manager_first_commission_collected_by = None

    log_audit(
        db,
        user=current_user,
        entity_type="client",
        entity_id=client.id,
        action=AuditAction.UPDATE,
        field_name="manager_first_commission_collected",
        old_value=old_value,
        new_value=collected,
    )
    return True


@router.patch("/{client_id}/manager-first-commission", response_model=ClientResponse)
def update_manager_first_commission(
    client_id: UUID,
    payload: ManagerFirstCommissionUpdate,
    current_user: User = Depends(require_owner),
    db: Session = Depends(get_db),
) -> ClientResponse:
    client = get_organization_client(
        db,
        client_id=client_id,
        organization_id=current_user.organization_id,
    )
    _apply_manager_first_commission(
        db,
        client=client,
        collected=payload.collected,
        current_user=current_user,
    )
    db.commit()
    db.refresh(client)
    return _to_client_response(client, db)


@router.post("/manager-first-commission/bulk", response_model=ManagerFirstCommissionBulkResult)
def bulk_update_manager_first_commission(
    payload: ManagerFirstCommissionBulkUpdate,
    current_user: User = Depends(require_owner),
    db: Session = Depends(get_db),
) -> ManagerFirstCommissionBulkResult:
    if not payload.client_ids:
        return ManagerFirstCommissionBulkResult(updated_count=0)

    clients = list(
        db.scalars(
            select(Client).where(
                Client.organization_id == current_user.organization_id,
                Client.is_deleted.is_(False),
                Client.id.in_(payload.client_ids),
            )
        )
    )
    found_ids = {client.id for client in clients}
    missing = [str(client_id) for client_id in payload.client_ids if client_id not in found_ids]
    if missing:
        raise HTTPException(
            status_code=status.HTTP_404_NOT_FOUND,
            detail=f"Клиенты не найдены: {', '.join(missing[:5])}",
        )

    updated_count = 0
    for client in clients:
        if _apply_manager_first_commission(
            db,
            client=client,
            collected=payload.collected,
            current_user=current_user,
        ):
            updated_count += 1

    db.commit()
    return ManagerFirstCommissionBulkResult(updated_count=updated_count)


@router.delete("/{client_id}", status_code=status.HTTP_204_NO_CONTENT)
def delete_client(
    client_id: UUID,
    current_user: User = Depends(require_owner),
    db: Session = Depends(get_db),
) -> None:
    set_client_archived(db, current_user, client_id, archived=True)
