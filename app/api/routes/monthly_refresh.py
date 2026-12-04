from fastapi import APIRouter, Request

from app.schemas.monthly_refresh import MonthlyRefreshStatus

router = APIRouter(prefix="/api/v1/returns-refresh", tags=["monthly history"])
PREVIEWS = {"data-preview", "stability-preview", "preview"}


@router.get("", response_model=MonthlyRefreshStatus)
async def refresh_status(request: Request) -> MonthlyRefreshStatus:
    return await request.app.state.monthly_refresh.status()


@router.post("", response_model=MonthlyRefreshStatus, status_code=202)
async def trigger_refresh(request: Request) -> MonthlyRefreshStatus:
    refresh = request.app.state.monthly_refresh
    refresh.trigger()
    return await refresh.status()


async def refresh_before_analysis(request: Request) -> None:
    if request.method != "POST":
        return
    refresh = request.app.state.monthly_refresh
    if request.url.path.rsplit("/", 1)[-1] in PREVIEWS:
        refresh.trigger()
        return
    status = await refresh.wait()
    request.state.history_revision = status.history_revision
