"""The Today alarm reads fixed HA states and writes only the named helpers."""
from collections.abc import Callable
from datetime import date, datetime, timedelta
import json
import re
from typing import Literal
from urllib.parse import urlsplit
from urllib.request import ProxyHandler, Request, build_opener

from fastapi import APIRouter, HTTPException
from fastapi.responses import JSONResponse
from pydantic import BaseModel, ConfigDict, StrictBool

from .agent_work import NoRedirects

CLEAR = "1970-01-01 00:00:00"
OVERRIDE = "input_datetime.wake_alarm_override"
DONE = "input_boolean.wake_alarm_done_today"
AWAKE = "input_boolean.awake_today"
SET = "input_datetime.set_datetime"
ON = "input_boolean.turn_on"
OFF = "input_boolean.turn_off"
DAYS = ("weekday", "weekend")
ENABLED = {day: f"input_boolean.wake_alarm_{day}_enabled" for day in DAYS}
TIMES = {day: f"input_datetime.wake_alarm_{day}_time" for day in DAYS}
STATES = {
    "next": "sensor.wake_alarm_next", "source": "sensor.wake_alarm_next_source",
    "next_time": "sensor.wake_alarm_next_time", "next_enabled": "binary_sensor.wake_alarm_next_enabled",
    "override": OVERRIDE, "done_today": DONE, "awake_today": AWAKE,
    **{day + "_time": entity for day, entity in TIMES.items()},
    **{day + "_enabled": entity for day, entity in ENABLED.items()},
}
WRITES = {
    **{entity: {ON, OFF} for entity in ENABLED.values()},
    **{entity: {SET} for entity in TIMES.values()},
    OVERRIDE: {SET}, DONE: {ON}, AWAKE: {ON, OFF},
}
HM = r"(?:[01][0-9]|2[0-3]):[0-5][0-9]"
HMS = HM + r":[0-5][0-9]"


def valid_state(key: str, value: str) -> bool:
    if key == "next":
        if value == "unknown":
            return True
        return "T" in value and datetime.fromisoformat(value).tzinfo is not None
    if key == "source":
        return value in {"weekday", "weekend", "override", "unknown"}
    if key == "next_time":
        return value == "unknown" or bool(re.fullmatch(HM, value))
    if key == "override":
        return datetime.strptime(value, "%Y-%m-%d %H:%M:%S").isoformat(sep=" ") == value
    if key.endswith("_time"):
        return bool(re.fullmatch(HMS, value))
    return value in {"on", "off"}


class HomeAssistant:
    def __init__(self, url: str, token: str):
        self.url = url.rstrip("/")
        self.token = token
        self.configured = bool(url and token)

    def _request(self, path: str, payload: dict | None = None):
        origin = urlsplit(self.url)
        if (origin.scheme not in {"http", "https"} or not origin.hostname or origin.username is not None
                or origin.password is not None or origin.path or origin.query or origin.fragment):
            raise ValueError("Invalid alarm configuration")
        request = Request(self.url + path, headers={
            "Authorization": "Bearer " + self.token, "Content-Type": "application/json",
        }, data=None if payload is None else json.dumps(payload).encode())
        with build_opener(ProxyHandler({}), NoRedirects()).open(request, timeout=3) as response:
            if response.status != 200:
                raise ValueError("Unexpected alarm response")
            if payload is None:
                body = response.read(65537)
                if len(body) > 65536:
                    raise ValueError("Oversized alarm state")
                return json.loads(body)

    def read(self, entity: str) -> str:
        if entity not in STATES.values():
            raise ValueError("Disallowed alarm entity")
        state = self._request("/api/states/" + entity)
        if state["entity_id"] != entity or not isinstance(state["state"], str):
            raise ValueError("Invalid alarm state")
        return state["state"]

    def write(self, entity: str, service: str, *, skip_today: bool = False, **fields: str):
        if service not in WRITES.get(entity, ()) or (entity == DONE) != skip_today:
            raise ValueError("Disallowed alarm action")
        keys = {"datetime"} if entity == OVERRIDE else {"time"} if entity in TIMES.values() else set()
        if fields.keys() != keys:
            raise ValueError("Disallowed alarm service fields")
        if "time" in fields and not re.fullmatch(HMS, fields["time"]):
            raise ValueError("Invalid alarm time")
        if "datetime" in fields and not valid_state("override", fields["datetime"]):
            raise ValueError("Invalid override datetime")
        self._request("/api/services/" + service.replace(".", "/"), {"entity_id": entity, **fields})


