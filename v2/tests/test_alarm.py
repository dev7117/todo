import io
import json
from datetime import datetime, timezone
from email.message import Message
from urllib.error import URLError
from urllib.request import HTTPHandler, addinfourl, build_opener
from zoneinfo import ZoneInfo

import pytest
from fastapi.testclient import TestClient

from todo_v2 import alarm
from todo_v2.app import create_app

ORIGIN = "http://ha.invalid"
TOKEN = "test-token"
SAMPLE = {
    "sensor.wake_alarm_next": "2026-12-08T11:45:00Z",
    "sensor.wake_alarm_next_source": "override",
    "sensor.wake_alarm_next_time": "06:45",
    "binary_sensor.wake_alarm_next_enabled": "on",
    "input_datetime.wake_alarm_override": "2026-12-08 06:45:00",
    "input_boolean.wake_alarm_done_today": "off",
    "input_boolean.awake_today": "off",
    "input_datetime.wake_alarm_weekday_time": "06:30:00",
    "input_datetime.wake_alarm_weekend_time": "08:30:00",
    "input_boolean.wake_alarm_weekday_enabled": "on",
    "input_boolean.wake_alarm_weekend_enabled": "off",
}


class FakeHA(HTTPHandler):
    def __init__(self):
        self.calls = []
        self.states = SAMPLE.copy()
        self.fail_method = None

    def http_open(self, request):
        assert request.get_header("Authorization") == "Bearer " + TOKEN
        assert request.timeout == 3
        method = request.get_method()
        payload = json.loads(request.data) if request.data else None
        self.calls.append((method, request.selector, payload))
        if method == self.fail_method:
            raise URLError(ORIGIN + TOKEN)
        if method == "GET":
            entity = request.selector.removeprefix("/api/states/")
            result = {"entity_id": entity, "state": self.states[entity], "attributes": {"ignored": TOKEN}}
        else:
            result = []
        response = addinfourl(io.BytesIO(json.dumps(result).encode()), Message(), request.full_url, 200)
        response.msg = "OK"
        return response


@pytest.fixture
def fake(monkeypatch):
    upstream = FakeHA()
    monkeypatch.setattr(alarm, "build_opener", lambda *args: build_opener(*args, upstream))
    return upstream


@pytest.fixture
def configured(fake, monkeypatch):
    monkeypatch.setenv("TODO_V2_HA_URL", ORIGIN)
    monkeypatch.setenv("TODO_V2_HA_TOKEN", TOKEN)


@pytest.fixture
def client(configured):
    # December 7 in the server's local timezone.
    return TestClient(create_app(clock=lambda: datetime(2026, 12, 8, 2, tzinfo=timezone.utc)))


def test_allowlist_precedes_transport(fake):
    ha = alarm.HomeAssistant(ORIGIN, TOKEN)
    with pytest.raises(ValueError):
        ha.read("sensor.unrelated")
    for entity, service in [
        ("input_boolean.unrelated", alarm.ON), ("input_boolean.unrelated", alarm.OFF),
        (alarm.AWAKE, "input_boolean.toggle"), (alarm.AWAKE, alarm.SET), (alarm.OVERRIDE, alarm.ON),
        (alarm.ENABLED["weekday"], "input_boolean.toggle"),
        (alarm.DONE, alarm.OFF), (alarm.DONE, alarm.ON),
    ]:
        with pytest.raises(ValueError):
            ha.write(entity, service)
    with pytest.raises(ValueError):
        ha.write(alarm.DONE, alarm.OFF, skip_today=True)
    with pytest.raises(ValueError):
        ha.write(alarm.ENABLED["weekday"], alarm.ON, entity_id=alarm.DONE)
    with pytest.raises(ValueError):
        ha.write(alarm.TIMES["weekend"], alarm.SET, datetime=alarm.CLEAR)
    with pytest.raises(ValueError):
        ha.write(alarm.TIMES["weekend"], alarm.SET, time="08:30")
    with pytest.raises(ValueError):
        ha.write(alarm.OVERRIDE, alarm.SET, datetime="2026-12-08T06:45:00")
    assert fake.calls == []


