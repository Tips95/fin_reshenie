from datetime import date
from uuid import UUID

from fastapi import APIRouter, Depends, HTTPException, Query, status
from sqlalchemy import select
from sqlalchemy.orm import Session

from app.api.deps import require_owner
from app.core.database import get_db
from app.models.enums import AuditAction, ExpenseCategory, ExpenseGroup
from app.models.expense_payment import ExpensePayment
from app.models.one_time_expense import OneTimeExpense
from app.models.operation import OperationReceipt
from app.models.organization import Organization
from app.models.operating_expense import ExpenseBudget, OperatingExpense
from app.models.user import User
from app.schemas.expense_payment import (
    ExpensePaymentCreate,
    ExpensePaymentListResponse,
    ExpensePaymentResponse,
    ExpensePaymentUpdate,
)
from app.schemas.one_time_expense import (
    OneTimeExpenseCreate,
    OneTimeExpenseListResponse,
    OneTimeExpenseResponse,
    OneTimeExpenseUpdate,
)
from app.schemas.operating_expense import (
    OperatingExpenseCreate,
    OperatingExpenseResponse,
    OperatingExpenseUpdate,
)
from app.services.audit import log_audit
from app.services.cash_day import notify_cash_correction
from app.services.expense_totals import expense_plan
from app.services.payouts import check_salary_payment, lock_payouts
from app.services.phone import month_bounds

router = APIRouter()


def get_organization_expense(
    db: Session,
    *,
    expense_id: UUID,
    organization_id: UUID,
) -> OperatingExpense:
    expense = db.scalar(select(OperatingExpense).where(
        OperatingExpense.id == expense_id, OperatingExpense.organization_id == organization_id,
    ).with_for_update())
    if expense is None:
        raise HTTPException(status_code=status.HTTP_404_NOT_FOUND, detail="Расход не найден")
    return expense


def get_organization_payment(
    db: Session,
    *,
    payment_id: UUID,
    organization_id: UUID,
) -> ExpensePayment:
    stmt = (
        select(ExpensePayment)
        .join(OperatingExpense, OperatingExpense.id == ExpensePayment.expense_id)
        .where(
            ExpensePayment.id == payment_id,
            OperatingExpense.organization_id == organization_id,
        )
    )
    payment = db.scalar(stmt)
    if payment is None:
        raise HTTPException(status_code=status.HTTP_404_NOT_FOUND, detail="Выплата не найдена")
    return payment


def _default_expense_group(category: ExpenseCategory) -> ExpenseGroup:
    if category == ExpenseCategory.SALARY:
        return ExpenseGroup.SALARY_PROJECT
    return ExpenseGroup.PRODUCTION


def get_organization_one_time_expense(
    db: Session,
    *,
    expense_id: UUID,
    organization_id: UUID,
) -> OneTimeExpense:
    expense = db.get(OneTimeExpense, expense_id)
    if expense is None or expense.organization_id != organization_id:
        raise HTTPException(status_code=status.HTTP_404_NOT_FOUND, detail="Разовый расход не найден")
    return expense


def _normalize_period_month(value: date) -> date:
    return value.replace(day=1)


def _budget_month(period_month: str | None) -> date:
    if period_month is None:
        return date.today().replace(day=1)
    try:
        return date.fromisoformat(f"{period_month}-01")
    except ValueError:
        raise HTTPException(422, "Укажите месяц в формате ГГГГ-ММ") from None


def _response(expense: OperatingExpense, budget: ExpenseBudget | None) -> OperatingExpenseResponse:
    item = OperatingExpenseResponse.model_validate(expense)
    if budget is not None:
        item.amount = budget.amount
        item.is_active = budget.is_active
    return item


@router.get("", response_model=list[OperatingExpenseResponse])
def list_operating_expenses(
    current_user: User = Depends(require_owner),
    db: Session = Depends(get_db),
    period_month: str | None = None,
) -> list[OperatingExpenseResponse]:
    stmt = expense_plan(current_user.organization_id, _budget_month(period_month)).order_by(
        OperatingExpense.sort_order, OperatingExpense.name
    )
    return [_response(expense, budget) for expense, budget in db.execute(stmt)]


