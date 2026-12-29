from uuid import UUID

from fastapi import APIRouter, Depends, Query
from sqlalchemy.orm import Session

from app.api.deps import require_owner, require_owner_or_manager, require_roles
from app.core.database import get_db
from app.models.enums import UserRole
from app.models.user import User
from app.schemas.bankruptcy import (
    BankruptcyPage, ContactReport, DocumentRequest, PendingContact, PendingRequest, RecognitionResult, RequestCreate,
)
from app.services import bankruptcy, bankruptcy_contacts

router = APIRouter()
read_cases = require_roles(UserRole.BANKRUPTCY_EXECUTOR, UserRole.OWNER, UserRole.CALL_CENTER)
collect_documents = require_roles(UserRole.CALL_CENTER)
executor = require_roles(UserRole.BANKRUPTCY_EXECUTOR)


@router.get("/contacts/pending")
def pending_contacts(user: User = Depends(require_owner_or_manager),
                     db: Session = Depends(get_db)) -> list[PendingContact]:
    return bankruptcy_contacts.pending_contacts(db, user)


@router.post("/contacts/{contact_id}/confirm", status_code=204)
def confirm_contact(contact_id: UUID, user: User = Depends(require_owner_or_manager),
                    db: Session = Depends(get_db)) -> None:
    bankruptcy_contacts.confirm_contact(db, user, contact_id)


@router.get("/contacts/report")
def contact_report(
    q: str = Query("", max_length=255),
    status: bankruptcy_contacts.ContactFilter = "all",
    offset: int = Query(0, ge=0),
    limit: int = Query(25, ge=1, le=100),
    user: User = Depends(require_owner),
    db: Session = Depends(get_db),
) -> ContactReport:
    return bankruptcy_contacts.contact_report(db, user, q, status, offset, limit)


@router.get("/clients")
def clients(
    q: str = Query("", max_length=255),
    pending_only: bool = False,
    recognized: bool | None = None,
    offset: int = Query(0, ge=0),
    limit: int = Query(25, ge=1, le=100),
    user: User = Depends(read_cases),
    db: Session = Depends(get_db),
) -> BankruptcyPage:
    return bankruptcy.list_clients(db, user, q, pending_only, offset, limit, recognized)


@router.post("/clients/{client_id}/recognize")
def recognize(client_id: UUID, user: User = Depends(executor),
              db: Session = Depends(get_db)) -> RecognitionResult:
    return bankruptcy.recognize(db, user, client_id)


@router.get("/clients/{client_id}/requests")
def history(client_id: UUID, user: User = Depends(read_cases),
            db: Session = Depends(get_db)) -> list[DocumentRequest]:
    return bankruptcy.history(db, user, client_id)


@router.post("/clients/{client_id}/requests", status_code=201)
def request_documents(
    client_id: UUID,
    payload: RequestCreate,
    user: User = Depends(executor),
    db: Session = Depends(get_db),
) -> DocumentRequest:
    return bankruptcy.send_request(db, user, client_id, payload.comment)


@router.get("/pending")
def pending(user: User = Depends(collect_documents), db: Session = Depends(get_db)) -> PendingRequest | None:
    return bankruptcy.next_pending(db, user)


@router.post("/requests/{request_id}/accept", status_code=204)
def accept(request_id: UUID, user: User = Depends(collect_documents), db: Session = Depends(get_db)) -> None:
    bankruptcy.accept_request(db, user, request_id)