def test_skip_only(client, fake):
    for path, body in [("done_today/enabled", {"enabled": True}), ("weekday/enabled", {"enabled": True, "entity_id": alarm.DONE}),
                       ("skip-today", {"enabled": False})]:
        assert client.post("/api/alarm/" + path, json=body).status_code == 422
    assert fake.calls == []
    result = client.post("/api/alarm/skip-today", json={})
    assert result.status_code == 200
    assert fake.calls[0] == ("POST", "/api/services/input_boolean/turn_on", {"entity_id": alarm.DONE})
    assert all(method == "GET" for method, _, _ in fake.calls[1:])
    assert result.json()["states"]["done_today"] == "off"  # upstream's value, even after a successful POST
    assert result.json()["states"]["awake_today"] == "off"


def test_awake_today_reads_ha_state(client, fake):
    for value in ("on", "off"):
        fake.states["input_boolean.awake_today"] = value
        assert client.get("/api/alarm").json()["states"]["awake_today"] == value


@pytest.mark.parametrize("at", ["03:00", "03:59:59", "12:00", "12:00:00", "12:00:01", "13:00", "04:99", "06:30:00.1"])
def test_invalid_override(client, fake, at):
    response = client.post("/api/alarm/override", json={"time": at})
    assert response.status_code == 422
    if at.startswith("12:00"):
        assert response.json()["detail"] == "Choose a time from 04:00 through 11:59."
    assert fake.calls == []


@pytest.mark.parametrize("path,body,service,entity,fields", [
    ("override", {"time": "04:00:00"}, "input_datetime/set_datetime", "override", {"datetime": "2026-12-08 04:00:00"}),
    ("override", {"time": "11:59:59"}, "input_datetime/set_datetime", "override", {"datetime": "2026-12-08 11:59:59"}),
    ("override/clear", {}, "input_datetime/set_datetime", "override", {"datetime": "1970-01-01 00:00:00"}),
    ("weekday/time", {"time": "05:51"}, "input_datetime/set_datetime", "weekday_time", {"time": "05:51:00"}),
    ("weekend/time", {"time": "08:32:15"}, "input_datetime/set_datetime", "weekend_time", {"time": "08:32:15"}),
    ("weekday/enabled", {"enabled": False}, "input_boolean/turn_off", "weekday_enabled", {}),
    ("weekend/enabled", {"enabled": True}, "input_boolean/turn_on", "weekend_enabled", {}),
    ("awake-today", {"enabled": True}, "input_boolean/turn_on", "awake_today", {}),
    ("awake-today", {"enabled": False}, "input_boolean/turn_off", "awake_today", {}),
])
def test_write_and_readback(client, fake, path, body, service, entity, fields):
    result = client.post("/api/alarm/" + path, json=body)
    assert result.status_code == 200
    assert fake.calls[0] == ("POST", "/api/services/" + service, {"entity_id": alarm.STATES[entity], **fields})
    assert sorted(fake.calls[1:]) == sorted(("GET", "/api/states/" + key, None) for key in SAMPLE)
    assert result.json()["states"][entity] == SAMPLE[alarm.STATES[entity]]
    assert result.json()["states"]["awake_today"] == SAMPLE["input_boolean.awake_today"]
    assert result.json()["next_day"] == "tomorrow"
    assert result.headers["cache-control"] == "no-store"
    assert ORIGIN not in result.text and TOKEN not in result.text


@pytest.mark.parametrize("hour,minute,expected_date", [
    (1, 0, "2026-12-08"), (3, 59, "2026-12-08"),
    (4, 0, "2026-12-09"), (20, 0, "2026-12-09"),
])
def test_override_uses_local_4am_boundary(configured, fake, monkeypatch, hour, minute, expected_date):
    zone = ZoneInfo("America/Los_Angeles")
    monkeypatch.setenv("TODO_V2_TZ", zone.key)
    instant = datetime(2026, 12, 8, hour, minute, tzinfo=zone).astimezone(timezone.utc)
    client = TestClient(create_app(clock=lambda: instant))
    result = client.post("/api/alarm/override", json={"time": "06:45"})
    assert result.status_code == 200
    assert fake.calls[0][2]["datetime"] == expected_date + " 06:45:00"