class Command(BaseModel):
    model_config = ConfigDict(extra="forbid")


class AtTime(Command):
    time: str


class Toggle(Command):
    enabled: StrictBool


def canonical_time(value: str) -> str:
    if re.fullmatch(HM, value):
        return value + ":00"
    if not re.fullmatch(HMS, value):
        raise HTTPException(422, "Enter a valid time.")
    return value


def alarm_day(now: datetime) -> date:
    """Local date of the 4 AM reset that opened the current alarm day."""
    return now.date() - timedelta(days=1) if now.hour < 4 else now.date()


def override_date(now: datetime) -> date:
    return alarm_day(now) + timedelta(days=1)


def router(ha: HomeAssistant, local_now: Callable[[], datetime]) -> APIRouter:
    api = APIRouter(prefix="/api/alarm")

    def result(status: str, code: int = 200, **data) -> JSONResponse:
        return JSONResponse({"status": status, **data}, status_code=code, headers={"Cache-Control": "no-store"})

    def snapshot(write: Callable | None = None):
        if not ha.configured:
            return result("unconfigured", 503 if write else 200)
        if write:
            try:
                write()
            except Exception:
                return result("write_failed", 502)
        try:
            values = {key: ha.read(entity) for key, entity in STATES.items()}
            if not all(valid_state(key, value) for key, value in values.items()):
                raise ValueError("Invalid alarm state")
            next_day = None
            if values["next"] != "unknown":
                now = local_now()
                local_next = datetime.fromisoformat(values["next"]).astimezone(now.tzinfo)
                day = alarm_day(local_next)
                # Before the reset, the coming morning also reads as today.
                if day in (alarm_day(now), now.date()):
                    next_day = "today"
                elif day == override_date(now):
                    next_day = "tomorrow"
                else:
                    next_day = "other"
        except Exception:
            # Transport errors can contain the configured origin or response body.
            return result("unavailable", 503)
        return result("ok", states=values, next_day=next_day)

    @api.get("")
    def get_alarm():
        return snapshot()

    @api.post("/override")
    def override(body: AtTime):
        at = canonical_time(body.time)
        if not "04:00:00" <= at < "12:00:00":
            raise HTTPException(422, "Choose a time from 04:00 through 11:59.")
        tomorrow = override_date(local_now())
        return snapshot(lambda: ha.write(OVERRIDE, SET, datetime=f"{tomorrow} {at}"))

    @api.post("/override/clear")
    def clear_override(body: Command):
        return snapshot(lambda: ha.write(OVERRIDE, SET, datetime=CLEAR))

    @api.post("/skip-today")
    def skip_today(body: Command):
        return snapshot(lambda: ha.write(DONE, ON, skip_today=True))

    @api.post("/awake-today")
    def awake_today(body: Toggle):
        return snapshot(lambda: ha.write(AWAKE, ON if body.enabled else OFF))

    @api.post("/{day}/time")
    def schedule_time(day: Literal["weekday", "weekend"], body: AtTime):
        at = canonical_time(body.time)
        return snapshot(lambda: ha.write(TIMES[day], SET, time=at))

    @api.post("/{day}/enabled")
    def schedule_enabled(day: Literal["weekday", "weekend"], body: Toggle):
        return snapshot(lambda: ha.write(ENABLED[day], ON if body.enabled else OFF))

    return api
