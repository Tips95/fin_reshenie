from __future__ import annotations

from decimal import Decimal
from uuid import UUID, uuid4

from fastapi import HTTPException, status
from sqlalchemy import or_, select, update
from sqlalchemy.orm import Session, joinedload, selectinload

from app.services.appointment_reminders import validate_appointment
from app.models.civil_case import CivilCase, CivilCaseDocument, CivilCaseMovement, CivilCasePayment
from app.models.client import CIVIL_CALL_CENTER_SHARE
from app.models.client_questionnaire import ClientQuestionnaire
from app.models.enums import (
    AuditAction,
    CivilCaseDocumentKind,
    CivilCaseStage,
    OrganizationType,
    UserRole,
    parse_user_role,
)
from app.models.user import User
from app.models.operation import OperationReceipt, AuditDetail
from app.services.cash_day import notify_cash_correction
from app.schemas.civil_case import (
    CivilCaseBrief,
    CivilCaseCreate,
    CivilCaseDocumentResponse,
    CivilCaseExecutorOption,
    CivilCaseMovementCreate,
    CivilCaseMovementResponse,
    CivilCasePaymentCreate,
    CivilCasePaymentResponse,
    CivilCaseResponse,
    CivilCaseUpdate,
)
from app.services.audit import log_audit
from app.services.client_duplicates import phones_equivalent
from app.services.file_storage import (
    civil_case_document_key,
    delete_civil_case_files,
    delete_storage_key,
    save_bytes_best_effort,
)
from app.services.questionnaires import finish_lead_conversion, lead_for_conversion


INTAKE_FIELDS = {
    "appointment_at", "appointment_time", "appointment_note",
    "full_name",
    "phone",
    "price",
    "appeal_date",
    "subject",
    "assigned_executor_id",
    "concluding_manager_id",
}
WORK_FIELDS = {
    "documents_prepared_at",
    "documents_note",
    "submitted_at",
    "authority_name",
    "executed_at",
    "execution_note",
}

CONCLUDING_MANAGER_ROLES = {UserRole.OWNER, UserRole.MANAGER}
EXECUTOR_ROLES = {UserRole.EXECUTOR, UserRole.OWNER, UserRole.MANAGER}


def ensure_legal_org(user: User) -> None:
    organization = user.organization
    if organization is None or organization.organization_type != OrganizationType.BANKRUPTCY:
        raise HTTPException(
            status_code=status.HTTP_403_FORBIDDEN,
            detail="Гражданские дела доступны только в юридической компании",
        )


def can_create_civil_case(user: User) -> bool:
    return user.role in {UserRole.OWNER, UserRole.MANAGER}


def can_manage_intake(user: User) -> bool:
    return user.role in {UserRole.OWNER, UserRole.MANAGER}


def can_view_civil_case(user: User, case: CivilCase) -> bool:
    if user.role in {UserRole.OWNER, UserRole.MANAGER}:
        return True
    return user.role == UserRole.EXECUTOR and case.assigned_executor_id == user.id


def can_work_civil_case(user: User, case: CivilCase) -> bool:
    return can_view_civil_case(user, case)


def can_upload_document_kind(
    user: User,
    kind: CivilCaseDocumentKind,
    case: CivilCase | None = None,
) -> bool:
    if kind == CivilCaseDocumentKind.CLIENT:
        return can_manage_intake(user)
    if user.role == UserRole.EXECUTOR:
        return True
    return case is not None and can_manage_intake(user) and case.assigned_executor_id == user.id


def can_delete_document_kind(user: User, kind: CivilCaseDocumentKind) -> bool:
    if can_manage_intake(user):
        return True
    return user.role == UserRole.EXECUTOR and kind == CivilCaseDocumentKind.PREPARED


def _document_kind_label(kind: CivilCaseDocumentKind) -> str:
    if kind == CivilCaseDocumentKind.PREPARED:
        return "подготовленный документ"
    return "документ клиента"


