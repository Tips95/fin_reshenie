from datetime import date
from typing import Annotated
from uuid import UUID

from fastapi import APIRouter, Depends, HTTPException, Query, status
from fastapi.responses import Response
from sqlalchemy.orm import Session

from app.api.deps import require_lead_desk, require_lead_user, require_legal_staff
from app.core.database import get_db
from app.models.enums import LeadStatus
from app.models.user import User
from app.schemas.questionnaire import (
    LeadCountsByDayResponse,
    LeadStatsResponse,
    CallCenterPayouts,
    PoolManagerStat,
    DeskLeadCreate,
    DeskMove,
    FollowupResult,
    DeskLeadClaim,
    DeskLeadUpdate,
    PoolLeadAccept,
    PoolLeadCreate,
    PoolLeadPin,
    PoolLeadReassign,
    PoolLeadTransfer,
    QuestionnaireAppointmentRequest,
    QuestionnaireAssignRequest,
    QuestionnaireBrief,
    QuestionnaireCallCreate,
    QuestionnaireCommentCreate,
    QuestionnaireCreate,
    QuestionnaireCreateClientRequest,
    QuestionnaireManagerOption,
    QuestionnaireResponse,
    QuestionnaireStageMove,
    QuestionnaireUnqualifyRequest,
    QuestionnaireUpdate,
    VisitRebookRequest,
)
from app.services.questionnaires import (
    add_questionnaire_comment,
    assign_questionnaire,
    call_center_payouts,
    confirm_visit,
    create_client_from_questionnaire,
    accept_pool_lead,
    pin_pool_lead,
    delete_pool_lead,
    create_desk_lead,
    create_pool_lead,
    reassign_pool_lead,
    create_questionnaire,
    daily_lead_stats,
    delete_questionnaire,
    ensure_bankruptcy_org,
    get_organization_questionnaire,
    lead_counts_by_day,
    list_lead_managers,
    list_pool_leads,
    pool_manager_stats,
    list_questionnaires,
    list_desk_followups,
    desk_history,
    record_followup_result,
    log_questionnaire_call,
    mark_questionnaire_unqualified,
    mark_showed,
    move_questionnaire_stage,
    desk_visit_counts,
    move_desk_lead,
    pdf_content_disposition,
    rebook_visit,
    reopen_questionnaire,
    cancel_call_center_followup,
    request_call_center_followup,
    set_questionnaire_appointment,
    to_questionnaire_brief,
    to_questionnaire_response,
    transfer_pool_lead,
    claim_desk_lead,
    update_desk_lead,
    update_questionnaire,
)
from app.services.questionnaire_pdf import build_questionnaire_pdf

router = APIRouter()


def _require_legal_staff(
    current_user: User = Depends(require_legal_staff),
) -> User:
    ensure_bankruptcy_org(current_user)
    return current_user


def _require_lead_user(
    current_user: User = Depends(require_lead_user),
) -> User:
    """Офис плюс удалённые менеджеры: агент видит и правит только своих лидов."""
    ensure_bankruptcy_org(current_user)
    return current_user


def _require_lead_desk(
    current_user: User = Depends(require_lead_desk),
) -> User:
    """Звонки, запись и закрепление: офис лидов и колл-центр."""
    ensure_bankruptcy_org(current_user)
    return current_user


@router.get("", response_model=list[QuestionnaireBrief])
def get_questionnaires(
    client_id: UUID | None = Query(default=None),
    search: str | None = Query(default=None, min_length=2),
    lead_status: LeadStatus | None = Query(default=None),
    manager_id: UUID | None = Query(default=None),
    created_by_id: UUID | None = Query(default=None),
    created_on: date | None = Query(default=None),
    due_only: bool = Query(default=False),
    appointment_due: bool = Query(default=False),
    page: int | None = Query(default=None, ge=1),
    page_size: int | None = Query(default=None, ge=1, le=200),
    current_user: User = Depends(_require_lead_user),
    db: Session = Depends(get_db),
) -> list[QuestionnaireBrief]:
    items = list_questionnaires(
        db,
        current_user,
        client_id=client_id,
        search=search,
        lead_status=lead_status,
        manager_id=manager_id,
        created_by_id=created_by_id,
        created_on=created_on,
        due_only=due_only,
        appointment_due=appointment_due,
        page=page,
        page_size=page_size,
    )
    return [to_questionnaire_brief(item) for item in items]


