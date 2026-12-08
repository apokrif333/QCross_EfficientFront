import asyncio

from fastapi import APIRouter, Request
from sqlalchemy.exc import SQLAlchemyError

from app.db.history import history_usage
from app.schemas.monthly_refresh import MonthlyRefreshStatus, RefreshPriority

router = APIRouter(prefix="/api/v1/returns-refresh", tags=["monthly history"])


@router.get("", response_model=MonthlyRefreshStatus)
async def refresh_status(request: Request) -> MonthlyRefreshStatus:
    return await request.app.state.monthly_refresh.status()


@router.post("", response_model=MonthlyRefreshStatus, status_code=202)
async def trigger_refresh(
    request: Request, priority: RefreshPriority | None = None
) -> MonthlyRefreshStatus:
    refresh = request.app.state.monthly_refresh
    if priority is not None:
        try:
            await asyncio.to_thread(refresh.set_priorities, priority)
        except SQLAlchemyError:
            return MonthlyRefreshStatus(state="failed")
    refresh.trigger()
    return await refresh.status()


async def refresh_before_analysis(request: Request):
    token = history_usage.set({})
    try:
        if request.method == "POST":
            request.app.state.monthly_refresh.trigger()
        yield
    finally:
        history_usage.reset(token)