def _case_load_options():
    return (
        joinedload(CivilCase.executor),
        joinedload(CivilCase.created_by),
        joinedload(CivilCase.concluding_manager),
        selectinload(CivilCase.movements).joinedload(CivilCaseMovement.created_by),
        selectinload(CivilCase.documents).joinedload(CivilCaseDocument.uploaded_by),
        selectinload(CivilCase.payments).joinedload(CivilCasePayment.created_by),
    )


def get_organization_civil_case(db: Session, *, case_id: UUID, user: User) -> CivilCase:
    case = db.scalar(
        select(CivilCase)
        .options(*_case_load_options())
        .execution_options(populate_existing=True)
        .where(CivilCase.id == case_id, CivilCase.organization_id == user.organization_id)
    )
    if case is None:
        raise HTTPException(status_code=status.HTTP_404_NOT_FOUND, detail="Дело не найдено")
    if not can_view_civil_case(user, case):
        raise HTTPException(status_code=status.HTTP_403_FORBIDDEN, detail="Нет доступа к делу")
    return case


def sync_civil_case_stage(case: CivilCase) -> None:
    if case.executed_at:
        case.stage = CivilCaseStage.COMPLETED
    elif case.submitted_at:
        case.stage = CivilCaseStage.SUBMITTED
    elif case.documents_prepared_at:
        case.stage = CivilCaseStage.DOCUMENTS
    else:
        case.stage = CivilCaseStage.INTAKE


def _staff_option(item: User) -> CivilCaseExecutorOption:
    return CivilCaseExecutorOption(
        id=item.id,
        full_name=item.full_name,
        role=parse_user_role(item.role).value,
    )


def _list_staff(
    db: Session,
    *,
    organization_id: UUID,
    roles: set[UserRole],
) -> list[User]:
    return list(
        db.scalars(
            select(User)
            .where(
                User.organization_id == organization_id,
                User.role.in_(roles),
                User.is_active.is_(True),
            )
            .order_by(User.full_name)
        )
    )


def _get_org_user(
    db: Session,
    *,
    organization_id: UUID,
    user_id: UUID,
    roles: set[UserRole],
    missing_detail: str,
) -> User:
    item = db.scalar(
        select(User).where(
            User.id == user_id,
            User.organization_id == organization_id,
            User.role.in_(roles),
            User.is_active.is_(True),
        )
    )
    if item is None:
        raise HTTPException(
            status_code=status.HTTP_422_UNPROCESSABLE_ENTITY,
            detail=missing_detail,
        )
    return item


def _get_executor(db: Session, *, organization_id: UUID, executor_id: UUID | None) -> User | None:
    if executor_id is None:
        return None
    return _get_org_user(
        db,
        organization_id=organization_id,
        user_id=executor_id,
        roles=EXECUTOR_ROLES,
        missing_detail="Выберите активного исполнителя или укажите себя, если сделали сами",
    )


def _get_concluding_manager(
    db: Session,
    *,
    organization_id: UUID,
    manager_id: UUID | None,
) -> User:
    if manager_id is None:
        raise HTTPException(
            status_code=status.HTTP_422_UNPROCESSABLE_ENTITY,
            detail="Укажите менеджера, кто заключил клиента",
        )
    return _get_org_user(
        db,
        organization_id=organization_id,
        user_id=manager_id,
        roles=CONCLUDING_MANAGER_ROLES,
        missing_detail="Укажите менеджера, кто заключил клиента",
    )


def list_executors(db: Session, user: User) -> list[CivilCaseExecutorOption]:
    ensure_legal_org(user)
    if not can_manage_intake(user):
        raise HTTPException(status_code=status.HTTP_403_FORBIDDEN, detail="Недостаточно прав")
    dedicated = _list_staff(db, organization_id=user.organization_id, roles={UserRole.EXECUTOR})
    self_executors = _list_staff(
        db,
        organization_id=user.organization_id,
        roles=CONCLUDING_MANAGER_ROLES,
    )
    return [_staff_option(item) for item in [*dedicated, *self_executors]]