@router.get("/stats/daily", response_model=LeadStatsResponse)
def get_daily_lead_stats(
    day: date | None = Query(default=None),
    current_user: User = Depends(_require_legal_staff),
    db: Session = Depends(get_db),
) -> LeadStatsResponse:
    return daily_lead_stats(db, current_user, day=day)


@router.get("/stats/by-day", response_model=LeadCountsByDayResponse)
def get_lead_counts_by_day(
    date_from: date | None = Query(default=None),
    date_to: date | None = Query(default=None),
    manager_id: UUID | None = Query(default=None),
    current_user: User = Depends(_require_legal_staff),
    db: Session = Depends(get_db),
) -> LeadCountsByDayResponse:
    return lead_counts_by_day(
        db,
        current_user,
        date_from=date_from,
        date_to=date_to,
        manager_id=manager_id,
    )


@router.get("/managers", response_model=list[QuestionnaireManagerOption])
def get_lead_managers(
    current_user: User = Depends(_require_lead_desk),
    db: Session = Depends(get_db),
) -> list[QuestionnaireManagerOption]:
    return list_lead_managers(db, current_user)


@router.get("/desk-history")
def get_desk_history(
    month: str = Query(pattern=r"^20[0-9]{2}-(0[1-9]|1[0-2])$"),
    current_user: User = Depends(_require_lead_desk),
    db: Session = Depends(get_db),
) -> list[dict]:
    return desk_history(db, current_user, month)


@router.post("/{questionnaire_id}/followup-result", status_code=204)
def post_followup_result(
    questionnaire_id: UUID,
    payload: FollowupResult,
    current_user: User = Depends(_require_lead_desk),
    db: Session = Depends(get_db),
) -> None:
    record_followup_result(db, current_user, questionnaire_id, payload)


@router.get("/followups", response_model=list[QuestionnaireBrief])
def get_desk_followups(
    current_user: User = Depends(_require_lead_desk),
    db: Session = Depends(get_db),
) -> list[QuestionnaireBrief]:
    return [to_questionnaire_brief(row, pool_list=True) for row in list_desk_followups(db, current_user)]


@router.get("/visit-counts")
def get_visit_counts(
    current_user: User = Depends(_require_lead_desk),
    db: Session = Depends(get_db),
) -> dict[str, int]:
    return desk_visit_counts(db, current_user)


@router.get("/payouts", response_model=CallCenterPayouts)
def get_call_center_payouts(
    current_user: User = Depends(_require_lead_desk),
    db: Session = Depends(get_db),
) -> CallCenterPayouts:
    return call_center_payouts(db, current_user)


@router.get("/pool/stats", response_model=list[PoolManagerStat])
def get_pool_manager_stats(
    current_user: User = Depends(_require_lead_user),
    db: Session = Depends(get_db),
) -> list[PoolManagerStat]:
    return pool_manager_stats(db, current_user)


@router.get("/pool", response_model=list[QuestionnaireBrief])
def get_pool_leads(
    current_user: User = Depends(_require_lead_user),
    db: Session = Depends(get_db),
    active_only: bool = False,
    closed_only: bool = False,
    created_on: date | None = None,
    limit: Annotated[int | None, Query(ge=1, le=500)] = None,
    offset: Annotated[int, Query(ge=0)] = 0,
) -> list[QuestionnaireBrief]:
    items = list_pool_leads(
        db, current_user, active_only=active_only, closed_only=closed_only,
        created_on=created_on, limit=limit, offset=offset,
    )
    return [to_questionnaire_brief(item, pool_list=True) for item in items]


