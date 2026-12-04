"""Track shared progress and retry timing for monthly return refreshes."""

import sqlalchemy as sa

from alembic import op

revision = "0007_monthly_refresh"
down_revision = "0006_macro_references"
branch_labels = None
depends_on = None


def upgrade():
    op.create_table(
        "monthly_refresh_state",
        sa.Column("id", sa.Integer(), primary_key=True),
        sa.Column("status", sa.JSON(), nullable=False),
    )


def downgrade():
    op.drop_table("monthly_refresh_state")
