"""Управляемые круги раздачи, архив и исходы обработки лида."""

from alembic import op
import sqlalchemy as sa


revision = "u3v4w5x6y24"
down_revision = "t2u3v4w5x23"
branch_labels = None
depends_on = None


def upgrade() -> None:
    sqlite = op.get_bind().dialect.name == "sqlite"
    for column in (
        sa.Column("lead_source", sa.String(100)),
        sa.Column("next_call_time", sa.String(5)),
        sa.Column("pool_needs_attention", sa.Boolean(), nullable=False, server_default=sa.false()),
        sa.Column("pool_round", sa.Integer(), nullable=False, server_default="0"),
        sa.Column("archived_at", sa.DateTime(timezone=True)),
        sa.Column("visit_kind", sa.String(10)),
        sa.Column("pool_contract_on", sa.Date()),
    ):
        op.add_column("client_questionnaires", column)
    op.add_column(
        "pool_lead_assignments",
        sa.Column("pool_round", sa.Integer(), nullable=False, server_default="0"),
    )
    # SQLite разрешает REFERENCES при ADD COLUMN с NULL. Не перестраиваем таблицу
    # с каскадными ссылками платежей, документов и истории движения дел.
    if sqlite:
        op.execute(
            "ALTER TABLE civil_cases ADD COLUMN questionnaire_id CHAR(32) "
            "REFERENCES client_questionnaires(id) ON DELETE RESTRICT"
        )
    else:
        op.add_column(
            "civil_cases",
            sa.Column("questionnaire_id", sa.Uuid(), sa.ForeignKey("client_questionnaires.id", ondelete="RESTRICT")),
        )
    op.create_index("ix_civil_cases_questionnaire_id", "civil_cases", ["questionnaire_id"], unique=True)
    op.create_index(
        "ix_pool_deadlines", "client_questionnaires", ["pool_intake", "pool_accepted_at", "pool_assigned_at"]
    )
    op.create_index(
        "ix_pool_queue", "client_questionnaires", ["organization_id", "pool_intake", "created_at", "id"]
    )
    op.create_index("ix_questionnaire_calls_latest", "questionnaire_calls", ["questionnaire_id", "created_at", "id"])

    # Одна исходная запись для раздач до появления истории, вместо записи из GET.
    uuid_expr = "lower(hex(randomblob(16)))" if sqlite else "gen_random_uuid()"
    op.execute(f"""
        INSERT INTO pool_lead_assignments
            (id, organization_id, questionnaire_id, manager_id, assigned_at, accepted_at, created_at)
        SELECT {uuid_expr}, q.organization_id, q.id, q.assigned_manager_id, q.pool_assigned_at,
               q.pool_accepted_at, q.pool_assigned_at
        FROM client_questionnaires q
        WHERE q.pool_intake AND q.assigned_manager_id IS NOT NULL AND q.pool_assigned_at IS NOT NULL
          AND NOT EXISTS (SELECT 1 FROM pool_lead_assignments a WHERE a.questionnaire_id = q.id)
    """)
    op.execute("""
        UPDATE pool_lead_assignments SET pool_round = -1
        WHERE assigned_at < (
            SELECT MAX(a.released_at) FROM pool_lead_assignments a
            WHERE a.questionnaire_id = pool_lead_assignments.questionnaire_id AND a.release_reason = 'transfer'
        )
    """)
    op.execute("""
        UPDATE client_questionnaires
        SET pool_contract_on = (SELECT c.contract_date FROM clients c
                                WHERE c.id = client_questionnaires.client_id AND c.engagement_stage = 'bankruptcy')
        WHERE pool_intake AND client_id IS NOT NULL
    """)


def downgrade() -> None:
    op.drop_index("ix_questionnaire_calls_latest", table_name="questionnaire_calls")
    op.drop_index("ix_pool_queue", table_name="client_questionnaires")
    op.drop_index("ix_pool_deadlines", table_name="client_questionnaires")
    op.drop_index("ix_civil_cases_questionnaire_id", table_name="civil_cases")
    op.drop_column("civil_cases", "questionnaire_id")
    op.drop_column("pool_lead_assignments", "pool_round")
    for name in (
        "pool_contract_on", "visit_kind", "archived_at", "pool_round",
        "pool_needs_attention", "next_call_time", "lead_source",
    ):
        op.drop_column("client_questionnaires", name)
