"""The shared vocabulary for task attribution, loaded once per app instance."""
from pathlib import Path

from fastapi import HTTPException
from pydantic import BaseModel, ConfigDict


class Registry(BaseModel):
    model_config = ConfigDict(extra="forbid")
    bots: dict[str, str]
    models: dict[str, str]

    @classmethod
    def load(cls, path: Path | None):
        source = path or Path(__file__).with_name("registry.json")
        return cls.model_validate_json(source.read_bytes())

    def validate_slug(self, field: str, value: str | None) -> str | None:
        if value is None or value == "":
            return None
        if value not in (self.bots if field == "agent" else self.models):
            raise HTTPException(422, f"Unknown {field} slug")
        return value