@router.delete("/pool/{questionnaire_id}", status_code=status.HTTP_204_NO_CONTENT)
def remove_pool_lead(
    questionnaire_id: UUID,
    current_user: User = Depends(_require_lead_user),
    db: Session = Depends(get_db),
    reason: Annotated[str | None, Query(max_length=2000)] = None,
) -> None:
    delete_pool_lead(db, current_user, questionnaire_id, reason)


@router.post("/pool", response_model=QuestionnaireResponse, status_code=status.HTTP_201_CREATED)
def post_pool_lead(
    payload: PoolLeadCreate,
    current_user: User = Depends(_require_lead_desk),
    db: Session = Depends(get_db),
) -> QuestionnaireResponse:
    item = create_pool_lead(db, current_user, payload)
    return to_questionnaire_response(item)


@router.post("/desk", response_model=QuestionnaireResponse, status_code=status.HTTP_201_CREATED)
def post_desk_lead(
    payload: DeskLeadCreate,
    current_user: User = Depends(_require_lead_desk),
    db: Session = Depends(get_db),
) -> QuestionnaireResponse:
    item = create_desk_lead(db, current_user, payload)
    return to_questionnaire_response(item)


@router.post("", response_model=QuestionnaireResponse, status_code=status.HTTP_201_CREATED)
def post_questionnaire(
    payload: QuestionnaireCreate,
    current_user: User = Depends(_require_lead_user),
    db: Session = Depends(get_db),
) -> QuestionnaireResponse:
    if payload.appointment_at and not payload.appointment_time:
        raise HTTPException(422, "Укажите время приёма по Москве")
    item = create_questionnaire(db, current_user, payload)
    return to_questionnaire_response(item)


@router.get("/{questionnaire_id}", response_model=QuestionnaireResponse)
def get_questionnaire(
    questionnaire_id: UUID,
    current_user: User = Depends(_require_lead_user),
    db: Session = Depends(get_db),
) -> QuestionnaireResponse:
    item = get_organization_questionnaire(
        db,
        questionnaire_id=questionnaire_id,
        user=current_user,
    )
    return to_questionnaire_response(item)


@router.post("/{questionnaire_id}/desk-claim", response_model=QuestionnaireResponse)
def post_desk_claim(
    questionnaire_id: UUID,
    payload: DeskLeadClaim,
    current_user: User = Depends(_require_lead_desk),
    db: Session = Depends(get_db),
) -> QuestionnaireResponse:
    return to_questionnaire_response(claim_desk_lead(db, current_user, questionnaire_id, payload))


@router.patch("/{questionnaire_id}/desk", response_model=QuestionnaireResponse)
def patch_desk_lead(
    questionnaire_id: UUID,
    payload: DeskLeadUpdate,
    current_user: User = Depends(_require_lead_desk),
    db: Session = Depends(get_db),
) -> QuestionnaireResponse:
    item = update_desk_lead(db, current_user, questionnaire_id, payload)
    return to_questionnaire_response(item)


@router.patch("/{questionnaire_id}", response_model=QuestionnaireResponse)
def patch_questionnaire(
    questionnaire_id: UUID,
    payload: QuestionnaireUpdate,
    current_user: User = Depends(_require_lead_user),
    db: Session = Depends(get_db),
) -> QuestionnaireResponse:
    item = update_questionnaire(db, current_user, questionnaire_id, payload)
    return to_questionnaire_response(item)


@router.delete("/{questionnaire_id}", status_code=status.HTTP_204_NO_CONTENT)
def remove_questionnaire(
    questionnaire_id: UUID,
    current_user: User = Depends(_require_legal_staff),
    db: Session = Depends(get_db),
    reason: Annotated[str | None, Query(max_length=2000)] = None,
) -> None:
    delete_questionnaire(db, current_user, questionnaire_id, reason)


@router.post("/{questionnaire_id}/followup", response_model=QuestionnaireResponse)
def post_followup(
    questionnaire_id: UUID,
    current_user: User = Depends(_require_lead_desk),
    db: Session = Depends(get_db),
) -> QuestionnaireResponse:
    item = request_call_center_followup(db, current_user, questionnaire_id)
    return to_questionnaire_response(item)


