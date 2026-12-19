"""Trusted LOCAL workflow. No provider, prompt or class lookup from user input."""

import asyncio
from typing import Literal

from pydantic import BaseModel, ConfigDict, Field

from .fake_generation import FakeStructuredGenerator
from .generation import (
    GenerationError,
    GenerationErrorCode,
    GenerationRequest,
    StructuredGenerator,
)

INSTRUCTIONS = "Return synthetic items."


class Closed(BaseModel):
    model_config = ConfigDict(extra="forbid", strict=True)


class Snapshot(Closed):
    text: str = Field(max_length=65536, repr=False)


class Profile(Closed):
    provider: Literal["fake"]
    model: Literal["synthetic"]
    maxOutputTokens: int = Field(ge=1, le=4096)
    maxOutputBytes: int = Field(ge=1, le=65536)
    timeoutMs: int = Field(ge=1, le=60000)


class ExecutionRequest(Closed):
    operationId: str = Field(pattern=r"^[a-f0-9]{8}(-[a-f0-9]{4}){3}-[a-f0-9]{12}$")
    workflowKey: Literal["synthetic.structured.v1"]
    workflowVersion: Literal["v1"]
    promptVersion: Literal["v1"]
    generationProfileVersion: Literal["fake.v1"]
    inputSchemaVersion: int = Field(ge=1, le=1)
    inputSnapshot: Snapshot
    generationConfig: Profile
    remainingMs: int = Field(ge=1, le=60000)


class Item(Closed):
    label: str


class SyntheticResult(Closed):
    items: list[Item]


class Usage(Closed):
    inputTokens: int = Field(ge=0, le=2147483647)
    outputTokens: int = Field(ge=0, le=4096)


class Success(Closed):
    status: Literal["succeeded"] = "succeeded"
    operationId: str
    resultSchemaVersion: Literal[1] = 1
    payload: SyntheticResult
    usage: Usage | None


class NotStarted(Closed):
    status: Literal["not_started"] = "not_started"
    operationId: str
    code: Literal[
        "VERSION_UNAVAILABLE",
        "INVALID_REQUEST",
        "INVALID_CONFIGURATION",
        "UNSUPPORTED_SCHEMA",
        "DEADLINE_EXPIRED",
        "TEMPORARY_NOT_STARTED",
    ]


class Failed(Closed):
    status: Literal["failed"] = "failed"
    operationId: str
    code: Literal[
        "REFUSAL", "INCOMPLETE_OUTPUT", "INVALID_OUTPUT", "OUTPUT_LIMIT_EXCEEDED"
    ]


class Unknown(Closed):
    status: Literal["outcome_unknown"] = "outcome_unknown"
    operationId: str


type Outcome = Success | NotStarted | Failed | Unknown


def local_generator() -> FakeStructuredGenerator:
    return FakeStructuredGenerator(payload=b'{"items":[{"label":"synthetic"}]}')


async def execute(
    data: ExecutionRequest, generator: StructuredGenerator | None
) -> Outcome:
    oid = data.operationId
    if generator is None:
        return NotStarted(operationId=oid, code="VERSION_UNAVAILABLE")
    profile = data.generationConfig
    if data.remainingMs > profile.timeoutMs or "\0" in data.inputSnapshot.text:
        return NotStarted(operationId=oid, code="INVALID_REQUEST")
    deadline = asyncio.get_running_loop().time() + data.remainingMs / 1000
    try:
        result = await generator.generate(
            GenerationRequest(
                instructions=INSTRUCTIONS,
                input_text=data.inputSnapshot.text,
                output_schema=SyntheticResult,
                max_output_tokens=profile.maxOutputTokens,
                max_output_bytes=profile.maxOutputBytes,
                deadline_at=deadline,
            )
        )
    except GenerationError as error:
        if error.code == GenerationErrorCode.OUTCOME_UNKNOWN:
            return Unknown(operationId=oid)
        if error.code in {
            GenerationErrorCode.REFUSAL,
            GenerationErrorCode.INCOMPLETE_OUTPUT,
            GenerationErrorCode.INVALID_OUTPUT,
            GenerationErrorCode.OUTPUT_LIMIT_EXCEEDED,
        }:
            return Failed(operationId=oid, code=error.code.value)
        return NotStarted(operationId=oid, code=error.code.value)
    usage = result.usage
    return Success(
        operationId=oid,
        payload=result.data,
        usage=Usage(inputTokens=usage.input_tokens, outputTokens=usage.output_tokens)
        if usage
        else None,
    )