@pytest.mark.parametrize("hour,minute,next_date,expected", [
    (1, 0, "2026-12-08", "today"), (3, 59, "2026-12-09", "other"),
    (4, 0, "2026-12-08", "today"), (4, 0, "2026-12-09", "tomorrow"),
    (20, 0, "2026-12-14", "other"),
])
def test_next_day_uses_local_4am_boundary(configured, fake, monkeypatch, hour, minute, next_date, expected):
    zone = ZoneInfo("America/Los_Angeles")
    monkeypatch.setenv("TODO_V2_TZ", zone.key)
    instant = datetime(2026, 12, 8, hour, minute, tzinfo=zone).astimezone(timezone.utc)
    fake.states[alarm.STATES["next"]] = f"{next_date}T06:45:00-08:00"
    client = TestClient(create_app(clock=lambda: instant))
    assert client.get("/api/alarm").json()["next_day"] == expected


@pytest.mark.parametrize("stamp,expected", [
    pytest.param("2026-12-07T04:00:00+00:00", "today", id="late-evening"),
    pytest.param("2026-12-07T06:00:00Z", "today", id="before-next-reset"),
    pytest.param("2026-12-07T12:00:00+00:00", "tomorrow", id="weekday-morning"),
])
def test_next_day_from_utc_in_detroit(configured, fake, monkeypatch, stamp, expected):
    zone = ZoneInfo("America/Detroit")
    monkeypatch.setenv("TODO_V2_TZ", zone.key)
    now = datetime(2026, 12, 6, 22, tzinfo=zone)
    fake.states[alarm.STATES["next"]] = stamp
    client = TestClient(create_app(clock=lambda: now))
    assert client.get("/api/alarm").json()["next_day"] == expected


@pytest.mark.parametrize("failure,route,status", [
    ("GET", "", "unavailable"), ("GET", "/skip-today", "unavailable"), ("POST", "/skip-today", "write_failed"),
])
def test_failure_after_good_read(client, fake, failure, route, status, caplog):
    assert client.get("/api/alarm").json()["states"]["next_time"] == "06:45"
    fake.fail_method = failure
    result = client.post("/api/alarm" + route, json={}) if route else client.get("/api/alarm")
    assert result.status_code in (502, 503)
    assert result.json() == {"status": status}
    assert TOKEN not in caplog.text and ORIGIN not in caplog.text


def test_unknown_next_and_invalid_state(client, fake):
    fake.states["sensor.wake_alarm_next"] = "unknown"
    snapshot = client.get("/api/alarm").json()
    assert snapshot["states"]["next"] == "unknown"
    assert snapshot["next_day"] is None
    fake.states["sensor.wake_alarm_next_source"] = TOKEN
    assert client.get("/api/alarm").json() == {"status": "unavailable"}


@pytest.mark.parametrize("partial", [None, "URL", "TOKEN"])
def test_unconfigured_today_still_works(monkeypatch, tmp_path, fake, partial):
    monkeypatch.setenv("TODO_V2_DB", str(tmp_path / "sample.db"))
    if partial:
        monkeypatch.setenv("TODO_V2_HA_" + partial, ORIGIN if partial == "URL" else TOKEN)
    with TestClient(create_app()) as client:
        assert client.get("/api/alarm").json() == {"status": "unconfigured"}
        assert client.post("/api/alarm/skip-today", json={}).status_code == 503
        assert client.post("/api/alarm/awake-today", json={"enabled": True}).status_code == 503
        client.post("/api/tasks", json={"title": "Sort paint samples", "today": True}).raise_for_status()
        assert client.get("/api/tasks/today").json()[0]["title"] == "Sort paint samples"
    assert fake.calls == []