@router.delete("/{questionnaire_id}/followup", response_model=QuestionnaireResponse)
def delete_followup(
    questionnaire_id: UUID,
    current_user: User = Depends(_require_lead_desk),
    db: Session = Depends(get_db),
) -> QuestionnaireResponse:
    item = cancel_call_center_followup(db, current_user, questionnaire_id)
    return to_questionnaire_response(item)


@router.post("/{questionnaire_id}/desk-move", response_model=QuestionnaireResponse)
def post_desk_move(
    questionnaire_id: UUID,
    payload: DeskMove,
    current_user: User = Depends(_require_lead_desk),
    db: Session = Depends(get_db),
) -> QuestionnaireResponse:
    return to_questionnaire_response(move_desk_lead(db, current_user, questionnaire_id, payload))


@router.post("/{questionnaire_id}/stage", response_model=QuestionnaireResponse)
def post_stage(
    questionnaire_id: UUID,
    payload: QuestionnaireStageMove,
    current_user: User = Depends(_require_lead_desk),
    db: Session = Depends(get_db),
) -> QuestionnaireResponse:
    item = move_questionnaire_stage(db, current_user, questionnaire_id, payload)
    return to_questionnaire_response(item)


@router.post("/{questionnaire_id}/confirm-visit", response_model=QuestionnaireResponse)
def post_confirm_visit(
    questionnaire_id: UUID,
    current_user: User = Depends(_require_lead_desk),
    db: Session = Depends(get_db),
) -> QuestionnaireResponse:
    item = confirm_visit(db, current_user, questionnaire_id)
    return to_questionnaire_response(item)


@router.post("/{questionnaire_id}/showed", response_model=QuestionnaireResponse)
def post_showed(
    questionnaire_id: UUID,
    current_user: User = Depends(_require_lead_desk),
    db: Session = Depends(get_db),
) -> QuestionnaireResponse:
    item = mark_showed(db, current_user, questionnaire_id)
    return to_questionnaire_response(item)


@router.post("/{questionnaire_id}/rebook", response_model=QuestionnaireResponse)
def post_rebook(
    questionnaire_id: UUID,
    payload: VisitRebookRequest,
    current_user: User = Depends(_require_lead_desk),
    db: Session = Depends(get_db),
) -> QuestionnaireResponse:
    item = rebook_visit(db, current_user, questionnaire_id, payload)
    return to_questionnaire_response(item)


@router.post("/{questionnaire_id}/calls", response_model=QuestionnaireResponse)
def post_questionnaire_call(
    questionnaire_id: UUID,
    payload: QuestionnaireCallCreate,
    current_user: User = Depends(_require_lead_desk),
    db: Session = Depends(get_db),
) -> QuestionnaireResponse:
    item = log_questionnaire_call(db, current_user, questionnaire_id, payload)
    return to_questionnaire_response(item)


@router.post("/{questionnaire_id}/unqualify", response_model=QuestionnaireResponse)
def post_questionnaire_unqualify(
    questionnaire_id: UUID,
    payload: QuestionnaireUnqualifyRequest,
    current_user: User = Depends(_require_lead_desk),
    db: Session = Depends(get_db),
) -> QuestionnaireResponse:
    item = mark_questionnaire_unqualified(db, current_user, questionnaire_id, payload)
    return to_questionnaire_response(item)


@router.post("/{questionnaire_id}/reopen", response_model=QuestionnaireResponse)
def post_questionnaire_reopen(
    questionnaire_id: UUID,
    current_user: User = Depends(_require_lead_desk),
    db: Session = Depends(get_db),
) -> QuestionnaireResponse:
    item = reopen_questionnaire(db, current_user, questionnaire_id)
    return to_questionnaire_response(item)


@router.post("/{questionnaire_id}/pin", response_model=QuestionnaireResponse)
def post_pool_pin(
    questionnaire_id: UUID,
    payload: PoolLeadPin,
    current_user: User = Depends(_require_lead_user),
    db: Session = Depends(get_db),
) -> QuestionnaireResponse:
    item = pin_pool_lead(db, current_user, questionnaire_id, payload.manager_id)
    return to_questionnaire_response(item)


