import enum


class OrganizationType(str, enum.Enum):
    BANKRUPTCY = "bankruptcy"
    # Товарная рассрочка удалена; значение остаётся, чтобы старые строки
    # в базе читались, пока их не уберёт миграция o6f7g8h9i53.
    RETAIL = "retail"


class UserRole(str, enum.Enum):
    OWNER = "owner"
    MANAGER = "manager"
    HEAD_MANAGER = "head_manager"
    CALL_CENTER = "call_center"
    # Роль товарной рассрочки: в командах не выдаётся, только читается из базы.
    INVESTOR = "investor"
    EXECUTOR = "executor"
    BANKRUPTCY_EXECUTOR = "bankruptcy_executor"
    # Удалённый менеджер: заводит лидов и приглашает в офис, договор заключает штат.
    AGENT = "agent"
    # Коллектор: просрочки, заметки, результат звонка и дата обещанной оплаты.
    COLLECTOR = "collector"
    # Колл-центр: записывает лида на приём и закрепляет его за менеджером офиса.
    OPERATOR = "operator"


class CollectionCallResult(str, enum.Enum):
    REACHED = "reached"
    PROMISED = "promised"
    NO_ANSWER = "no_answer"
    REFUSED = "refused"
    OTHER = "other"


def parse_user_role(value: str | UserRole) -> UserRole:
    """Принимает и `owner`, и устаревшее `OWNER` из старых записей."""
    if isinstance(value, UserRole):
        return value
    try:
        return UserRole(value)
    except ValueError:
        try:
            return UserRole[value]
        except KeyError:
            return UserRole[value.upper()]


class ClientStatus(str, enum.Enum):
    ACTIVE = "active"
    COMPLETED = "completed"
    DEFAULTED = "defaulted"
    CANCELLED = "cancelled"


class EngagementStage(str, enum.Enum):
    DOCUMENT_COLLECTION = "document_collection"
    BANKRUPTCY = "bankruptcy"


class DocumentCollectionStatus(str, enum.Enum):
    PENDING = "pending"
    PAID = "paid"


class ProcedureStage(str, enum.Enum):
    CONTRACT_SIGNED = "contract_signed"
    DEPOSIT = "deposit"
    FINANCIAL_MANAGEMENT = "financial_management"
    COURT = "court"
    COMPLETED = "completed"


class TaskType(str, enum.Enum):
    OVERDUE_PAYMENT = "overdue_payment"
    FIRST_PAYMENT_RECORD = "first_payment_record"
    DEFERRAL_REVIEW = "deferral_review"
    MANUAL = "manual"


class TaskStatus(str, enum.Enum):
    OPEN = "open"
    DONE = "done"
    DISMISSED = "dismissed"


class TaskSource(str, enum.Enum):
    AUTO = "auto"
    MANUAL = "manual"


class PaymentScheduleStatus(str, enum.Enum):
    PENDING = "pending"
    PAID = "paid"
    PARTIAL = "partial"
    OVERDUE = "overdue"


class AuditAction(str, enum.Enum):
    CREATE = "create"
    UPDATE = "update"
    DELETE = "delete"


class ExpenseCategory(str, enum.Enum):
    SALARY = "salary"
    RENT = "rent"
    UTILITIES = "utilities"
    MARKETING = "marketing"
    OTHER = "other"


class ExpenseGroup(str, enum.Enum):
    SALARY_PROJECT = "salary_project"
    PRODUCTION = "production"


class MandatoryPaymentType(str, enum.Enum):
    DEPOSIT = "deposit"
    FINANCIAL_MANAGEMENT = "financial_management"
    COURT_FEE = "court_fee"


class MandatoryPaymentStatus(str, enum.Enum):
    PENDING = "pending"
    PAID = "paid"
    PARTIAL = "partial"
    NOT_APPLICABLE = "not_applicable"


class CivilCaseStage(str, enum.Enum):
    INTAKE = "intake"
    DOCUMENTS = "documents"
    SUBMITTED = "submitted"
    COMPLETED = "completed"


class CivilCaseDocumentKind(str, enum.Enum):
    CLIENT = "client"
    PREPARED = "prepared"


class LeadStatus(str, enum.Enum):
    NEW = "new"
    IN_PROGRESS = "in_progress"
    NO_ANSWER = "no_answer"
    UNQUALIFIED = "unqualified"
    CONVERTED = "converted"


class LeadCallOutcome(str, enum.Enum):
    ANSWERED = "answered"
    NO_ANSWER = "no_answer"