def list_managers(db: Session, user: User) -> list[CivilCaseExecutorOption]:
    ensure_legal_org(user)
    if not can_manage_intake(user):
        raise HTTPException(status_code=status.HTTP_403_FORBIDDEN, detail="Недостаточно прав")
    return [
        _staff_option(item)
        for item in _list_staff(
            db,
            organization_id=user.organization_id,
            roles=CONCLUDING_MANAGER_ROLES,
        )
    ]


def list_civil_cases(
    db: Session,
    user: User,
    *,
    search: str | None = None,
    stage: CivilCaseStage | None = None,
) -> list[CivilCase]:
    ensure_legal_org(user)
    stmt = (
        select(CivilCase)
        .options(
            joinedload(CivilCase.executor),
            joinedload(CivilCase.created_by),
            joinedload(CivilCase.concluding_manager),
            selectinload(CivilCase.documents),
            selectinload(CivilCase.payments),
        )
        .where(CivilCase.organization_id == user.organization_id)
        .order_by(CivilCase.created_at.desc(), CivilCase.appeal_date.desc())
    )
    if user.role == UserRole.EXECUTOR:
        stmt = stmt.where(CivilCase.assigned_executor_id == user.id)
    if stage is not None:
        stmt = stmt.where(CivilCase.stage == stage)
    if search:
        term = f"%{search.strip()}%"
        stmt = stmt.where(
            or_(CivilCase.full_name.ilike(term), CivilCase.phone.ilike(term))
        )
    return list(db.scalars(stmt).unique())


def brought_by_id_for_phone(db: Session, organization_id: UUID, phone: str) -> UUID | None:
    """Явка с признаком колл-центра на лиде с тем же телефоном."""
    if not (phone or "").strip():
        return None
    rows = db.execute(
        select(ClientQuestionnaire.phone, ClientQuestionnaire.brought_by_id)
        .where(
            ClientQuestionnaire.organization_id == organization_id,
            ClientQuestionnaire.brought_by_id.is_not(None),
            ClientQuestionnaire.archived_at.is_(None),
            ClientQuestionnaire.civil_case_id.is_(None),
        )
        .order_by(ClientQuestionnaire.updated_at.desc())
    )
    for row in rows:
        if phones_equivalent(row.phone or "", phone):
            return row.brought_by_id
    return None


def _attach_call_center(db: Session, case: CivilCase) -> None:
    if case.brought_by_id is not None or case.questionnaire_id is not None:
        return
    found = brought_by_id_for_phone(db, case.organization_id, case.phone)
    if found is not None:
        case.brought_by_id = found


def create_civil_case(db: Session, user: User, payload: CivilCaseCreate) -> CivilCase:
    ensure_legal_org(user)
    if not can_create_civil_case(user):
        raise HTTPException(status_code=status.HTTP_403_FORBIDDEN, detail="Дело заводит менеджер")

    executor = _get_executor(
        db,
        organization_id=user.organization_id,
        executor_id=payload.assigned_executor_id,
    )
    concluding_manager = _get_concluding_manager(
        db,
        organization_id=user.organization_id,
        manager_id=payload.concluding_manager_id or user.id,
    )
    lead = None
    if payload.questionnaire_id is not None:
        lead = lead_for_conversion(db, user, payload.questionnaire_id)
        if not phones_equivalent(lead.phone, payload.phone):
            raise HTTPException(status_code=422, detail="Телефон не совпадает с указанным в лиде")
    case = CivilCase(
        organization_id=user.organization_id,
        questionnaire_id=payload.questionnaire_id,
        created_by_id=user.id,
        assigned_executor_id=executor.id if executor else None,
        concluding_manager_id=concluding_manager.id,
        full_name=payload.full_name,
        phone=payload.phone,
        price=payload.price,
        appeal_date=payload.appeal_date,
        subject=payload.subject,
        stage=CivilCaseStage.INTAKE,
    )
    if lead is not None:
        finish_lead_conversion(db, user, lead, result="civil_case")
        case.brought_by_id = lead.brought_by_id
    else:
        _attach_call_center(db, case)
    db.add(case)
    db.flush()
    log_audit(
        db,
        user=user,
        entity_type="civil_case",
        entity_id=case.id,
        action=AuditAction.CREATE,
        field_name="full_name",
        new_value=case.full_name,
    )
    db.commit()
    return get_organization_civil_case(db, case_id=case.id, user=user)


