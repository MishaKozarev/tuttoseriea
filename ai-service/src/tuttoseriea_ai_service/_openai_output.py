"""Strict Structured Outputs schema and Responses API decoding."""

import asyncio
import json
from typing import Any

from pydantic import BaseModel
from pydantic.json_schema import model_json_schema

from .generation import (
    GenerationError,
    GenerationErrorCode,
    GenerationRequest,
    GenerationResult,
    GenerationUsage,
    _unique_fields,
    decode_result,
)

_PRIMITIVES = {"str": "string", "int": "integer", "bool": "boolean"}
_ANNOTATIONS = {"title", "description"}


def _check_schema(model: type[BaseModel], schema: dict) -> None:
    # validate_request has already checked the supported Pydantic model graph.
    # Compare its validation shape to the export: Pydantic allows JSON Schema
    # hooks/metadata to replace a field's type or hide a real constraint.
    core = model.__pydantic_core_schema__
    core_defs = {item["ref"]: item for item in core.get("definitions", [])}
    if core["type"] == "definitions":
        core = core["schema"]
    defs = schema.get("$defs", {})
    used_defs: set[str] = set()
    seen: set[tuple[int, int, int]] = set()
    property_counts: dict[int, tuple[int, int]] = {}

    def check(node: dict, expected: dict, depth: int) -> None:
        if expected["type"] == "definition-ref":
            expected = core_defs[expected["schema_ref"]]
        if "$ref" in node:
            ref = node["$ref"]
            if (
                node.keys() - (_ANNOTATIONS | {"$ref"})
                or any(not isinstance(node[k], str) for k in _ANNOTATIONS & node.keys())
                or not ref.startswith("#/$defs/")
                or expected["type"] != "model"
            ):
                raise ValueError
            name = ref.removeprefix("#/$defs/")
            used_defs.add(name)
            node = defs[name]
        key = (id(node), id(expected), depth)
        if key in seen:
            return
        seen.add(key)
        if any(not isinstance(node[k], str) for k in _ANNOTATIONS & node.keys()):
            raise ValueError
        keys = node.keys() - _ANNOTATIONS
        if node is schema:
            keys.discard("$defs")
        kind = expected["type"]
        if kind in _PRIMITIVES or kind == "list":
            # A common profile across model snapshots. Reject constrained core
            # types even when a customized schema export hides the constraint.
            if expected.keys() - {"type", "metadata", "strict", "ref", "items_schema"}:
                raise ValueError
        if kind in _PRIMITIVES:
            if keys != {"type"} or node["type"] != _PRIMITIVES[kind]:
                raise ValueError
            return
        if depth > 10:
            raise ValueError
        if kind == "list":
            if keys != {"type", "items"} or node["type"] != "array":
                raise ValueError
            check(node["items"], expected["items_schema"], depth + 1)
            return
        if kind != "model" or node.get("type") != "object":
            raise ValueError
        fields = expected["schema"]["fields"]
        if not fields and "required" not in node:
            # Pydantic omits required for the empty, closed object.
            node["required"] = []
            keys.add("required")
        if (
            keys != {"type", "properties", "required", "additionalProperties"}
            or node["additionalProperties"] is not False
            or node["properties"].keys() != fields.keys()
            or not isinstance(node["required"], list)
            or sorted(node["required"]) != sorted(fields)
            or {"str_min_length", "str_max_length"} & expected["config"].keys()
        ):
            raise ValueError
        property_counts[id(node)] = (len(fields), sum(map(len, fields)))
        for field, info in fields.items():
            check(node["properties"][field], info["schema"], depth + 1)

    check(schema, core, 1)
    if (
        used_defs != defs.keys()
        or sum(count for count, _ in property_counts.values()) > 5000
        or sum(size for _, size in property_counts.values()) + sum(map(len, defs))
        > 120_000
    ):
        raise ValueError


def openai_schema(model: type[BaseModel]) -> dict:
    try:
        schema = model_json_schema(model, by_alias=False, mode="validation")
        _check_schema(model, schema)
        return schema
    except Exception:
        # A schema hook may raise an exception containing application data.
        pass
    raise GenerationError(GenerationErrorCode.UNSUPPORTED_SCHEMA)


def _invalid_constant(_: str) -> None:
    raise ValueError


def _usage(value: Any) -> GenerationUsage | None:
    if value is None:
        return None
    if not isinstance(value, dict):
        raise GenerationError(GenerationErrorCode.INVALID_OUTPUT)
    counts = [value.get(name) for name in ("input_tokens", "output_tokens")]
    if any(type(n) is not int or n < 0 for n in counts):
        raise GenerationError(GenerationErrorCode.INVALID_OUTPUT)
    return GenerationUsage(*counts)


def _completed_text(output: Any) -> str:
    if not isinstance(output, list) or not output:
        raise GenerationError(GenerationErrorCode.INVALID_OUTPUT)
    # A reasoning item may precede the final answer. Tool outputs or a second
    # assistant message cannot be combined into the requested JSON document.
    if any(
        not isinstance(item, dict) or item.get("type") != "reasoning"
        for item in output[:-1]
    ):
        raise GenerationError(GenerationErrorCode.INVALID_OUTPUT)
    message = output[-1]
    if (
        not isinstance(message, dict)
        or message.get("type") != "message"
        or message.get("role") != "assistant"
        or message.get("status", "completed") != "completed"
        or message.get("phase") not in (None, "final_answer")
    ):
        raise GenerationError(GenerationErrorCode.INVALID_OUTPUT)
    content = message.get("content")
    if not isinstance(content, list) or len(content) != 1:
        raise GenerationError(GenerationErrorCode.INVALID_OUTPUT)
    part = content[0]
    if isinstance(part, dict):
        if part.get("type") == "refusal" and isinstance(part.get("refusal"), str):
            raise GenerationError(GenerationErrorCode.REFUSAL)
        if part.get("type") == "output_text" and isinstance(part.get("text"), str):
            return part["text"]
    raise GenerationError(GenerationErrorCode.INVALID_OUTPUT)


def decode_response[T: BaseModel](
    request: GenerationRequest[T], envelope: bytes | bytearray
) -> GenerationResult[T]:
    try:
        value = json.loads(
            envelope.decode("utf-8"),
            object_pairs_hook=_unique_fields,
            parse_constant=_invalid_constant,
        )
    except ValueError, RecursionError:
        value = None
    if (
        asyncio.get_running_loop().time() >= request.deadline_at
        or not isinstance(value, dict)
        or value.get("object") != "response"
        or value.get("error") is not None
    ):
        raise GenerationError(GenerationErrorCode.OUTCOME_UNKNOWN)
    if value.get("status") == "incomplete":
        raise GenerationError(GenerationErrorCode.INCOMPLETE_OUTPUT)
    if (
        value.get("status") != "completed"
        or value.get("incomplete_details") is not None
    ):
        raise GenerationError(GenerationErrorCode.OUTCOME_UNKNOWN)
    text = _completed_text(value.get("output"))
    if len(text) > request.max_output_bytes:
        raise GenerationError(GenerationErrorCode.OUTPUT_LIMIT_EXCEEDED)
    try:
        payload = text.encode("utf-8")
    except UnicodeEncodeError:
        payload = None
    if payload is None:
        raise GenerationError(GenerationErrorCode.INVALID_OUTPUT)
    return decode_result(request, payload, _usage(value.get("usage")))