@router.post("/{questionnaire_id}/accept", response_model=QuestionnaireResponse)
def post_pool_accept(
    questionnaire_id: UUID,
    payload: PoolLeadAccept,
    current_user: User = Depends(_require_lead_user),
    db: Session = Depends(get_db),
) -> QuestionnaireResponse:
    item = accept_pool_lead(db, current_user, questionnaire_id, payload)
    return to_questionnaire_response(item)


@router.post("/{questionnaire_id}/reassign", response_model=QuestionnaireResponse)
def post_pool_reassign(
    questionnaire_id: UUID,
    payload: PoolLeadReassign,
    current_user: User = Depends(_require_lead_user),
    db: Session = Depends(get_db),
) -> QuestionnaireResponse:
    item = reassign_pool_lead(db, current_user, questionnaire_id, payload)
    return to_questionnaire_response(item)


@router.post("/{questionnaire_id}/transfer", response_model=QuestionnaireResponse)
def post_pool_transfer(
    questionnaire_id: UUID,
    payload: PoolLeadTransfer,
    current_user: User = Depends(_require_lead_user),
    db: Session = Depends(get_db),
) -> QuestionnaireResponse:
    item = transfer_pool_lead(db, current_user, questionnaire_id, payload)
    return to_questionnaire_response(item)


@router.post("/{questionnaire_id}/assign", response_model=QuestionnaireResponse)
def post_questionnaire_assign(
    questionnaire_id: UUID,
    payload: QuestionnaireAssignRequest,
    current_user: User = Depends(_require_lead_desk),
    db: Session = Depends(get_db),
) -> QuestionnaireResponse:
    item = assign_questionnaire(db, current_user, questionnaire_id, payload)
    return to_questionnaire_response(item)


@router.post("/{questionnaire_id}/appointment", response_model=QuestionnaireResponse)
def post_questionnaire_appointment(
    questionnaire_id: UUID,
    payload: QuestionnaireAppointmentRequest,
    current_user: User = Depends(_require_lead_user),
    db: Session = Depends(get_db),
) -> QuestionnaireResponse:
    item = set_questionnaire_appointment(db, current_user, questionnaire_id, payload)
    return to_questionnaire_response(item)


@router.post("/{questionnaire_id}/comments", response_model=QuestionnaireResponse)
def post_questionnaire_comment(
    questionnaire_id: UUID,
    payload: QuestionnaireCommentCreate,
    current_user: User = Depends(_require_lead_user),
    db: Session = Depends(get_db),
) -> QuestionnaireResponse:
    """Вопрос удалённого менеджера куратору или ответ офиса по конкретному лиду."""
    item = add_questionnaire_comment(db, current_user, questionnaire_id, payload)
    return to_questionnaire_response(item)


@router.post("/{questionnaire_id}/create-client", response_model=QuestionnaireResponse)
def post_create_client(
    questionnaire_id: UUID,
    payload: QuestionnaireCreateClientRequest,
    current_user: User = Depends(_require_legal_staff),
    db: Session = Depends(get_db),
) -> QuestionnaireResponse:
    item, _client = create_client_from_questionnaire(db, current_user, questionnaire_id, payload)
    return to_questionnaire_response(item)


@router.get("/{questionnaire_id}/pdf")
def download_questionnaire_pdf(
    questionnaire_id: UUID,
    current_user: User = Depends(_require_lead_user),
    db: Session = Depends(get_db),
) -> Response:
    item = get_organization_questionnaire(
        db,
        questionnaire_id=questionnaire_id,
        user=current_user,
    )
    try:
        content = build_questionnaire_pdf(item, db=db)
    except FileNotFoundError as exc:
        raise HTTPException(
            status_code=status.HTTP_500_INTERNAL_SERVER_ERROR,
            detail="Не удалось сформировать PDF: отсутствуют шрифты",
        ) from exc
    return Response(
        content=content,
        media_type="application/pdf",
        headers={"Content-Disposition": pdf_content_disposition(item)},
    )
