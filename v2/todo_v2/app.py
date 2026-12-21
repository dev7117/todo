"""The v2 web app: /health, /api, and the built React UI."""
from __future__ import annotations

import sqlite3
from collections.abc import Callable
from datetime import datetime, timezone
from zoneinfo import ZoneInfo
from contextlib import asynccontextmanager
from pathlib import Path

from fastapi import FastAPI
from fastapi.responses import FileResponse, JSONResponse
from fastapi.staticfiles import StaticFiles
from mcp.server.streamable_http_manager import StreamableHTTPASGIApp
from starlette.routing import Route

from . import alarm, decisions, meetings, roster
from .db import connect

from . import __version__, bar, config, from_v1, tasks, migrate, projects, ideas, blocks, search
from .briefing import Briefing
from .agent_work import AgentWork
from .mcp_server import McpEndpoint, build_server


def create_app(cfg: config.Config | None = None, *, agent_work: AgentWork | None = None,
               clock: Callable[[], datetime] | None = None) -> FastAPI:
    cfg = cfg or config.load()
    agents = agent_work or AgentWork(cfg)
    briefing = Briefing(cfg.briefing_url)
    zone = ZoneInfo(cfg.timezone)
    clock = clock or (lambda: datetime.now(timezone.utc))

    def local_now() -> datetime:
        return clock().astimezone(zone)

    def local_date() -> str:
        return local_now().date().isoformat()

    @asynccontextmanager
    async def lifespan(_: FastAPI):
        search.require_fts5()
        cfg.db_path.parent.mkdir(parents=True, exist_ok=True)
        migrate.migrate(cfg.db_path)  # backs up first when anything is pending
        agents.start()
        try:
            if cfg.api_token:
                server = build_server(cfg.db_path, local_date, agents, zone)
                async with server.session_manager.run():
                    yield {"mcp_transport": StreamableHTTPASGIApp(server.session_manager)}
            else:
                yield
        finally:
            agents.close()

    app = FastAPI(title="Todo v2", version=__version__, lifespan=lifespan)

    @app.get("/health")
    def health() -> JSONResponse:
        try:
            conn = connect(cfg.db_path, read_only=True)
            try:
                schema = migrate.schema_version(conn)
            finally:
                conn.close()
        except sqlite3.Error:
            return JSONResponse(status_code=503, content={
                "ok": False, "version": __version__, "commit": cfg.commit,
                "schema_version": None, "github": agents.health(),
            })
        return JSONResponse(
            {"ok": True, "version": __version__, "commit": cfg.commit, "schema_version": schema, "github": agents.health()}
        )

    @app.get("/api/briefing/morning")
    def morning() -> JSONResponse:
        return JSONResponse(briefing.payload(), headers={"Cache-Control": "no-store"})

    @app.get("/api/agents")
    def agent_cards() -> list[dict]:
        return roster.cards(cfg.db_path, clock())

    @app.get("/api/agent-work")
    def agent_work_payload() -> dict:
        slugs = roster.recent_slugs(cfg.db_path, clock()) if agents.configured else set()
        return agents.payload(slugs)

    @app.post("/api/agent-work/refresh")
    def agent_work_refresh() -> dict:
        agents.refresh()
        return agent_work_payload()

    app.include_router(alarm.router(alarm.HomeAssistant(cfg.ha_url, cfg.ha_token), local_now))
    app.include_router(meetings.router(cfg.db_path, zone))
    app.include_router(bar.router(cfg.db_path, local_now, zone))
    app.include_router(briefing.router())
    app.include_router(decisions.router(cfg.db_path, briefing, cfg.decision_webhook_url, cfg.decision_webhook_token))
    app.include_router(tasks.router(cfg.db_path, local_date))
    app.include_router(search.router(cfg.db_path))
    app.include_router(projects.router(cfg.db_path, local_date))
    app.include_router(ideas.router(cfg.db_path))
    app.include_router(blocks.router(cfg.db_path))
    app.include_router(from_v1.router(cfg.v1_db_path))
    app.router.routes.append(Route("/mcp", McpEndpoint(cfg.api_token), methods=["GET", "POST", "DELETE"]))
    _mount_frontend(app, cfg.frontend_dist)
    return app


# Types the platform's mimetypes table may not know. A manifest served as
# octet-stream is ignored by browsers.
_MEDIA_TYPES = {".webmanifest": "application/manifest+json"}


def _mount_frontend(app: FastAPI, dist: Path) -> None:
    if (dist / "assets").exists():
        app.mount("/assets", StaticFiles(directory=dist / "assets"), name="assets")

    @app.get("/{full_path:path}", include_in_schema=False)
    def spa(full_path: str):
        if full_path.split("/", 1)[0] in {"api", "mcp"}:
            return JSONResponse(status_code=404, content={"detail": "Not found"})
        file = (dist / full_path).resolve()
        if full_path and file.is_file() and dist.resolve() in file.parents:
            return FileResponse(file, media_type=_MEDIA_TYPES.get(file.suffix))
        index = dist / "index.html"
        if index.exists():
            return FileResponse(index, headers={"Cache-Control": "no-cache"})
        return JSONResponse(
            status_code=503, content={"detail": "Frontend not built (cd v2/frontend && npm run build)"}
        )