@router.post("", response_model=OperatingExpenseResponse, status_code=status.HTTP_201_CREATED)
def create_operating_expense(
    payload: OperatingExpenseCreate,
    current_user: User = Depends(require_owner),
    db: Session = Depends(get_db),
    period_month: str | None = None,
) -> OperatingExpense:
    month = _budget_month(period_month)
    data = payload.model_dump()
    group = _default_expense_group(payload.category)
    if "expense_group" in payload.model_fields_set and payload.expense_group != group:
        raise HTTPException(422, "Категория не соответствует группе расходов")
    data["expense_group"] = group
    if group == ExpenseGroup.PRODUCTION:
        data["pay_day"] = None
    expense = OperatingExpense(
        organization_id=current_user.organization_id,
        **data,
    )
    db.add(expense)
    db.flush()
    db.add(ExpenseBudget(
        expense_id=expense.id, effective_month=month, amount=expense.amount, is_active=expense.is_active
    ))

    log_audit(
        db,
        user=current_user,
        entity_type="operating_expense",
        entity_id=expense.id,
        action=AuditAction.CREATE,
    )
    db.commit()
    db.refresh(expense)
    return expense


@router.get("/payments", response_model=list[ExpensePaymentListResponse])
def list_expense_payments(
    period_month: str | None = Query(default=None, pattern=r"^\d{4}-\d{2}$"),
    expense_group: ExpenseGroup | None = Query(default=None),
    current_user: User = Depends(require_owner),
    db: Session = Depends(get_db),
) -> list[ExpensePaymentListResponse]:
    stmt = (
        select(
            ExpensePayment,
            OperatingExpense.name,
            OperatingExpense.expense_group,
            User.full_name,
        )
        .join(OperatingExpense, OperatingExpense.id == ExpensePayment.expense_id)
        .join(User, User.id == ExpensePayment.created_by)
        .where(OperatingExpense.organization_id == current_user.organization_id)
        .order_by(ExpensePayment.created_at.desc(), ExpensePayment.period_month.desc(), ExpensePayment.payment_date.desc())
    )
    if period_month:
        start, end = month_bounds(period_month)
        stmt = stmt.where(ExpensePayment.period_month >= start, ExpensePayment.period_month <= end)
    if expense_group:
        stmt = stmt.where(OperatingExpense.expense_group == expense_group)

    rows = db.execute(stmt).all()
    return [
        ExpensePaymentListResponse(
            id=payment.id,
            expense_id=payment.expense_id,
            amount=payment.amount,
            payment_date=payment.payment_date,
            period_month=payment.period_month,
            comment=payment.comment,
            created_by=payment.created_by,
            created_at=payment.created_at,
            expense_name=expense_name,
            expense_group=expense_group_value,
            created_by_name=created_by_name,
        )
        for payment, expense_name, expense_group_value, created_by_name in rows
    ]


@router.post(
    "/{expense_id}/payments",
    response_model=ExpensePaymentResponse,
    status_code=status.HTTP_201_CREATED,
)
def create_expense_payment(
    expense_id: UUID,
    payload: ExpensePaymentCreate,
    current_user: User = Depends(require_owner),
    db: Session = Depends(get_db),
) -> ExpensePayment:
    lock_payouts(db, current_user)
    expense = get_organization_expense(
        db, expense_id=expense_id, organization_id=current_user.organization_id
    )
    period = _normalize_period_month(payload.period_month)
    if expense.category == ExpenseCategory.SALARY or expense.expense_group == ExpenseGroup.SALARY_PROJECT:
        check_salary_payment(db, expense, period, payload.amount)
    payment = ExpensePayment(
        expense_id=expense.id,
        amount=payload.amount,
        payment_date=payload.payment_date,
        period_month=period,
        comment=payload.comment,
        created_by=current_user.id,
    )
    db.add(payment)
    db.flush()
    log_audit(
        db,
        user=current_user,
        entity_type="expense_payment",
        entity_id=payment.id,
        action=AuditAction.CREATE,
    )
    notify_cash_correction(db, current_user, payment.payment_date)
    db.commit()
    db.refresh(payment)
    return payment


@router.patch("/payments/{payment_id}", response_model=ExpensePaymentResponse)
def update_expense_payment(
    payment_id: UUID,
    payload: ExpensePaymentUpdate,
    current_user: User = Depends(require_owner),
    db: Session = Depends(get_db),
) -> ExpensePayment:
    lock_payouts(db, current_user)
    payment = get_organization_payment(
        db, payment_id=payment_id, organization_id=current_user.organization_id
    )
    expense = get_organization_expense(
        db, expense_id=payment.expense_id, organization_id=current_user.organization_id,
    )
    db.refresh(payment, with_for_update=True)
    previous_day = payment.payment_date
    updates = payload.model_dump(exclude_unset=True, exclude={"confirm_overpayment"})
    if any(v is None and k != "comment" for k, v in updates.items()):
        raise HTTPException(422, "Заполните сумму и дату выплаты")
    if "period_month" in updates:
        updates["period_month"] = _normalize_period_month(updates["period_month"])
    period = updates.get("period_month", payment.period_month)
    amount = updates.get("amount", payment.amount)
    if (expense.category == ExpenseCategory.SALARY or expense.expense_group == ExpenseGroup.SALARY_PROJECT) and (
        amount > payment.amount or period != payment.period_month
    ):
        check_salary_payment(db, expense, period, amount, editing=payment.id,
                             confirmed=payload.confirm_overpayment)

    for field, value in updates.items():
        old_value = getattr(payment, field)
        if old_value != value:
            log_audit(
                db,
                user=current_user,
                entity_type="expense_payment",
                entity_id=payment.id,
                action=AuditAction.UPDATE,
                field_name=field,
                old_value=old_value,
                new_value=value,
            )
            setattr(payment, field, value)

    if db.is_modified(payment):
        notify_cash_correction(db, current_user, previous_day, payment.payment_date)
    db.commit()
    db.refresh(payment)
    return payment


