"""One read-time stage for lists, filters and funnel, including reversed payments."""
from sqlalchemy import case, exists, or_, select, type_coerce

from app.models.client import Client
from app.models.client_mandatory_payment import ClientMandatoryPayment as Payment
from app.models.enums import (
    ClientStatus, EngagementStage, MandatoryPaymentStatus, MandatoryPaymentType, ProcedureStage,
)


def procedure_stage():
    def paid(kind):
        return exists().where(
            Payment.client_id == Client.id,
            Payment.payment_type == kind,
            Payment.is_applicable.is_(True),
            Payment.status == MandatoryPaymentStatus.PAID,
            Payment.paid_amount > 0,
        ).correlate(Client)

    stage = ProcedureStage
    return type_coerce(case(
        (Client.engagement_stage != EngagementStage.BANKRUPTCY, Client.procedure_stage),
        (or_(Client.status == ClientStatus.COMPLETED, Client.procedure_stage == stage.COMPLETED),
         stage.COMPLETED.value),
        (paid(MandatoryPaymentType.FINANCIAL_MANAGEMENT), stage.FINANCIAL_MANAGEMENT.value),
        (Client.procedure_stage.in_([stage.FINANCIAL_MANAGEMENT, stage.COURT]), Client.procedure_stage),
        (paid(MandatoryPaymentType.DEPOSIT), stage.DEPOSIT.value),
        else_=Client.procedure_stage,
    ), Client.procedure_stage.type)


def stages_by_client(db, ids):
    if not ids:
        return {}
    return dict(db.execute(select(Client.id, procedure_stage()).where(Client.id.in_(ids))).all())
