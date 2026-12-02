from fastapi import APIRouter

from app.api.routes import (
    adaptive_momentum,
    bootstrap_calibration,
    frontier,
    health,
    instruments,
    pairwise_momentum,
    returns,
)

router = APIRouter()
router.include_router(health.router)
router.include_router(instruments.router)
router.include_router(returns.router)
router.include_router(frontier.router)
router.include_router(bootstrap_calibration.router)
router.include_router(pairwise_momentum.router)
router.include_router(adaptive_momentum.router)
