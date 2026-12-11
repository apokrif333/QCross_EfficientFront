from fastapi import APIRouter, Depends

from app.api.routes import (
    adaptive_momentum,
    bootstrap_calibration,
    factor_stability,
    frontier,
    health,
    instruments,
    monthly_refresh,
    pairwise_momentum,
    rebalancing_stability,
    returns,
)

router = APIRouter()
router.include_router(health.router)
router.include_router(instruments.router)
router.include_router(returns.router)
router.include_router(monthly_refresh.router)
for analytics in (
    frontier,
    bootstrap_calibration,
    pairwise_momentum,
    adaptive_momentum,
    rebalancing_stability,
    factor_stability,
):
    router.include_router(
        analytics.router, dependencies=[Depends(monthly_refresh.refresh_before_analysis)]
    )
