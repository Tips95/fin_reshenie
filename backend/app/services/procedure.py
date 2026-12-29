"""One read-time stage for lists, filters and funnel, including reversed payments."""
from sqlalchemy import and_, case, exists, or_, select, type_coerce

from app.models.client import Client
from app.models.client_mandatory_payment import ClientMandatoryPayment as Payment
from app.models.enums import (
    ClientStatus, EngagementStage, MandatoryPaymentType, ProcedureStage,
)


def paid(kind: MandatoryPaymentType):
    return exists().where(
        Payment.client_id == Client.id,
        Payment.payment_type == kind,
        Payment.fully_paid,
    ).correlate(Client)


def recognized():
    return or_(
        Client.procedure_stage == ProcedureStage.FINANCIAL_MANAGEMENT,
        paid(MandatoryPaymentType.FINANCIAL_MANAGEMENT),
    )


def folder_with_executors():
    return and_(Client.engagement_stage == EngagementStage.BANKRUPTCY, paid(MandatoryPaymentType.DEPOSIT))


def folder_status():
    # A problem is also a handoff, but must keep its note and follow-up date.
    return case(
        (Client.folder_status == "problem", "problem"),
        (folder_with_executors(), "handed"),
        else_=Client.folder_status,
    )


def procedure_stage():
    stage = ProcedureStage
    return type_coerce(case(
        (Client.engagement_stage != EngagementStage.BANKRUPTCY, Client.procedure_stage),
        (or_(Client.status == ClientStatus.COMPLETED, Client.procedure_stage == stage.COMPLETED),
         stage.COMPLETED.value),
        (recognized(), stage.FINANCIAL_MANAGEMENT.value),
        (Client.procedure_stage == stage.COURT, Client.procedure_stage),
        (paid(MandatoryPaymentType.DEPOSIT), stage.DEPOSIT.value),
        else_=Client.procedure_stage,
    ), Client.procedure_stage.type)


def stages_by_client(db, ids):
    if not ids:
        return {}
    return dict(db.execute(select(Client.id, procedure_stage()).where(Client.id.in_(ids))).all())


def progress_by_client(db, ids):
    if not ids:
        return {}
    stmt = select(Client.id, procedure_stage(), folder_with_executors()).where(Client.id.in_(ids))
    return {client_id: (stage, handed) for client_id, stage, handed in db.execute(stmt)}
