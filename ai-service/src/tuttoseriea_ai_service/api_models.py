from typing import Annotated, Literal

from pydantic import BaseModel, ConfigDict, Field

REQUEST_ID_PATTERN = r"^[A-Za-z0-9._:-]{1,128}$"


class HealthResponse(BaseModel):
    model_config = ConfigDict(extra="forbid", strict=True)

    status: Literal["ok"]


class ErrorDetail(BaseModel):
    model_config = ConfigDict(extra="forbid", strict=True)

    code: str
    message: str
    requestId: Annotated[str, Field(pattern=REQUEST_ID_PATTERN)]


class ErrorEnvelope(BaseModel):
    model_config = ConfigDict(extra="forbid", strict=True)

    error: ErrorDetail
