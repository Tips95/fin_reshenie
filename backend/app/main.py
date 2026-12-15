import asyncio
from contextlib import asynccontextmanager

from fastapi import FastAPI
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

    watcher = asyncio.create_task(watch_pool_deadlines())
    yield
    watcher.cancel()
    try:
        await watcher
    except asyncio.CancelledError:
        pass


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


@app.get("/api/health")
def health_check() -> dict[str, str]:
    from app.services.green_api import is_green_api_configured

    return {
        "status": "ok",
        "green_api": "configured" if is_green_api_configured() else "missing",
    }