def update_civil_case(db: Session, user: User, case_id: UUID, payload: CivilCaseUpdate) -> CivilCase:
    ensure_legal_org(user)
    case = get_organization_civil_case(db, case_id=case_id, user=user)
    if not can_work_civil_case(user, case):
        raise HTTPException(status_code=status.HTTP_403_FORBIDDEN, detail="Нет доступа к делу")

    updates = payload.model_dump(exclude_unset=True)
    if not can_manage_intake(user) and INTAKE_FIELDS.intersection(updates):
        raise HTTPException(
            status_code=status.HTTP_403_FORBIDDEN,
            detail="ФИО, телефон, цену, дату, предмет, менеджера и исполнителя меняет менеджер",
        )
    if not can_work_civil_case(user, case) and WORK_FIELDS.intersection(updates):
        raise HTTPException(status_code=status.HTTP_403_FORBIDDEN, detail="Недостаточно прав")

    if {"appointment_at", "appointment_time"} & updates.keys():
        validate_appointment(updates.get("appointment_at"), updates.get("appointment_time"))
        if bool(updates.get("appointment_at")) != bool(updates.get("appointment_time")):
            raise HTTPException(422, "Укажите дату и время приёма")
        if updates.get("appointment_at") and not (updates.get("concluding_manager_id") or case.concluding_manager_id):
            raise HTTPException(422, "Сначала укажите менеджера дела")
        if not updates.get("appointment_at"):
            updates["appointment_note"] = None
    if "assigned_executor_id" in updates:
        executor = _get_executor(
            db,
            organization_id=user.organization_id,
            executor_id=updates["assigned_executor_id"],
        )
        updates["assigned_executor_id"] = executor.id if executor else None
    if "concluding_manager_id" in updates:
        concluding_manager = _get_concluding_manager(
            db,
            organization_id=user.organization_id,
            manager_id=updates["concluding_manager_id"],
        )
        updates["concluding_manager_id"] = concluding_manager.id
    if updates.get("price") is not None:
        paid_total = case_paid_total(case)
        if updates["price"] < paid_total:
            raise HTTPException(
                status_code=status.HTTP_422_UNPROCESSABLE_ENTITY,
                detail=f"Цена не может быть меньше уже оплаченного ({paid_total:.2f} ₽)",
            )

    for field, value in updates.items():
        old_value = getattr(case, field)
        if old_value != value:
            log_audit(
                db,
                user=user,
                entity_type="civil_case",
                entity_id=case.id,
                action=AuditAction.UPDATE,
                field_name=field,
                old_value=old_value,
                new_value=value,
            )
            setattr(case, field, value)

    if updates.keys() - {"appointment_at", "appointment_time", "appointment_note"}:
        _attach_call_center(db, case)
        sync_civil_case_stage(case)
    db.commit()
    return get_organization_civil_case(db, case_id=case.id, user=user)


def add_movement(
    db: Session,
    user: User,
    case_id: UUID,
    payload: CivilCaseMovementCreate,
) -> CivilCase:
    ensure_legal_org(user)
    case = get_organization_civil_case(db, case_id=case_id, user=user)
    if not can_work_civil_case(user, case):
        raise HTTPException(status_code=status.HTTP_403_FORBIDDEN, detail="Нет доступа к делу")

    movement = CivilCaseMovement(
        civil_case_id=case.id,
        created_by_id=user.id,
        body=payload.body,
    )
    db.add(movement)
    db.flush()
    log_audit(
        db,
        user=user,
        entity_type="civil_case",
        entity_id=case.id,
        action=AuditAction.CREATE,
        field_name="movement",
        new_value=payload.body[:255],
    )
    db.commit()
    return get_organization_civil_case(db, case_id=case.id, user=user)


def case_paid_total(case: CivilCase) -> Decimal:
    return sum((item.amount for item in case.payments or []), Decimal("0.00"))


