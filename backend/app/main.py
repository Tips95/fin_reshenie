import asyncio
from contextlib import asynccontextmanager

from fastapi import FastAPI, HTTPException
from sqlalchemy.exc import SQLAlchemyError
from fastapi.middleware.cors import CORSMiddleware

from app.api.router import api_router
from app.core.config import settings


@asynccontextmanager
async def lifespan(_: FastAPI):
    try:
        from app.services.dev_bootstrap import ensure_local_call_center

        ensure_local_call_center()
    except Exception as exc:
        print(f"WARN: call-center schema sync on startup failed: {exc}")
    # Docker entrypoint already runs idempotent seed. Lifespan only re-syncs when
    # FORCE_ORGANIZATION_DEFAULTS_SYNC is explicitly enabled (avoids double boot load).
    if settings.FORCE_ORGANIZATION_DEFAULTS_SYNC:
        from app.core.database import SessionLocal
        from app.services.organization_defaults import seed_all_bankruptcy_organization_defaults

        db = SessionLocal()
        try:
            seed_all_bankruptcy_organization_defaults(db, force=True)
            db.commit()
        except Exception as exc:
            db.rollback()
            print(f"WARN: organization defaults sync on startup failed: {exc}")
        finally:
            db.close()

    from app.services.questionnaires import watch_pool_deadlines
    from app.services.web_push import watch_web_pushes

    from app.services.appointment_reminders import watch_appointments

    watchers = [
        asyncio.create_task(watch_appointments(), name="appointment-reminders"),
        asyncio.create_task(watch_pool_deadlines(), name="lead-deadlines"),
        asyncio.create_task(watch_web_pushes(), name="push-delivery"),
    ]
    try:
        yield
    finally:
        for watcher in watchers:
            watcher.cancel()
        await asyncio.gather(*watchers, return_exceptions=True)


app = FastAPI(
    title=settings.PROJECT_NAME,
    version=settings.VERSION,
    docs_url="/api/docs",
    redoc_url="/api/redoc",
    openapi_url="/api/openapi.json",
    lifespan=lifespan,
)

@app.middleware("http")
async def do_not_cache_api(request, call_next):
    response = await call_next(request)
    if request.url.path.startswith(settings.API_PREFIX):
        response.headers["Cache-Control"] = "no-store"
    return response


app.add_middleware(
    CORSMiddleware,
    allow_origins=settings.CORS_ORIGINS,
    allow_credentials=True,
    allow_methods=["*"],
    allow_headers=["*"],
    expose_headers=["Content-Disposition"],
)

app.include_router(api_router, prefix=settings.API_PREFIX)


@app.get("/api/ready")
def readiness_check() -> dict[str, str]:
    from app.core.db_startup import check_database

    try:
        check_database()
    except SQLAlchemyError:
        raise HTTPException(status_code=503, detail="Database unavailable") from None
    return {"status": "ok", "database": "ok"}


@app.get("/api/health")
def health_check() -> dict[str, str]:
    from app.services.green_api import is_green_api_configured

    return {
        "status": "ok",
        "version": settings.VERSION,
        "green_api": "configured" if is_green_api_configured() else "missing",
    }
