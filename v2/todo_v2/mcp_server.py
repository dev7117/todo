"""Bearer-authenticated agent tools over stateless streamable HTTP."""
import hmac
from collections.abc import Callable
from contextlib import closing
from pathlib import Path
from typing import Annotated, Any

from mcp.server.mcpserver import MCPServer
from mcp.server.transport_security import TransportSecuritySettings
from mcp.types import ToolAnnotations
from pydantic import Field
from starlette.responses import JSONResponse
from starlette.types import Receive, Scope, Send

from . import ideas, projects, search, tasks
from .agent_work import AgentWork
from .db import connect

READ = ToolAnnotations(read_only_hint=True, open_world_hint=False)
WRITE = ToolAnnotations(read_only_hint=False, destructive_hint=False, open_world_hint=False)


class McpEndpoint:
    def __init__(self, token: str):
        self.authorization = f"Bearer {token}".encode() if token else None

    async def __call__(self, scope: Scope, receive: Receive, send: Send) -> None:
        supplied = dict(scope["headers"]).get(b"authorization", b"")
        if self.authorization is None or not hmac.compare_digest(supplied, self.authorization):
            response = JSONResponse({"detail": "Unauthorized"}, status_code=401,
                                    headers={"WWW-Authenticate": "Bearer"})
            await response(scope, receive, send)
            return
        await scope["state"]["mcp_transport"](scope, receive, send)


def build_server(db_path: Path, local_date: Callable[[], str], agents: AgentWork) -> MCPServer:
    server = MCPServer(name="todo", title="Todo", instructions=(
        "Start with get_overview. Search before adding a task. "
        "New tasks go to the Inbox for review and new ideas start as seeds."
    ))

    @server.tool(annotations=READ)
    def list_projects() -> list[dict[str, Any]]:
        """List projects with their current progress."""
        return projects.read_projects(db_path)

    @server.tool(annotations=READ)
    def list_tasks(area: str | None = None) -> list[dict[str, Any]]:
        """List tasks, open first. The legacy area argument is ignored."""
        return tasks.read_tasks(db_path, local_date())

    @server.tool(annotations=READ)
    def get_task(task_id: int) -> dict[str, Any]:
        """Get one task with its notes and Today membership."""
        with closing(connect(db_path)) as conn:
            return tasks.get_task(conn, task_id, local_date())

    @server.tool(annotations=READ)
    def search_tasks(query: Annotated[str, Field(max_length=500)]) -> list[search.Hit]:
        """Find task titles and notes matching a literal phrase, best matches first."""
        return search.find(db_path, query, tasks_only=True).hits

    @server.tool(annotations=READ)
    def list_ideas(status: ideas.Status | None = None, project_id: int | None = None) -> list[dict[str, Any]]:
        """List ideas, optionally filtered by status or project."""
        return ideas.read_ideas(db_path, status, project_id)

    @server.tool(annotations=READ)
    def get_idea(idea_id: int) -> dict[str, Any]:
        """Get an idea and its ordered blocks."""
        return ideas.read_idea(db_path, idea_id)

    @server.tool(annotations=READ)
    def list_agent_work() -> dict[str, Any]:
        """Read the current cached Agent Work snapshot."""
        return agents.payload()

    @server.tool(annotations=READ)
    def get_overview() -> dict[str, Any]:
        """Start here for projects, today's open tasks, the Inbox and open ideas."""
        rows = tasks.read_tasks(db_path, local_date())
        groups = {
            "projects": projects.read_projects(db_path),
            "today": [t for t in rows if t["is_today"] and t["status"] not in ("done", "cancelled")],
            "inbox": [t for t in rows if t["status"] == "inbox"],
            "open_ideas": [i for i in ideas.read_ideas(db_path) if i["status"] not in ("promoted", "dropped")],
        }
        return {**groups, "counts": {name: len(items) for name, items in groups.items()}}

    @server.tool(annotations=WRITE)
    def capture_idea(title: tasks.Title, summary: str = "") -> dict[str, Any]:
        """Capture a seed idea with an optional summary."""
        return ideas.insert_idea(db_path, ideas.CreateIdea(title=title, summary=summary))

    @server.tool(annotations=WRITE)
    def create_task(title: tasks.Title, notes: str = "") -> dict[str, Any]:
        """Capture an unassigned Inbox task for review."""
        return tasks.insert_task(db_path, local_date(), tasks.CreateTask(title=title, notes=notes), status="inbox")

    server.streamable_http_app(
        stateless_http=True, json_response=True,
        transport_security=TransportSecuritySettings(enable_dns_rebinding_protection=False),
    )
    return server
