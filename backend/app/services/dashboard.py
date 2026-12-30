from calendar import monthrange
from dataclasses import dataclass
from datetime import date
from decimal import Decimal

from sqlalchemy import Select, func, select
from sqlalchemy.orm import Session

from app.models.civil_case import CivilCase, CivilCasePayment
from app.models.client import Client
from app.models.enums import ClientStatus, EngagementStage, TaskStatus, UserRole
from app.models.installment_plan import InstallmentPlan
from app.models.manager_task import ManagerTask
from app.models.payment import Payment
from app.models.payment_schedule import PaymentSchedule
from app.models.user import User
from app.schemas.dashboard import (
    DashboardClientRef,
    DashboardOverdueClientItem,
    DashboardSummary,
    DocumentCollectionBreakdown,
    MandatoryPaymentBreakdown,
)
from app.services.access import apply_client_visibility_filter, clients_overdue_map
from app.services.cash_balance import get_cash_balance
from app.services.document_collection_stats import (
    count_contracts_signed_in_period,
    get_document_collection_paid_totals,
)
from app.services.mandatory_payment_stats import (
    MandatoryPaymentTotals,
    breakdown_from_totals,
    get_clients_missing_deposit,
    get_mandatory_paid_totals,
    get_mandatory_pending_totals,
)
from app.services.client_finances import contract_totals_by_client, sum_active_contract_totals
from app.services.expense_totals import monthly_expenses_total, paid_fixed_expenses_total
from app.services.overdues import clients_overdue_summaries, total_overdue_amount
from app.services.phone import month_bounds
from app.services.payroll import monthly_budget
from app.core.time import local_today
from app.services.schedule_dates import effective_due_date, is_schedule_overdue


def _month_bounds(today: date) -> tuple[date, date]:
    month_start = today.replace(day=1)
    _, last_day = monthrange(today.year, today.month)
    month_end = today.replace(day=last_day)
    return month_start, month_end


def _resolve_period(month: str | None, today: date) -> tuple[str, date, date, bool]:
    """Границы отчётного месяца: выбранного вручную или текущего."""
    current_key = today.strftime("%Y-%m")
    if not month:
        month_start, month_end = _month_bounds(today)
        return current_key, month_start, month_end, True

    month_start, month_end = month_bounds(month)
    return month, month_start, month_end, month == current_key


def _visible_clients_stmt(user: User) -> Select:
    stmt = select(Client).where(Client.is_deleted.is_(False))
    return apply_client_visibility_filter(stmt, user, include_archived=user.role == UserRole.OWNER)


def _schedule_remainder(planned: Decimal, paid: Decimal) -> Decimal:
    diff = planned - paid
    return diff if diff > Decimal("0.00") else Decimal("0.00")


def _to_breakdown(totals: MandatoryPaymentTotals) -> MandatoryPaymentBreakdown:
    return breakdown_from_totals(totals)


def _empty_breakdown() -> MandatoryPaymentBreakdown:
    return _to_breakdown(
        MandatoryPaymentTotals(
            deposit=Decimal("0.00"),
            financial_management=Decimal("0.00"),
            court_fee=Decimal("0.00"),
        )
    )


def _empty_document_collection() -> DocumentCollectionBreakdown:
    return DocumentCollectionBreakdown(
        collection_cash=Decimal("0.00"),
        notary_fee=Decimal("0.00"),
        manager_commission=Decimal("0.00"),
        paid_count=0,
    )


def _to_document_collection_breakdown(totals) -> DocumentCollectionBreakdown:
    return DocumentCollectionBreakdown(
        collection_cash=totals.collection_cash,
        notary_fee=totals.notary_fee,
        manager_commission=totals.manager_commission,
        paid_count=totals.paid_count,
    )


@dataclass(frozen=True)
class CivilIncomeStats:
    cases_total: int = 0
    cases_this_month: int = 0
    income_total: Decimal = Decimal("0.00")
    income_this_month: Decimal = Decimal("0.00")


def _as_money(value) -> Decimal:
    if value is None:
        return Decimal("0.00")
    if isinstance(value, Decimal):
        return value
    return Decimal(str(value))


def get_civil_income_stats(
    db: Session,
    organization_id,
    *,
    month_start: date,
    month_end: date,
) -> CivilIncomeStats:
    org_filter = CivilCase.organization_id == organization_id
    cases_total = db.scalar(select(func.count()).select_from(CivilCase).where(org_filter)) or 0
    cases_this_month = (
        db.scalar(
            select(func.count())
            .select_from(CivilCase)
            .where(
                org_filter,
                CivilCase.appeal_date >= month_start,
                CivilCase.appeal_date <= month_end,
            )
        )
        or 0
    )
    # Доход — только фактические оплаты, по дате оплаты, а не цена дела.
    paid_filter = CivilCasePayment.organization_id == organization_id
    paid_sum = select(func.coalesce(func.sum(CivilCasePayment.amount), 0))
    income_total = _as_money(db.scalar(paid_sum.where(paid_filter)))
    income_this_month = _as_money(
        db.scalar(
            paid_sum.where(
                paid_filter,
                CivilCasePayment.payment_date >= month_start,
                CivilCasePayment.payment_date <= month_end,
            )
        )
    )
    return CivilIncomeStats(
        cases_total=int(cases_total),
        cases_this_month=int(cases_this_month),
        income_total=income_total,
        income_this_month=income_this_month,
    )


