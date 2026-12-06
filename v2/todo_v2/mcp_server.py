"""Bearer-authenticated agent tools over stateless streamable HTTP."""
import hmac
import re
from collections.abc import Callable
from contextlib import closing, contextmanager
from pathlib import Path
from typing import Annotated, Any, Literal
from zoneinfo import ZoneInfo

from fastapi import HTTPException
from mcp.server.mcpserver import MCPServer
from mcp.server.mcpserver.exceptions import ToolError
from mcp.server.mcpserver.tools import Tool
from mcp.server.transport_security import TransportSecuritySettings
from mcp.types import ToolAnnotations
from pydantic import BaseModel, ConfigDict, Field, PlainValidator, StrictBool, TypeAdapter
from pydantic_core import MISSING
from starlette.responses import JSONResponse
from starlette.types import Receive, Scope, Send

from . import ideas, meetings, projects, search, tasks
from .agent_work import AgentWork
from .db import connect

READ = ToolAnnotations(read_only_hint=True, open_world_hint=False)
WRITE = ToolAnnotations(read_only_hint=False, destructive_hint=False, open_world_hint=False)
MODIFY = ToolAnnotations(read_only_hint=False, destructive_hint=True, open_world_hint=False)


Area = Annotated[Literal["personal", "work"], Field(description="Use personal or omit. Work items are not stored here.")]
Customer = Annotated[str, Field(max_length=0, description="Omit or leave empty for personal items.")]


# The SDK pre-parses JSON-looking strings on union annotations. Keep a string
# annotation so the valid slug "null" reaches the validator as literal text.
NullableSlug = Annotated[str, PlainValidator(
    TypeAdapter(tasks.AttributionSlug).validate_python, json_schema_input_type=tasks.AttributionSlug,
)]


class PersonalTool(Tool):
    """Check the original arguments before the SDK coerces values or discards extras."""

    async def run(self, arguments: dict[str, Any], context, convert_result: bool = False):
        unknown = arguments.keys() - self.parameters["properties"].keys()
        if unknown:
            raise ToolError(f"Unknown arguments for {self.name}: {', '.join(sorted(unknown))}")

        area = arguments.get("area", "personal")
        customer = arguments.get("customer")
        if area == "work" or (isinstance(customer, str) and customer != ""):
            raise ToolError("Work items aren't stored in this app.")
        if area != "personal":
            raise ToolError("Invalid area. Use 'personal' or omit the argument.")
        for field in ("agent", "model"):
            if field in arguments and arguments[field] is None:
                arguments = {**arguments, field: ""}
        return await super().run(arguments, context, convert_result=convert_result)


class BlockInput(BaseModel):
    model_config = ConfigDict(extra="forbid", hide_input_in_errors=True)
    title: str = ""
    body: str = ""

    def note_body(self) -> str:
        title = self.title.strip()
        if not title:
            return self.body
        heading = f"## {title}"
        return f"{heading}\n{self.body}" if self.body else heading


def project_id(db_path: Path, ref: str | None) -> int | None:
    if ref is None or ref == "":
        return None
    ref = ref.strip()
    with closing(connect(db_path)) as conn:
        if ref.isdecimal():
            matches = conn.execute("SELECT id FROM projects WHERE id = ?", (ref,)).fetchall()
        else:
            # v1 treats spaces, hyphens and underscores alike in project names.
            def name_key(title: str) -> str:
                return re.sub(r"[-_\s]+", " ", title).strip().casefold()

            key = name_key(ref)
            matches = [row for row in conn.execute("SELECT id, title FROM projects") if name_key(row["title"]) == key]
    if not matches:
        raise ToolError("Unknown project. Use list_projects to find its title or id.")
    if len(matches) > 1:
        raise ToolError("Ambiguous project title. Pass the project id.")
    return matches[0]["id"]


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


def nullable_text(annotation):
    # Keep literal JSON-looking text (including "null") intact during SDK pre-parsing.
    nullable = annotation | None
    return Annotated[str, PlainValidator(TypeAdapter(nullable).validate_python, json_schema_input_type=nullable)]


MeetingLocation = nullable_text(meetings.Location)
MeetingNotes = nullable_text(meetings.Notes)
ExternalId = nullable_text(str)
MeetingId = Annotated[meetings.MeetingId, Field(strict=True)]


