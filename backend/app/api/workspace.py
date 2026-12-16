import json
from typing import Annotated, Literal
from uuid import UUID

from fastapi import APIRouter, Depends, HTTPException, Response
from pydantic import BaseModel, ConfigDict, Field, field_validator
from sqlalchemy import select
from sqlalchemy.exc import IntegrityError
from sqlalchemy.orm import Session
from sqlalchemy.orm.exc import StaleDataError

from app.api.deps import require_legal_staff, require_owner_or_manager, require_roles
from app.core.database import get_db
from app.models.client import Client
from app.models.client_questionnaire import ClientQuestionnaire
from app.models.enums import AuditAction
from app.models.user import User
from app.models.workspace import ClientContractNumber, WorkspaceDraft
from app.schemas.questionnaire import QuestionnaireBase
from app.services import workspace
from app.services.access import ensure_client_read_access, ensure_client_write_access
from app.services.audit import log_audit
from app.services.questionnaires import ensure_bankruptcy_org

Db = Annotated[Session, Depends(get_db)]
require_office = require_roles(*(workspace.CLIENT_READERS | workspace.LEAD_READERS | workspace.CIVIL_READERS))
OfficeUser = Annotated[User, Depends(require_office)]


def office_context(response: Response, user: OfficeUser) -> None:
    ensure_bankruptcy_org(user)
    response.headers["Cache-Control"] = "private, no-store"


router = APIRouter(dependencies=[Depends(office_context)])


class SearchQuery(BaseModel):
    model_config = ConfigDict(str_strip_whitespace=True)
    q: str = Field(min_length=2, max_length=100)


class ContractNumber(BaseModel):
    model_config = ConfigDict(str_strip_whitespace=True)
    contract_number: str | None = Field(max_length=64, pattern=r"^[^\x00-\x1f\x7f]*$")


@router.post("/search")
def search(payload: SearchQuery, db: Db, user: OfficeUser) -> list[dict]:
    # Keep names and phones out of URLs and access logs.
    return workspace.search(db, user, payload.q)


@router.get("/today")
def today(db: Db, user: OfficeUser) -> list[dict]:
    return workspace.work_today(db, user)


@router.get("/clients/{client_id}/contract-number")
def get_contract_number(client_id: UUID, db: Db, user: OfficeUser) -> ContractNumber:
    ensure_client_read_access(db, user, client_id)
    current = db.get(ClientContractNumber, client_id)
    return ContractNumber(contract_number=current.number if current else None)


@router.put("/clients/{client_id}/contract-number")
def set_contract_number(
    client_id: UUID, payload: ContractNumber, db: Db, user: User = Depends(require_owner_or_manager)
) -> ContractNumber:
    ensure_client_write_access(db, user, client_id)
    db.scalar(select(Client.id).where(Client.id == client_id).with_for_update())
    current = db.get(ClientContractNumber, client_id)
    old = current.number if current else None
    number = payload.contract_number or None
    if old != number:
        if current is None:
            db.add(ClientContractNumber(client_id=client_id, number=number))
        elif number is None:
            db.delete(current)
        else:
            current.number = number
        log_audit(
            db, user=user, entity_type="client", entity_id=client_id, action=AuditAction.UPDATE,
            field_name="contract_number", old_value=old, new_value=number,
        )
        db.commit()
    return ContractNumber(contract_number=number)


class DraftInput(BaseModel):
    model_config = ConfigDict(extra="forbid")
    data: dict = Field(min_length=1)
    version: UUID | None = None

    @field_validator("data")
    @classmethod
    def check_data(cls, data: dict) -> dict:
        # Incomplete form values are strings, not validated dates or money yet.
        allowed = (QuestionnaireBase.model_fields.keys() - {"assets", "documents"}) | {
            "has_property_debtor", "has_property_spouse", "was_divorced",
        }
        if data.keys() - allowed:
            raise ValueError("Неизвестные поля анкеты")
        if len(json.dumps(data, ensure_ascii=False, allow_nan=False).encode()) > 128 * 1024:
            raise ValueError("Слишком большой черновик")
        return data


def draft_key(
    user_id: UUID, form_id: UUID | Literal["new"], db: Db, user: User = Depends(require_legal_staff)
) -> dict:
    # Check the URL identity as well as the session: queued saves can outlive logout.
    if user_id != user.id:
        raise HTTPException(403, "Чужой черновик")
    if form_id != "new":
        stmt = workspace.visible_leads(select(ClientQuestionnaire.id), user)
        if db.scalar(stmt.where(ClientQuestionnaire.id == form_id)) is None:
            raise HTTPException(404, "Анкета не найдена")
    return dict(user_id=user.id, organization_id=user.organization_id, form_key=f"questionnaire:{form_id}")


DraftKey = Annotated[dict, Depends(draft_key)]
DRAFT_PATH = "/drafts/{user_id}/questionnaires/{form_id}"
DRAFT_CONFLICT = "Черновик изменился в другой вкладке. Проверьте сохранённую версию."


def commit_draft(db: Session) -> None:
    try:
        db.commit()
    except (IntegrityError, StaleDataError) as exc:
        db.rollback()
        raise HTTPException(409, DRAFT_CONFLICT) from exc


@router.get(DRAFT_PATH)
def read_draft(db: Db, key: DraftKey) -> dict | None:
    row = db.get(WorkspaceDraft, key)
    if row is None:
        return None
    return dict(data=row.data, updated_at=workspace.as_local(row.updated_at), version=row.version)


@router.put(DRAFT_PATH)
def save_draft(payload: DraftInput, db: Db, key: DraftKey) -> dict:
    row = db.get(WorkspaceDraft, key)
    if (row.version if row else None) != payload.version:
        raise HTTPException(409, DRAFT_CONFLICT)
    if row is None:
        row = WorkspaceDraft(**key, data=payload.data)
        db.add(row)
    else:
        row.data = payload.data
    commit_draft(db)
    return dict(updated_at=workspace.as_local(row.updated_at), version=row.version)


@router.delete(DRAFT_PATH, status_code=204)
def clear_draft(version: UUID, db: Db, key: DraftKey) -> None:
    row = db.get(WorkspaceDraft, key)
    if row is not None:
        if row.version != version:
            raise HTTPException(409, DRAFT_CONFLICT)
        db.delete(row)
        commit_draft(db)