def _count_open_tasks(db: Session, user: User, client_ids: list) -> int:
    if not client_ids:
        return 0

    stmt = (
        select(func.count())
        .select_from(ManagerTask)
        .where(
            ManagerTask.organization_id == user.organization_id,
            ManagerTask.status == TaskStatus.OPEN,
            ManagerTask.client_id.in_(client_ids),
        )
    )
    if user.role == UserRole.MANAGER:
        stmt = stmt.where(ManagerTask.assigned_manager_id == user.id)

    return db.scalar(stmt) or 0


def _build_overdue_clients_preview(
    db: Session,
    clients: list[Client],
    overdue_map: dict,
    *,
    limit: int = 10,
) -> list[DashboardOverdueClientItem]:
    overdue_clients = [client for client in clients if overdue_map.get(client.id, False)]
    summaries = clients_overdue_summaries(db, [client.id for client in overdue_clients])
    overdue_clients.sort(
        key=lambda client: (
            -(summaries.get(client.id, {}).get("overdue_days") or 0),
            client.full_name.lower(),
        )
    )
    preview_clients = overdue_clients[:limit]
    contract_totals = contract_totals_by_client(db, [client.id for client in preview_clients])

    return [
        DashboardOverdueClientItem(
            id=client.id,
            full_name=client.full_name,
            phone=client.phone,
            contract_date=client.contract_date,
            status=client.status,
            contract_total=contract_totals.get(client.id),
            overdue_amount=(summaries.get(client.id) or {}).get("overdue_amount"),
            overdue_days=(summaries.get(client.id) or {}).get("overdue_days"),
            promised_pay_date=(summaries.get(client.id) or {}).get("promised_pay_date"),
        )
        for client in preview_clients
    ]


def _dashboard_activity_fields(
    db: Session,
    user: User,
    clients: list[Client],
    overdue_map: dict,
) -> tuple[int, list[DashboardOverdueClientItem]]:
    if user.role not in (UserRole.OWNER, UserRole.MANAGER, UserRole.HEAD_MANAGER):
        return 0, []

    client_ids = [client.id for client in clients]
    return (
        _count_open_tasks(db, user, client_ids),
        _build_overdue_clients_preview(db, clients, overdue_map),
    )