def _lock_payment_case(db: Session, user: User, case_id: UUID) -> None:
    scope = (CivilCase.id == case_id, CivilCase.organization_id == user.organization_id)
    # Serialize balance checks, including requests carrying different operation IDs.
    if db.get_bind().dialect.name == "sqlite":
        db.execute(update(CivilCase).where(*scope).values(updated_at=CivilCase.updated_at))
    else:
        db.scalar(select(CivilCase.id).where(*scope).with_for_update())


def add_payment(
    db: Session,
    user: User,
    case_id: UUID,
    payload: CivilCasePaymentCreate,
) -> CivilCase:
    ensure_legal_org(user)
    if not can_manage_intake(user):
        raise HTTPException(status_code=status.HTTP_403_FORBIDDEN, detail="Оплаты вносит менеджер")
    _lock_payment_case(db, user, case_id)
    case = get_organization_civil_case(db, case_id=case_id, user=user)
    if payload.operation_id is not None:
        if db.get(OperationReceipt, (user.organization_id, "civil_cancelled", case_id, payload.operation_id)):
            raise HTTPException(409, "Эта оплата уже отменена. Для новой оплаты создайте новую операцию.")
        previous = next((p for p in case.payments if p.operation_id == payload.operation_id), None)
        if previous is not None:
            if previous.created_by_id != user.id or any(
                getattr(previous, field) != getattr(payload, field)
                for field in ("amount", "payment_date", "payment_method", "comment")
            ):
                raise HTTPException(409, "С этим номером операции уже зарегистрирована другая оплата")
            return case
    remaining = (case.price or Decimal("0.00")) - case_paid_total(case)
    if payload.amount > remaining:
        raise HTTPException(
            status_code=status.HTTP_422_UNPROCESSABLE_ENTITY,
            detail=f"Сумма больше остатка по делу ({remaining:.2f} ₽). Сначала поправьте цену.",
        )

    payment = CivilCasePayment(
        civil_case_id=case.id,
        organization_id=user.organization_id,
        operation_id=payload.operation_id,
        payment_method=payload.payment_method,
        amount=payload.amount,
        payment_date=payload.payment_date,
        comment=payload.comment,
        created_by_id=user.id,
    )
    db.add(payment)
    db.flush()
    event = log_audit(
        db,
        user=user,
        entity_type="civil_case",
        entity_id=case.id,
        action=AuditAction.CREATE,
        field_name="payment",
        new_value=f"{payload.amount:.2f} ₽ от {payload.payment_date.isoformat()}",
    )
    detail = log_audit(db, user=user, entity_type="civil_case_payment", entity_id=payment.id,
              action=AuditAction.CREATE, new_value=payment.amount)
    db.flush()
    db.add(AuditDetail(event_id=event.id, detail_id=detail.id))
    notify_cash_correction(db, user, payment.payment_date)
    db.commit()
    return get_organization_civil_case(db, case_id=case.id, user=user)


def delete_payment(db: Session, user: User, case_id: UUID, payment_id: UUID) -> CivilCase:
    ensure_legal_org(user)
    if not can_manage_intake(user):
        raise HTTPException(status_code=status.HTTP_403_FORBIDDEN, detail="Оплаты удаляет менеджер")
    _lock_payment_case(db, user, case_id)
    case = get_organization_civil_case(db, case_id=case_id, user=user)
    payment = next((item for item in case.payments if item.id == payment_id), None)
    if payment is None:
        raise HTTPException(status_code=status.HTTP_404_NOT_FOUND, detail="Оплата не найдена")
    event = log_audit(
        db,
        user=user,
        entity_type="civil_case",
        entity_id=case.id,
        action=AuditAction.DELETE,
        field_name="payment",
        old_value=f"{payment.amount:.2f} ₽ от {payment.payment_date.isoformat()}",
    )
    detail = log_audit(db, user=user, entity_type="civil_case_payment", entity_id=payment.id,
              action=AuditAction.DELETE, old_value=payment.amount)
    db.flush()
    db.add(AuditDetail(event_id=event.id, detail_id=detail.id))
    notify_cash_correction(db, user, payment.payment_date)
    if payment.operation_id is not None:
        db.add(OperationReceipt(organization_id=user.organization_id, kind="civil_cancelled",
                                scope_id=case_id, operation_id=payment.operation_id, record_id=payment.id))
    db.delete(payment)
    db.commit()
    return get_organization_civil_case(db, case_id=case.id, user=user)