def _change_budget(
    db: Session, user: User, expense_id: UUID, month: date, updates: dict, *, deleting: bool = False
) -> OperatingExpenseResponse:
    expense = db.scalar(
        select(OperatingExpense).where(
            OperatingExpense.id == expense_id, OperatingExpense.organization_id == user.organization_id
        ).with_for_update()
    )
    if expense is None:
        raise HTTPException(404, "Расход не найден")
    category = updates.get("category", expense.category)
    group = updates.get("expense_group", expense.expense_group)
    if group != expense.expense_group or (category != expense.category and _default_expense_group(category) != group):
        raise HTTPException(422, "Нельзя менять группу действующей статьи. Добавьте новую статью в нужной группе.")
    versions = list(db.scalars(
        select(ExpenseBudget).where(ExpenseBudget.expense_id == expense_id)
        .order_by(ExpenseBudget.effective_month.desc())
    ))
    if not versions:
        # Стартовые шаблоны без версий прежде действовали во всех месяцах.
        baseline = ExpenseBudget(
            expense_id=expense.id, effective_month=date.min,
            amount=expense.amount, is_active=expense.is_active,
        )
        db.add(baseline)
        versions.append(baseline)
    current = next((row for row in versions if row.effective_month <= month), None)
    if current is None:
        raise HTTPException(409, "Статья ещё не действовала в выбранном месяце")

    for field, value in updates.items():
        if value is None and field != "pay_day":
            raise HTTPException(422, "Заполните обязательные поля статьи")
        target = current if field in ("amount", "is_active") else expense
        old_value = getattr(target, field)
        if old_value == value:
            continue
        if target is current and current.effective_month != month:
            current = ExpenseBudget(
                expense_id=expense.id, effective_month=month,
                amount=current.amount, is_active=current.is_active,
            )
            db.add(current)
            target = current
        log_audit(
            db, user=user, entity_type="operating_expense", entity_id=expense.id,
            action=AuditAction.DELETE if deleting else AuditAction.UPDATE,
            field_name=field, old_value=old_value, new_value=value,
        )
        setattr(target, field, value)

    # Не затираем более позднюю редакцию при исправлении старого периода.
    if month >= versions[0].effective_month:
        expense.amount, expense.is_active = current.amount, current.is_active
    db.commit()
    return _response(expense, current)


@router.patch("/{expense_id}", response_model=OperatingExpenseResponse)
def update_operating_expense(
    expense_id: UUID,
    payload: OperatingExpenseUpdate,
    current_user: User = Depends(require_owner),
    db: Session = Depends(get_db),
    period_month: str | None = None,
) -> OperatingExpenseResponse:
    return _change_budget(
        db, current_user, expense_id, _budget_month(period_month), payload.model_dump(exclude_unset=True)
    )


@router.delete("/{expense_id}", status_code=status.HTTP_204_NO_CONTENT)
def delete_operating_expense(
    expense_id: UUID,
    current_user: User = Depends(require_owner),
    db: Session = Depends(get_db),
    period_month: str | None = None,
) -> None:
    _change_budget(db, current_user, expense_id, _budget_month(period_month), {"is_active": False}, deleting=True)


@router.get("/one-time", response_model=list[OneTimeExpenseListResponse])
def list_one_time_expenses(
    period_month: str | None = Query(default=None, pattern=r"^\d{4}-\d{2}$"),
    current_user: User = Depends(require_owner),
    db: Session = Depends(get_db),
) -> list[OneTimeExpenseListResponse]:
    stmt = (
        select(OneTimeExpense, User.full_name)
        .join(User, User.id == OneTimeExpense.created_by)
        .where(OneTimeExpense.organization_id == current_user.organization_id)
        .order_by(OneTimeExpense.created_at.desc(), OneTimeExpense.period_month.desc(), OneTimeExpense.expense_date.desc())
    )
    if period_month:
        start, end = month_bounds(period_month)
        stmt = stmt.where(
            OneTimeExpense.period_month >= start,
            OneTimeExpense.period_month <= end,
        )

    rows = db.execute(stmt).all()
    return [
        OneTimeExpenseListResponse(
            id=expense.id,
            name=expense.name,
            amount=expense.amount,
            period_month=expense.period_month,
            expense_date=expense.expense_date,
            comment=expense.comment,
            created_by=expense.created_by,
            created_at=expense.created_at,
            created_by_name=created_by_name,
        )
        for expense, created_by_name in rows
    ]


