"""Internal, single-attempt structured generation contract."""

import asyncio
import json
import sys
from dataclasses import dataclass, field
from enum import StrEnum
from typing import Protocol

from pydantic import BaseModel, TypeAdapter

from ._generation_schema import supports_output_schema

MAX_INPUT_BYTES = 64 * 1024
MAX_OUTPUT_BYTES = 64 * 1024
MAX_OUTPUT_TOKENS = 4096


class GenerationErrorCode(StrEnum):
    INVALID_REQUEST = "INVALID_REQUEST"
    INVALID_CONFIGURATION = "INVALID_CONFIGURATION"
    UNSUPPORTED_SCHEMA = "UNSUPPORTED_SCHEMA"
    DEADLINE_EXPIRED = "DEADLINE_EXPIRED"
    TEMPORARY_NOT_STARTED = "TEMPORARY_NOT_STARTED"
    REFUSAL = "REFUSAL"
    INCOMPLETE_OUTPUT = "INCOMPLETE_OUTPUT"
    OUTPUT_LIMIT_EXCEEDED = "OUTPUT_LIMIT_EXCEEDED"
    INVALID_OUTPUT = "INVALID_OUTPUT"
    OUTCOME_UNKNOWN = "OUTCOME_UNKNOWN"


class GenerationError(Exception):
    def __init__(self, code: GenerationErrorCode) -> None:
        self.code = code
        super().__init__(code.value)


@dataclass(frozen=True, slots=True)
class GenerationRequest[T: BaseModel]:
    instructions: str = field(repr=False)
    input_text: str = field(repr=False)
    output_schema: type[T]
    max_output_tokens: int
    max_output_bytes: int
    deadline_at: float  # Absolute time on the running event loop's clock.


@dataclass(frozen=True, slots=True)
class GenerationUsage:
    input_tokens: int
    output_tokens: int

    def __post_init__(self) -> None:
        for count in (self.input_tokens, self.output_tokens):
            if type(count) is not int or count < 0:
                raise GenerationError(GenerationErrorCode.INVALID_CONFIGURATION)


@dataclass(frozen=True, slots=True)
class GenerationResult[T: BaseModel]:
    data: T = field(repr=False)
    usage: GenerationUsage | None = None


class StructuredGenerator(Protocol):
    async def generate[T: BaseModel](
        self, request: GenerationRequest[T]
    ) -> GenerationResult[T]: ...


def _validate_output_contract(request: GenerationRequest) -> None:
    for limit, maximum in (
        (request.max_output_tokens, MAX_OUTPUT_TOKENS),
        (request.max_output_bytes, MAX_OUTPUT_BYTES),
    ):
        if type(limit) is not int or not 1 <= limit <= maximum:
            raise GenerationError(GenerationErrorCode.INVALID_REQUEST)
    if not supports_output_schema(request.output_schema):
        raise GenerationError(GenerationErrorCode.UNSUPPORTED_SCHEMA)


def validate_request(request: GenerationRequest) -> None:
    """Run before a provider attempt. No external work has started on failure."""
    if not isinstance(request, GenerationRequest):
        raise GenerationError(GenerationErrorCode.INVALID_REQUEST)
    deadline = request.deadline_at
    if type(deadline) not in (int, float) or not (
        -sys.float_info.max <= deadline <= sys.float_info.max
    ):
        raise GenerationError(GenerationErrorCode.INVALID_REQUEST)

    texts = (request.instructions, request.input_text)
    if any(type(text) is not str for text in texts):
        raise GenerationError(GenerationErrorCode.INVALID_REQUEST)
    if sum(map(len, texts)) > MAX_INPUT_BYTES or any(
        not text.strip() for text in texts
    ):
        raise GenerationError(GenerationErrorCode.INVALID_REQUEST)
    try:
        size = sum(len(text.encode("utf-8")) for text in texts)
    except UnicodeEncodeError:
        # Do not retain an exception containing the original string.
        size = MAX_INPUT_BYTES + 1
    if size > MAX_INPUT_BYTES:
        raise GenerationError(GenerationErrorCode.INVALID_REQUEST)
    _validate_output_contract(request)
    if asyncio.get_running_loop().time() >= deadline:
        raise GenerationError(GenerationErrorCode.DEADLINE_EXPIRED)


def _unique_fields(pairs: list[tuple[str, object]]) -> dict[str, object]:
    fields = dict(pairs)
    if len(fields) != len(pairs):
        raise ValueError("duplicate JSON field")
    return fields


def decode_result[T: BaseModel](
    request: GenerationRequest[T], payload: bytes, usage: GenerationUsage | None = None
) -> GenerationResult[T]:
    """Decode a provider's completed output after a validated request was sent."""
    _validate_output_contract(request)
    if asyncio.get_running_loop().time() >= request.deadline_at:
        raise GenerationError(GenerationErrorCode.OUTCOME_UNKNOWN)
    if type(payload) is not bytes:
        raise GenerationError(GenerationErrorCode.INVALID_OUTPUT)
    if usage is not None and type(usage) is not GenerationUsage:
        raise GenerationError(GenerationErrorCode.INVALID_OUTPUT)
    if len(payload) > request.max_output_bytes or (
        usage is not None and usage.output_tokens > request.max_output_tokens
    ):
        raise GenerationError(GenerationErrorCode.OUTPUT_LIMIT_EXCEEDED)
    try:
        value = json.loads(payload.decode("utf-8"), object_pairs_hook=_unique_fields)
        data = TypeAdapter(request.output_schema).validate_python(
            value, strict=True, extra="forbid"
        )
    except ValueError, RecursionError:
        data = None
    if asyncio.get_running_loop().time() >= request.deadline_at:
        raise GenerationError(GenerationErrorCode.OUTCOME_UNKNOWN)
    if data is None:
        # ValidationError embeds input values. Raise outside its exception context.
        raise GenerationError(GenerationErrorCode.INVALID_OUTPUT)
    return GenerationResult(data, usage)
