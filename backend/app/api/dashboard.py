from datetime import date

from fastapi import APIRouter, Depends, Query
from sqlalchemy.orm import Session

from app.api.deps import get_current_active_user, require_overdue_staff, require_owner
from app.core.database import get_db
from app.models.enums import AuditAction
from app.models.user import User
from app.schemas.collector_dashboard import CollectorDashboard
from app.schemas.dashboard import (
    CashBalanceActualUpdate,
    CashBalanceCarryForward,
    CashBalanceResponse,
    CashBalanceUpdate,
    CashDayCountUpdate,
    CashDayReport,
    DashboardSummary,
)
from app.services.audit import log_audit
from app.services.cash_balance import (
    get_cash_balance,
    next_month_key,
    opening_from_actual_cash,
    set_cash_balance,
)
from app.services.collector_dashboard import get_collector_dashboard
from app.services.cash_day import cash_day_report, save_cash_day_count
from app.services.dashboard import get_dashboard_summary
from app.services.owner_overview import OwnerOverview, owner_overview

router = APIRouter()


@router.get("/summary", response_model=DashboardSummary)
def dashboard_summary(
    month: str | None = Query(default=None, pattern=r"^\d{4}-\d{2}$"),
    current_user: User = Depends(get_current_active_user),
    db: Session = Depends(get_db),
) -> DashboardSummary:
    return get_dashboard_summary(db, current_user, month=month)


@router.get("/overview")
def get_owner_overview(
    month: str = Query(pattern=r"^[1-9]\d{3}-(0[1-9]|1[0-2])$"),
    current_user: User = Depends(require_owner),
    db: Session = Depends(get_db),
) -> OwnerOverview:
    return owner_overview(db, current_user, month)


@router.get("/cash-day", response_model=CashDayReport)
def get_cash_day(
    day: date = Query(),
    current_user: User = Depends(require_owner),
    db: Session = Depends(get_db),
) -> CashDayReport:
    return cash_day_report(db, current_user, day)


@router.put("/cash-day", response_model=CashDayReport)
def put_cash_day(
    payload: CashDayCountUpdate,
    current_user: User = Depends(require_owner),
    db: Session = Depends(get_db),
) -> CashDayReport:
    return save_cash_day_count(
        db,
        current_user,
        day=payload.day,
        counted_amount=payload.counted_amount,
        note=payload.note,
        action=payload.action,
        reason=payload.reason,
        token=payload.token,
    )


@router.get("/collector", response_model=CollectorDashboard)
def collector_dashboard(
    month: str | None = Query(default=None, pattern=r"^\d{4}-\d{2}$"),
    current_user: User = Depends(require_overdue_staff),
    db: Session = Depends(get_db),
) -> CollectorDashboard:
    return get_collector_dashboard(db, current_user, month=month)


def _save_balance(
    db: Session,
    current_user: User,
    *,
    month: str,
    opening_amount,
    comment: str | None,
) -> CashBalanceResponse:
    existing = get_cash_balance(db, current_user.organization_id, month)
    old_amount = existing.opening_amount if existing is not None else None

    balance = set_cash_balance(
        db,
        current_user.organization_id,
        month,
        opening_amount=opening_amount,
        comment=comment,
        updated_by=current_user.id,
    )

    if old_amount != balance.opening_amount:
        log_audit(
            db,
            user=current_user,
            entity_type="cash_balance",
            entity_id=balance.id,
            action=AuditAction.CREATE if existing is None else AuditAction.UPDATE,
            field_name="opening_amount",
            old_value=old_amount,
            new_value=balance.opening_amount,
        )
    db.commit()
    db.refresh(balance)
    return CashBalanceResponse(
        month=month,
        opening_amount=balance.opening_amount,
        comment=balance.comment,
    )


@router.put("/cash-balance", response_model=CashBalanceResponse)
def update_cash_balance(
    payload: CashBalanceUpdate,
    current_user: User = Depends(require_owner),
    db: Session = Depends(get_db),
) -> CashBalanceResponse:
    return _save_balance(
        db,
        current_user,
        month=payload.month,
        opening_amount=payload.opening_amount,
        comment=payload.comment,
    )


@router.put("/cash-balance/actual", response_model=CashBalanceResponse)
def update_cash_balance_actual(
    payload: CashBalanceActualUpdate,
    current_user: User = Depends(require_owner),
    db: Session = Depends(get_db),
) -> CashBalanceResponse:
    """Актуализировать «сейчас в кассе»: пересчитывает остаток на начало месяца.

    Нужно, когда были неучтённые траты/приходы и расчётная касса разъехалась
    с реальной. opening = actual − (поступления − выплаты за месяц).
    """
    summary = get_dashboard_summary(db, current_user, month=payload.month)
    opening_amount = opening_from_actual_cash(
        payload.actual_amount,
        cash_in=summary.cash_in_this_month,
        mandatory_paid=summary.mandatory_paid_this_month.total,
        expenses_paid=summary.expenses_paid_this_month,
    )
    comment = payload.comment
    if not comment:
        comment = (
            f"Актуализация кассы: факт {payload.actual_amount} ₽ "
            f"(было расчётно {summary.cash_on_hand} ₽)"
        )

    response = _save_balance(
        db,
        current_user,
        month=payload.month,
        opening_amount=opening_amount,
        comment=comment,
    )
    response.cash_on_hand = payload.actual_amount
    return response


@router.post("/cash-balance/carry-forward", response_model=CashBalanceResponse)
def carry_forward_cash_balance(
    payload: CashBalanceCarryForward,
    current_user: User = Depends(require_owner),
    db: Session = Depends(get_db),
) -> CashBalanceResponse:
    """Остаток на конец месяца становится остатком на начало следующего."""
    summary = get_dashboard_summary(db, current_user, month=payload.month)
    target_month = next_month_key(payload.month)

    return _save_balance(
        db,
        current_user,
        month=target_month,
        opening_amount=summary.cash_on_hand,
        comment=f"Перенос остатка за {payload.month}",
    )