@router.post(
    "/one-time",
    response_model=OneTimeExpenseResponse,
    status_code=status.HTTP_201_CREATED,
)
def create_one_time_expense(
    payload: OneTimeExpenseCreate,
    current_user: User = Depends(require_owner),
    db: Session = Depends(get_db),
) -> OneTimeExpense:
    org = current_user.organization_id
    lock_payouts(db, current_user)
    db.scalar(select(Organization.id).where(Organization.id == org).with_for_update())
    key = (org, "one_time", org, payload.operation_id)
    receipt = db.get(OperationReceipt, key)
    if receipt is not None:
        previous = db.get(OneTimeExpense, receipt.record_id)
        if (previous and previous.organization_id == org and previous.created_by == current_user.id
                and previous.name == payload.name.strip() and previous.amount == payload.amount
                and previous.period_month == _normalize_period_month(payload.period_month)
                and (payload.expense_date is None or previous.expense_date == payload.expense_date)
                and previous.comment == payload.comment):
            return previous
        raise HTTPException(409, "Расход уже сохранён, изменён или удалён. Проверьте список.")
    if not payload.name.strip():
        raise HTTPException(422, "Укажите название расхода")
    expense = OneTimeExpense(
        organization_id=org,
        name=payload.name.strip(),
        amount=payload.amount,
        period_month=_normalize_period_month(payload.period_month),
        expense_date=payload.expense_date or date.today(),
        comment=payload.comment,
        created_by=current_user.id,
    )
    db.add(expense)
    db.flush()
    db.add(OperationReceipt(organization_id=org, kind="one_time", scope_id=org,
                            operation_id=payload.operation_id, record_id=expense.id))
    log_audit(
        db,
        user=current_user,
        entity_type="one_time_expense",
        entity_id=expense.id,
        action=AuditAction.CREATE,
    )
    notify_cash_correction(db, current_user, expense.expense_date)
    db.commit()
    db.refresh(expense)
    return expense


@router.patch("/one-time/{expense_id}", response_model=OneTimeExpenseResponse)
def update_one_time_expense(
    expense_id: UUID,
    payload: OneTimeExpenseUpdate,
    current_user: User = Depends(require_owner),
    db: Session = Depends(get_db),
) -> OneTimeExpense:
    expense = get_organization_one_time_expense(
        db, expense_id=expense_id, organization_id=current_user.organization_id
    )
    previous_day = expense.expense_date
    updates = payload.model_dump(exclude_unset=True)
    if any(v is None and k != "comment" for k, v in updates.items()) or (
        "name" in updates and not updates["name"].strip()
    ):
        raise HTTPException(422, "Заполните название, сумму и дату расхода")
    if "name" in updates:
        updates["name"] = updates["name"].strip()
    if "period_month" in updates and updates["period_month"] is not None:
        updates["period_month"] = _normalize_period_month(updates["period_month"])

    for field, value in updates.items():
        old_value = getattr(expense, field)
        if old_value != value:
            log_audit(
                db,
                user=current_user,
                entity_type="one_time_expense",
                entity_id=expense.id,
                action=AuditAction.UPDATE,
                field_name=field,
                old_value=old_value,
                new_value=value,
            )
            setattr(expense, field, value)

    if db.is_modified(expense):
        notify_cash_correction(db, current_user, previous_day, expense.expense_date)
    db.commit()
    db.refresh(expense)
    return expense


@router.delete("/one-time/{expense_id}", status_code=status.HTTP_204_NO_CONTENT)
def delete_one_time_expense(
    expense_id: UUID,
    current_user: User = Depends(require_owner),
    db: Session = Depends(get_db),
) -> None:
    expense = get_organization_one_time_expense(
        db, expense_id=expense_id, organization_id=current_user.organization_id
    )
    log_audit(
        db,
        user=current_user,
        entity_type="one_time_expense",
        entity_id=expense.id,
        action=AuditAction.DELETE,
    )
    notify_cash_correction(db, current_user, expense.expense_date)
    db.delete(expense)
    db.commit()