def get_dashboard_summary(
    db: Session,
    user: User,
    *,
    month: str | None = None,
) -> DashboardSummary:
    today = local_today()
    period_month, month_start, month_end, is_current_month = _resolve_period(month, today)

    if user.role == UserRole.OPERATOR:
        empty = _empty_breakdown()
        empty_collection = _empty_document_collection()
        return DashboardSummary(
            period_month=period_month,
            is_current_month=is_current_month,
            clients_total=0,
            clients_active=0,
            clients_overdue=0,
            expected_this_month=Decimal("0.00"),
            collected_this_month=Decimal("0.00"),
            cash_received_this_month=Decimal("0.00"),
            overdue_amount=Decimal("0.00"),
            total_remainder=Decimal("0.00"),
            total_collected=Decimal("0.00"),
            active_contract_total=Decimal("0.00"),
            monthly_expenses=Decimal("0.00"),
            fixed_monthly_expenses=Decimal("0.00"),
            one_time_expenses_this_month=Decimal("0.00"),
            mandatory_paid_total=empty,
            mandatory_paid_this_month=empty,
            document_collection_total=empty_collection,
            document_collection_this_month=empty_collection,
            contracts_signed_this_month=0,
            org_profit_total=Decimal("0.00"),
            net_profit_this_month=Decimal("0.00"),
        )

    # Архив влияет на рабочую очередь и прогноз, но не на поступления и выплаты.
    ledger_clients = list(db.scalars(_visible_clients_stmt(user)))
    ledger_ids = [client.id for client in ledger_clients]
    clients = [client for client in ledger_clients if getattr(client, "archived_at", None) is None]
    active_clients = [client for client in clients if client.status == ClientStatus.ACTIVE]
    client_ids = [client.id for client in clients]
    clients_new_this_month = sum(
        1 for client in clients if month_start <= client.contract_date <= month_end
    )
    collection_in_progress = sum(
        1
        for client in clients
        if client.engagement_stage == EngagementStage.DOCUMENT_COLLECTION
    )
    overdue_map = clients_overdue_map(db, client_ids)
    overdue_summaries = clients_overdue_summaries(db, client_ids, today=today)
    # Сумма и счётчик — из того же источника, что /overdues и дашборд коллектора.
    clients_overdue = len(overdue_summaries)
    overdue_amount = total_overdue_amount(overdue_summaries)
    open_tasks_count, overdue_clients_preview = _dashboard_activity_fields(
        db,
        user,
        clients,
        overdue_map,
    )
    empty = _empty_breakdown()
    empty_collection = _empty_document_collection()

    if user.role != UserRole.OWNER:
        return DashboardSummary(
            period_month=period_month,
            is_current_month=is_current_month,
            clients_total=len(clients),
            clients_active=len(active_clients),
            clients_overdue=clients_overdue,
            clients_new_this_month=clients_new_this_month,
            collection_in_progress=collection_in_progress,
            expected_this_month=Decimal("0.00"),
            collectable_by_month_end=Decimal("0.00"),
            collected_this_month=Decimal("0.00"),
            cash_received_this_month=Decimal("0.00"),
            overdue_amount=overdue_amount,
            total_remainder=Decimal("0.00"),
            total_collected=Decimal("0.00"),
            active_contract_total=Decimal("0.00"),
            monthly_expenses=Decimal("0.00"),
            fixed_monthly_expenses=Decimal("0.00"),
            one_time_expenses_this_month=Decimal("0.00"),
            mandatory_paid_total=empty,
            mandatory_paid_this_month=empty,
            document_collection_total=empty_collection,
            document_collection_this_month=empty_collection,
            contracts_signed_this_month=0,
            org_profit_total=Decimal("0.00"),
            net_profit_this_month=Decimal("0.00"),
            civil_cases_total=0,
            civil_cases_this_month=0,
            civil_income_total=Decimal("0.00"),
            civil_income_this_month=Decimal("0.00"),
            open_tasks_count=open_tasks_count,
            overdue_clients_preview=overdue_clients_preview,
        )

    monthly_expenses, fixed_monthly_expenses, one_time_expenses_this_month = monthly_expenses_total(
        db,
        user.organization_id,
        month_start=month_start,
        month_end=month_end,
    )

    active_contract_total = sum_active_contract_totals(db, clients)

    expected_this_month = Decimal("0.00")
    total_remainder = Decimal("0.00")

    if client_ids:
        schedule_rows = db.execute(
            select(InstallmentPlan.client_id, PaymentSchedule)
            .join(PaymentSchedule, PaymentSchedule.installment_plan_id == InstallmentPlan.id)
            .where(InstallmentPlan.client_id.in_(client_ids), InstallmentPlan.is_current())
        )

        for _client_id, item in schedule_rows:
            remainder = _schedule_remainder(item.planned_amount, item.paid_amount)
            if remainder <= Decimal("0.00"):
                continue

            total_remainder += remainder

            due = effective_due_date(item)
            if month_start <= due <= month_end and not (
                is_current_month and _client_id in overdue_summaries and is_schedule_overdue(item, today)
            ):
                expected_this_month += remainder

    # Взносы с согласованным числом могут перейти в просрочку в этом же месяце.
    collectable_by_month_end = (
        expected_this_month + overdue_amount
        if is_current_month
        else expected_this_month
    )

    collected_this_month = Decimal("0.00")
    total_collected = Decimal("0.00")

    if ledger_ids:
        payments = list(
            db.scalars(
                select(Payment).where(
                    Payment.client_id.in_(ledger_ids),
                    Payment.is_deleted.is_(False),
                )
            )
        )

        for payment in payments:
            signed_amount = -payment.amount if payment.is_refund else payment.amount
            total_collected += signed_amount
            if month_start <= payment.payment_date <= month_end:
                collected_this_month += signed_amount

    mandatory_paid_total = _to_breakdown(get_mandatory_paid_totals(db, ledger_ids))
    mandatory_paid_this_month = _to_breakdown(
        get_mandatory_paid_totals(
            db,
            ledger_ids,
            date_from=month_start,
            date_to=month_end,
        )
    )

    document_collection_total = _to_document_collection_breakdown(
        get_document_collection_paid_totals(db, ledger_ids)
    )
    document_collection_this_month = _to_document_collection_breakdown(
        get_document_collection_paid_totals(
            db,
            ledger_ids,
            date_from=month_start,
            date_to=month_end,
        )
    )
    cash_received_this_month = (
        collected_this_month + document_collection_this_month.collection_cash
    )
    contracts_signed_this_month = count_contracts_signed_in_period(
        db,
        ledger_ids,
        date_from=month_start,
        date_to=month_end,
    )

    org_profit_total = (
        total_collected
        + document_collection_total.collection_cash
        - mandatory_paid_total.total
    )
    net_profit_this_month = (
        collected_this_month
        + document_collection_this_month.collection_cash
        - mandatory_paid_this_month.total
        - monthly_expenses
    )
    civil_income = get_civil_income_stats(
        db,
        user.organization_id,
        month_start=month_start,
        month_end=month_end,
    )

    cash_balance = get_cash_balance(db, user.organization_id, period_month)
    cash_opening_balance = (
        cash_balance.opening_amount if cash_balance is not None else Decimal("0.00")
    )

    # Выданное в декабре за ноябрь уменьшает декабрьскую кассу, но ноябрьский план.
    expenses_paid_this_month = paid_fixed_expenses_total(
        db,
        user.organization_id,
        month_start=month_start,
        month_end=month_end,
        include_one_time=True,
    )
    expenses_remaining_this_month = sum(
        (line.pending for line in monthly_budget(db, user.organization_id, month_start, local_today())),
        Decimal("0.00"),
    )
    cash_in_this_month = cash_received_this_month + civil_income.income_this_month
    cash_on_hand = (
        cash_opening_balance
        + cash_in_this_month
        - mandatory_paid_this_month.total
        - expenses_paid_this_month
    )
    # «К отдаче» — только по договорам, заключённым в этом месяце: у старых
    # клиентов депозит и фин. управление обычно уже отданы, просто не отмечены.
    # Если всё же отдали за старого клиента, это попадёт в «отдано» по дате выплаты.
    # Отказники не должны висеть долгом.
    month_contract_client_ids = [
        client.id
        for client in ledger_clients
        if client.status != ClientStatus.CANCELLED
        and client.engagement_stage == EngagementStage.BANKRUPTCY
        and client.contract_date is not None
        and month_start <= client.contract_date <= month_end
    ]
    mandatory_pending = _to_breakdown(get_mandatory_pending_totals(db, month_contract_client_ids))
    missing_deposit_ids = set(get_clients_missing_deposit(db, month_contract_client_ids))
    deposit_missing_preview = [
        DashboardClientRef(id=client.id, full_name=client.full_name)
        for client in clients
        if client.id in missing_deposit_ids
    ][:10]

    cash_forecast_end = (
        cash_on_hand
        + collectable_by_month_end
        - expenses_remaining_this_month
        - mandatory_pending.total
    )
    month_net_flow = cash_in_this_month - mandatory_paid_this_month.total - expenses_paid_this_month
    month_net_forecast = (
        month_net_flow
        + collectable_by_month_end
        - mandatory_pending.total
        - expenses_remaining_this_month
    )

    return DashboardSummary(
        period_month=period_month,
        is_current_month=is_current_month,
        clients_total=len(clients),
        clients_active=len(active_clients),
        clients_overdue=clients_overdue,
        clients_new_this_month=clients_new_this_month,
        collection_in_progress=collection_in_progress,
        expected_this_month=expected_this_month,
        collectable_by_month_end=collectable_by_month_end,
        collected_this_month=collected_this_month,
        cash_received_this_month=cash_received_this_month,
        overdue_amount=overdue_amount,
        total_remainder=total_remainder,
        total_collected=total_collected,
        active_contract_total=active_contract_total,
        monthly_expenses=monthly_expenses,
        fixed_monthly_expenses=fixed_monthly_expenses,
        one_time_expenses_this_month=one_time_expenses_this_month,
        mandatory_paid_total=mandatory_paid_total,
        mandatory_paid_this_month=mandatory_paid_this_month,
        document_collection_total=document_collection_total,
        document_collection_this_month=document_collection_this_month,
        contracts_signed_this_month=contracts_signed_this_month,
        org_profit_total=org_profit_total,
        net_profit_this_month=net_profit_this_month,
        cash_opening_balance=cash_opening_balance,
        cash_opening_is_set=cash_balance is not None,
        cash_opening_comment=cash_balance.comment if cash_balance is not None else None,
        cash_in_this_month=cash_in_this_month,
        expenses_paid_this_month=expenses_paid_this_month,
        expenses_remaining_this_month=expenses_remaining_this_month,
        cash_on_hand=cash_on_hand,
        cash_forecast_end=cash_forecast_end,
        month_net_flow=month_net_flow,
        month_net_forecast=month_net_forecast,
        mandatory_pending=mandatory_pending,
        deposit_missing_count=len(missing_deposit_ids),
        deposit_missing_preview=deposit_missing_preview,
        civil_cases_total=civil_income.cases_total,
        civil_cases_this_month=civil_income.cases_this_month,
        civil_income_total=civil_income.income_total,
        civil_income_this_month=civil_income.income_this_month,
        open_tasks_count=open_tasks_count,
        overdue_clients_preview=overdue_clients_preview,
    )
