import asyncio
import json
from typing import Annotated

import pytest
from pydantic import BaseModel, ConfigDict, Field, WithJsonSchema, create_model

from tuttoseriea_ai_service._openai_output import decode_response, openai_schema
from tuttoseriea_ai_service.generation import (
    GenerationError,
    GenerationErrorCode,
    GenerationRequest,
)


class Closed(BaseModel):
    model_config = ConfigDict(extra="forbid")


class Answer(Closed):
    label: str


class HiddenConstraint(Closed):
    label: Annotated[str, Field(min_length=4), WithJsonSchema({"type": "string"})]


class ChangedType(Closed):
    count: Annotated[int, WithJsonSchema({"type": "string"})]


class OpenExport(Closed):
    model_config = ConfigDict(json_schema_extra={"additionalProperties": True})
    label: str


class ConstrainedNested(Closed):
    model_config = ConfigDict(str_min_length=4)
    labels: list[str]


class ListOfConstrained(Closed):
    details: list[ConstrainedNested]


class ExternalRef(Closed):
    label: Annotated[str, WithJsonSchema({"$ref": "https://example.invalid/schema"})]


@pytest.mark.parametrize(
    "model",
    [HiddenConstraint, ChangedType, OpenExport, ListOfConstrained, ExternalRef],
)
def test_export_cannot_relax_validated_shape(model: type[BaseModel]) -> None:
    with pytest.raises(GenerationError) as caught:
        openai_schema(model)
    assert caught.value.code is GenerationErrorCode.UNSUPPORTED_SCHEMA
    assert caught.value.__context__ is None


def test_depth_limit_follows_local_refs() -> None:
    model = Answer
    for level in range(9):
        model = create_model(f"Layer{level}", __base__=Closed, nested=(model, ...))
    assert openai_schema(model)["type"] == "object"
    model = create_model("TooDeep", __base__=Closed, nested=(model, ...))
    with pytest.raises(GenerationError) as caught:
        openai_schema(model)
    assert caught.value.code is GenerationErrorCode.UNSUPPORTED_SCHEMA


def test_error_from_schema_hook_is_sanitized() -> None:
    def broken_export(*_args):
        raise RuntimeError("private fixture marker")

    class Broken(Closed):
        model_config = ConfigDict(json_schema_extra=broken_export)
        name: str

    with pytest.raises(GenerationError) as caught:
        openai_schema(Broken)
    assert str(caught.value) == "UNSUPPORTED_SCHEMA"
    assert caught.value.__context__ is None


def _decode(envelope: bytes) -> Answer:
    async def scenario() -> Answer:
        request = GenerationRequest(
            instructions="synthetic",
            input_text="synthetic",
            output_schema=Answer,
            max_output_tokens=50,
            max_output_bytes=100,
            deadline_at=asyncio.get_running_loop().time() + 10,
        )
        return decode_response(request, envelope).data

    return asyncio.run(scenario())


@pytest.mark.parametrize(
    "envelope",
    [
        b'{"object":"response","status":"failed","status":"completed"}',
        b'{"object":"response","status":"completed","other":NaN}',
        b'{"status":"incomplete"}',
        b'{"object":"response","status":"failed"}',
        b'{"object":"response","status":"completed","error":{"code":"server_error"}}',
    ],
)
def test_damaged_or_conflicting_envelope_is_not_terminal_evidence(envelope) -> None:
    with pytest.raises(GenerationError) as caught:
        _decode(envelope)
    assert caught.value.code is GenerationErrorCode.OUTCOME_UNKNOWN
    assert caught.value.__context__ is None


def test_known_reasoning_item_can_precede_final_text() -> None:
    envelope = {
        "object": "response",
        "status": "completed",
        "output": [
            {"type": "reasoning", "summary": []},
            {
                "type": "message",
                "role": "assistant",
                "status": "completed",
                "content": [{"type": "output_text", "text": '{"label":"ok"}'}],
            },
        ],
    }
    assert _decode(json.dumps(envelope).encode()) == Answer(label="ok")