@contextmanager
def meeting_errors():
    try:
        yield
    except HTTPException as exc:
        raise ToolError(exc.detail) from exc


def build_server(db_path: Path, local_date: Callable[[], str], agents: AgentWork, zone: ZoneInfo) -> MCPServer:
    registered: list[Tool] = []

    def tool(annotations: ToolAnnotations):
        def register(fn):
            entry = PersonalTool.from_function(fn, annotations=annotations)
            entry.parameters["additionalProperties"] = False
            registered.append(entry)
            return fn
        return register

    @tool(READ)
    def list_projects(include_archived: bool = False, area: Area = "personal", customer: Customer | None = None) -> list[dict[str, Any]]:
        """List projects with their progress. Set include_archived to see archived projects."""
        return projects.read_projects(db_path, include_archived=include_archived)

    @tool(READ)
    def list_tasks(area: Area = "personal", project: str | None = None, customer: Customer | None = None,
                   assignee: str | None = None, status: list[tasks.Status] | None = None,
                   today: bool | None = None, include_closed: bool = False,
                   limit: Annotated[int, Field(ge=1, le=500)] = 100) -> list[dict[str, Any]]:
        """List open tasks by default. Filter by status, Today membership or project title/id.

        Explicit statuses take precedence over include_closed.
        """
        if assignee is not None:
            raise ToolError("The assignee filter is unsupported in v2.")
        return tasks.read_tasks(db_path, local_date(), status=status, today=today, project_id=project_id(db_path, project),
                                include_closed=include_closed, limit=limit)

    @tool(READ)
    def get_task(task_id: int, area: Area = "personal", customer: Customer | None = None) -> dict[str, Any]:
        """Get one task with its notes and Today membership."""
        with closing(connect(db_path)) as conn:
            return tasks.get_task(conn, task_id, local_date())

    @tool(READ)
    def search_tasks(query: Annotated[str, Field(max_length=500)], include_closed: bool = False,
                     area: Area = "personal", customer: Customer | None = None,
                     limit: Annotated[int, Field(ge=1, le=50)] = 10) -> list[search.Hit]:
        """Find open tasks matching a literal phrase in their titles or notes."""
        return search.find(db_path, query, tasks_only=True, include_closed=include_closed, limit=limit).hits

    @tool(READ)
    def list_ideas(customer: Customer | None = None, project: str | None = None, query: str | None = None,
                   status: ideas.StatusFilter | None = "open", area: Area = "personal",
                   limit: Annotated[int, Field(ge=1, le=500)] = 50) -> list[dict[str, Any]]:
        """List open ideas. Use null status for all, a project title/id, or words across title, summary and blocks."""
        return ideas.read_ideas(db_path, status, project_id(db_path, project), query=query, limit=limit)

    @tool(READ)
    def get_idea(idea_id: int, area: Area = "personal", customer: Customer | None = None) -> dict[str, Any]:
        """Get an idea and its ordered blocks."""
        return ideas.read_idea(db_path, idea_id)

    @tool(READ)
    def list_agent_work(area: Area = "personal", customer: Customer | None = None) -> dict[str, Any]:
        """Read the current cached Agent Work snapshot."""
        return agents.payload()

    @tool(READ)
    def get_overview(area: Area = "personal", customer: Customer | None = None) -> dict[str, Any]:
        """Start here for projects, today's open tasks, Todo tasks not already on Today, and open ideas."""
        rows = tasks.read_tasks(db_path, local_date())
        groups = {
            "projects": list_projects(),
            "today": [t for t in rows if t["is_today"] and t["status"] not in ("done", "cancelled")],
            "todo": [t for t in rows if t["status"] == "todo" and not t["is_today"]],
            "open_ideas": [i for i in ideas.read_ideas(db_path) if i["status"] not in ("promoted", "dropped")],
        }
        return {**groups, "counts": {name: len(items) for name, items in groups.items()}}

    @tool(WRITE)
    def capture_idea(title: tasks.Title, summary: str = "", blocks: list[BlockInput] = Field(default_factory=list),
                     customer: Customer | None = None, project: str | None = None,
                     area: Area = "personal", source: str = "mcp") -> dict[str, Any]:
        """Capture a seed idea with ordered notes and an optional project title/id.

        Source is accepted for compatibility. Work items cannot be captured.
        """
        body = ideas.CreateIdea(title=title, summary=summary, project_id=project_id(db_path, project))
        with closing(connect(db_path)) as conn, conn:
            conn.execute("BEGIN IMMEDIATE")
            idea = ideas.insert_idea(conn, body)
            notes = ideas.insert_starting_notes(conn, idea, [block.note_body() for block in blocks])
            return {**idea, "blocks": notes}

    @tool(WRITE)
    def create_task(title: tasks.Title, notes: str = "", area: Area = "personal",
                    customer: Customer | None = None, agent: NullableSlug = None, model: NullableSlug = None) -> dict[str, Any]:
        """Capture a task in Todo. Optional agent and model record which bot and AI model are on it."""
        with closing(connect(db_path)) as conn, conn:
            conn.execute("BEGIN IMMEDIATE")
            return tasks.insert_task(conn, tasks.CreateTask(title=title, notes=notes), local_date(), agent=agent, model=model)

    @tool(WRITE)
    def update_task(task_id: tasks.Parent, agent: NullableSlug = MISSING, model: NullableSlug = MISSING,
                    area: Area = "personal", customer: Customer | None = None) -> dict[str, Any]:
        """Set bot or model slugs. Omit a field to preserve it. Pass JSON null or an empty string to clear it. The string "null" is a slug."""
        fields = {key: value for key, value in (("agent", agent), ("model", model)) if value is not MISSING}
        try:
            return tasks.edit(db_path, task_id, tasks.EditTask(**fields), local_date())
        except HTTPException as exc:
            raise ToolError(exc.detail) from exc

    @tool(READ)
    def list_meetings(start: str, end: str) -> list[meetings.Meeting]:
        """List overlapping meetings including read-only hidden flags, ordered by start and ID."""
        with meeting_errors():
            return meetings.read_meetings(db_path, start, end, zone)

    @tool(MODIFY)
    def create_meeting(title: meetings.Title, start_at: str, end_at: str, all_day: StrictBool = False,
                       location: MeetingLocation = None, notes: MeetingNotes = None, external_id: ExternalId = None,
                       id: MeetingId = MISSING, created_at: str = MISSING, updated_at: str = MISSING) -> dict[str, Any]:
        """Create or replace by external_id, preserving hidden. Use aware datetimes or exclusive-end all-day dates."""
        body = meetings.CreateMeeting(title=title, start_at=start_at, end_at=end_at, all_day=all_day,
                                      location=location, notes=notes, external_id=external_id)
        with meeting_errors():
            meeting, created = meetings.save_meeting(db_path, body)
            return {"meeting": meeting.model_dump(), "created": created}

    @tool(MODIFY)
    def update_meeting(meeting_id: MeetingId, title: meetings.Title = MISSING, start_at: str = MISSING,
                       end_at: str = MISSING, all_day: StrictBool = MISSING, location: MeetingLocation = MISSING,
                       notes: MeetingNotes = MISSING, external_id: ExternalId = MISSING) -> meetings.Meeting:
        """Edit by ID, preserving hidden. Omit fields to preserve them. Send both bounds to change all_day."""
        fields = {"title": title, "start_at": start_at, "end_at": end_at, "all_day": all_day,
                  "location": location, "notes": notes, "external_id": external_id}
        body = meetings.EditMeeting(**{key: value for key, value in fields.items() if value is not MISSING})
        with meeting_errors():
            return meetings.edit_meeting(db_path, meeting_id, body)

    @tool(MODIFY)
    def delete_meeting(meeting_id: MeetingId) -> dict[str, int]:
        """Delete one meeting by ID and return its ID."""
        with meeting_errors():
            meetings.remove_meeting(db_path, meeting_id)
            return {"id": meeting_id}

    server = MCPServer(tools=registered, name="todo", title="Todo", instructions=(
        "Start with get_overview. Search before adding a task. "
        "New tasks start in Todo and new ideas start as seeds. "
        "Use update_task to set or clear only the bot (agent) and model on a task. "
        "Tasks, projects and ideas are personal. Omit customer on reads and writes. "
        "Use the meeting tools for personal or work meetings."
    ))

    server.streamable_http_app(
        stateless_http=True, json_response=True,
        transport_security=TransportSecuritySettings(enable_dns_rebinding_protection=False),
    )
    return server
