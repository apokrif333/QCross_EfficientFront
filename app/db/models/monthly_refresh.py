from typing import Any

from sqlalchemy import JSON, Integer
from sqlalchemy.orm import Mapped, mapped_column

from app.db.base import Base


class MonthlyRefreshState(Base):
    __tablename__ = "monthly_refresh_state"

    id: Mapped[int] = mapped_column(Integer, primary_key=True)
    status: Mapped[dict[str, Any]] = mapped_column(JSON)
