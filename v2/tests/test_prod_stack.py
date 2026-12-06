import re
from pathlib import Path

import yaml


STACK = Path(__file__).resolve().parents[1] / "portainer-stack.yml"


def required(value, name):
    assert re.fullmatch(r"\$\{" + name + r":\?[^}]+\}", value)


def test_stack_image_storage_and_startup():
    source = STACK.read_text()
    services = yaml.safe_load(source)["services"]
    init, app = services["init"], services["todo"]
    required(app["image"], "TODO_V2_IMAGE")
    assert "latest" not in source and ":v2\n" not in source
    assert not re.search(r"\b(?:\d{1,3}\.){3}\d{1,3}\b", source)
    assert app["depends_on"] == {"init": {"condition": "service_completed_successfully"}}
    assert app["restart"] == "unless-stopped"
    assert app["network_mode"] == "host"
    assert init["command"] == ["mkdir", "-p", "/target/data"]
    [parent_mount] = init["volumes"]
    assert parent_mount.endswith(":/target")
    parent = parent_mount.removesuffix(":/target")
    required(parent, "TODO_V2_DATA_DIR")
    data, legacy = app["volumes"]
    assert data == parent + "/data:/data"
    required(legacy["source"], "TODO_V2_LEGACY_DIR")
    assert legacy == {"type": "bind", "source": legacy["source"], "target": "/legacy",
                      "read_only": True, "bind": {"create_host_path": False}}


def test_stack_configuration():
    source = STACK.read_text()
    assert "TODO_V2_V1_DB" not in source
    env = yaml.safe_load(source)["services"]["todo"]["environment"].copy()
    required(env.pop("API_TOKEN"), "API_TOKEN")
    for name in ("TODO_V2_BRIEFING_URL", "TODO_V2_GITHUB_TOKEN", "TODO_V2_GITHUB_REPOS",
                 "TODO_V2_HA_URL", "TODO_V2_HA_TOKEN"):
        assert env.pop(name) == "${" + name + ":-}"
    assert env == {
        "TZ": "America/Detroit", "TODO_V2_TZ": "America/Detroit", "TODO_V2_PORT": "7670",
        "TODO_V2_DB": "/data/todo-v2.db",
    }
