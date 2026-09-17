from pathlib import Path

from fastapi import FastAPI, HTTPException
from fastapi.middleware.cors import CORSMiddleware
from fastapi.responses import FileResponse
from fastapi.staticfiles import StaticFiles

import os

from .api.jobs import router as jobs_router
from .config import DATA_DIR

app = FastAPI(title="ASR Dubbing POC", version="0.1.0")

# The Vite dev server runs on a different port during development.
app.add_middleware(
    CORSMiddleware,
    allow_origins=["http://localhost:5173", "http://127.0.0.1:5173"],
    allow_credentials=True,
    allow_methods=["*"],
    allow_headers=["*"],
)

app.include_router(jobs_router, prefix="/api")


@app.on_event("startup")
def _startup() -> None:
    DATA_DIR.mkdir(parents=True, exist_ok=True)


# In the container the built frontend sits next to the backend and is served
# from the same origin, which keeps video Range requests and SSE simple and
# means there is only one service to deploy.
FRONTEND_DIR = Path(os.environ.get("FRONTEND_DIR", Path(__file__).resolve().parent.parent / "static"))


@app.get("/api/health")
def health() -> dict:
    from .config import get_settings

    settings = get_settings()
    return {
        "ok": True,
        "elevenlabs_key": bool(settings.elevenlabs_api_key),
        "openai_key": bool(settings.openai_api_key),
        "openai_model": settings.openai_model,
    }


if FRONTEND_DIR.is_dir():
    app.mount(
        "/assets",
        StaticFiles(directory=FRONTEND_DIR / "assets"),
        name="assets",
    )

    @app.get("/{full_path:path}", include_in_schema=False)
    def spa(full_path: str):
        """Serve the single-page app for anything that is not an API route.

        Deep links like /#jobid work already, but this also keeps a hard refresh
        on any path from 404ing.
        """
        # An unmatched /api path is a genuine 404, not a page - returning the
        # SPA there would hand callers HTML where they expect JSON.
        if full_path.startswith("api/"):
            raise HTTPException(404, "not found")

        candidate = FRONTEND_DIR / full_path
        if full_path and candidate.is_file():
            return FileResponse(candidate)
        return FileResponse(FRONTEND_DIR / "index.html")
