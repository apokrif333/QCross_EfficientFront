from collections.abc import Iterator

from fastapi import Request
from sqlalchemy.orm import Session

from app.db.session import begin_read_snapshot


def get_session(request: Request) -> Iterator[Session]:
    with request.app.state.session_factory() as session:
        begin_read_snapshot(session)
        yield session