def add_document(
    db: Session,
    user: User,
    case_id: UUID,
    *,
    kind: CivilCaseDocumentKind,
    content: bytes,
    filename: str,
    content_type: str,
) -> CivilCase:
    ensure_legal_org(user)
    case = get_organization_civil_case(db, case_id=case_id, user=user)
    if not can_work_civil_case(user, case):
        raise HTTPException(status_code=status.HTTP_403_FORBIDDEN, detail="Нет доступа к делу")
    if not can_upload_document_kind(user, kind, case):
        if kind == CivilCaseDocumentKind.CLIENT:
            detail = "Документы клиента загружает менеджер"
        else:
            detail = "Подготовленные документы загружает исполнитель"
        raise HTTPException(status_code=status.HTTP_403_FORBIDDEN, detail=detail)

    document_id = uuid4()
    storage_key = civil_case_document_key(user.organization_id, case.id, document_id, filename)
    # DB is the durable store (deploy has no upload volume). Disk is a local cache only.
    save_bytes_best_effort(storage_key, content)
    document = CivilCaseDocument(
        id=document_id,
        civil_case_id=case.id,
        organization_id=user.organization_id,
        uploaded_by_id=user.id,
        filename=filename,
        content_type=content_type,
        storage_key=storage_key,
        file_data=content,
        size_bytes=len(content),
        kind=kind,
    )
    db.add(document)
    db.flush()
    log_audit(
        db,
        user=user,
        entity_type="civil_case",
        entity_id=case.id,
        action=AuditAction.CREATE,
        field_name="document",
        new_value=f"{_document_kind_label(kind)}: {filename}",
    )
    db.commit()
    return get_organization_civil_case(db, case_id=case.id, user=user)


def get_case_document(db: Session, user: User, case_id: UUID, document_id: UUID) -> CivilCaseDocument:
    case = get_organization_civil_case(db, case_id=case_id, user=user)
    document = next((item for item in case.documents if item.id == document_id), None)
    if document is None:
        raise HTTPException(status_code=status.HTTP_404_NOT_FOUND, detail="Документ не найден")
    return document


def delete_document(db: Session, user: User, case_id: UUID, document_id: UUID) -> CivilCase:
    ensure_legal_org(user)
    case = get_organization_civil_case(db, case_id=case_id, user=user)
    if not can_work_civil_case(user, case):
        raise HTTPException(status_code=status.HTTP_403_FORBIDDEN, detail="Нет доступа к делу")
    document = next((item for item in case.documents if item.id == document_id), None)
    if document is None:
        raise HTTPException(status_code=status.HTTP_404_NOT_FOUND, detail="Документ не найден")
    if not can_delete_document_kind(user, document.kind):
        raise HTTPException(
            status_code=status.HTTP_403_FORBIDDEN,
            detail="Документы клиента удаляет менеджер",
        )
    filename = document.filename
    delete_storage_key(document.storage_key)
    db.delete(document)
    log_audit(
        db,
        user=user,
        entity_type="civil_case",
        entity_id=case.id,
        action=AuditAction.DELETE,
        field_name="document",
        old_value=filename,
    )
    db.commit()
    return get_organization_civil_case(db, case_id=case.id, user=user)


def delete_civil_case(db: Session, user: User, case_id: UUID) -> None:
    ensure_legal_org(user)
    if not can_manage_intake(user):
        raise HTTPException(status_code=status.HTTP_403_FORBIDDEN, detail="Недостаточно прав")
    case = get_organization_civil_case(db, case_id=case_id, user=user)
    if case.questionnaire_id is not None or case.payments:
        raise HTTPException(status_code=409, detail="Нельзя удалить дело с привязанным лидом или оплатами")
    log_audit(
        db,
        user=user,
        entity_type="civil_case",
        entity_id=case.id,
        action=AuditAction.DELETE,
        field_name="full_name",
        old_value=case.full_name,
    )
    delete_civil_case_files(user.organization_id, case.id)
    db.delete(case)
    db.commit()


def _movement_response(item: CivilCaseMovement) -> CivilCaseMovementResponse:
    return CivilCaseMovementResponse(
        id=item.id,
        body=item.body,
        created_by_id=item.created_by_id,
        created_by_name=item.created_by.full_name if item.created_by else None,
        created_at=item.created_at,
    )


def _document_counts(case: CivilCase) -> tuple[int, int, int]:
    documents = case.documents or []
    client_count = sum(1 for item in documents if item.kind == CivilCaseDocumentKind.CLIENT)
    prepared_count = sum(1 for item in documents if item.kind == CivilCaseDocumentKind.PREPARED)
    return len(documents), client_count, prepared_count


def _document_response(item: CivilCaseDocument) -> CivilCaseDocumentResponse:
    return CivilCaseDocumentResponse(
        id=item.id,
        kind=item.kind,
        filename=item.filename,
        content_type=item.content_type,
        size_bytes=item.size_bytes,
        uploaded_by_id=item.uploaded_by_id,
        uploaded_by_name=item.uploaded_by.full_name if item.uploaded_by else None,
        created_at=item.created_at,
    )


def _payment_response(item: CivilCasePayment) -> CivilCasePaymentResponse:
    return CivilCasePaymentResponse(
        id=item.id,
        amount=item.amount,
        payment_date=item.payment_date,
        payment_method=item.payment_method,
        comment=item.comment,
        created_by_id=item.created_by_id,
        created_by_name=item.created_by.full_name if item.created_by else None,
        created_at=item.created_at,
    )


def to_civil_case_brief(case: CivilCase) -> CivilCaseBrief:
    documents_count, client_documents_count, prepared_documents_count = _document_counts(case)
    paid_total = case_paid_total(case)
    return CivilCaseBrief(
        id=case.id,
        questionnaire_id=case.questionnaire_id,
        full_name=case.full_name,
        phone=case.phone,
        price=case.price,
        paid_total=paid_total,
        remaining=max((case.price or Decimal("0.00")) - paid_total, Decimal("0.00")),
        appeal_date=case.appeal_date,
        subject=case.subject,
        stage=case.stage,
        assigned_executor_id=case.assigned_executor_id,
        assigned_executor_name=case.executor.full_name if case.executor else None,
        concluding_manager_id=case.concluding_manager_id,
        appointment_at=case.appointment_at,
        appointment_time=case.appointment_time,
        appointment_note=case.appointment_note,
        concluding_manager_name=case.concluding_manager.full_name if case.concluding_manager else None,
        brought_by_id=case.brought_by_id,
        call_center_fee=(
            (case.price * CIVIL_CALL_CENTER_SHARE).quantize(Decimal("0.01"))
            if case.brought_by_id is not None
            else None
        ),
        created_by_id=case.created_by_id,
        created_by_name=case.created_by.full_name if case.created_by else None,
        documents_prepared_at=case.documents_prepared_at,
        submitted_at=case.submitted_at,
        executed_at=case.executed_at,
        documents_count=documents_count,
        client_documents_count=client_documents_count,
        prepared_documents_count=prepared_documents_count,
        created_at=case.created_at,
        updated_at=case.updated_at,
    )


def to_civil_case_response(case: CivilCase) -> CivilCaseResponse:
    brief = to_civil_case_brief(case)
    return CivilCaseResponse(
        **brief.model_dump(),
        documents_note=case.documents_note,
        authority_name=case.authority_name,
        execution_note=case.execution_note,
        movements=[_movement_response(item) for item in case.movements],
        documents=[_document_response(item) for item in case.documents],
        payments=[_payment_response(item) for item in case.payments],
    )
