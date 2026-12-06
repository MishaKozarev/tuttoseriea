"""The Pydantic output shapes supported by structured generation."""

from typing import Any

from pydantic import BaseModel


def supports_output_schema(candidate: object) -> bool:
    if not isinstance(candidate, type) or not issubclass(candidate, BaseModel):
        return False
    if candidate is BaseModel or not candidate.__pydantic_complete__:
        return False

    # Inspect Pydantic's compiled validation shape. Exported JSON Schema can
    # hide a validator that transforms or drops unknown input fields.
    schema = candidate.__pydantic_core_schema__
    definitions = {}
    if schema["type"] == "definitions":
        definitions = {item["ref"]: item for item in schema["definitions"]}
        schema = schema["schema"]

    def resolve(node: dict[str, Any]) -> dict[str, Any]:
        if node["type"] == "definition-ref":
            return definitions[node["schema_ref"]]
        return node

    # Pydantic can reuse one nested model many times. Visit each model once,
    # tracking the active path separately to detect recursive schemas.
    active = set()
    checked = set()

    def supports_value(node: dict[str, Any], *, allow_list: bool = True) -> bool:
        node = resolve(node)
        if node.get("serialization"):
            return False
        kind = node["type"]
        if kind == "str":
            return not any(
                node.get(k)
                for k in (
                    "strip_whitespace",
                    "to_upper",
                    "to_lower",
                    "coerce_numbers_to_str",
                )
            )
        if kind in ("int", "bool"):
            return True
        if kind == "list":
            return allow_list and supports_value(node["items_schema"], allow_list=False)
        if kind != "model" or node.get("custom_init") or node.get("post_init"):
            return False
        fields = node["schema"]
        if fields["type"] != "model-fields" or fields.get("computed_fields"):
            return False
        config = node["config"]
        if config.get("extra_fields_behavior") != "forbid" or any(
            config.get(k)
            for k in (
                "str_strip_whitespace",
                "str_to_upper",
                "str_to_lower",
                "coerce_numbers_to_str",
            )
        ):
            return False
        key = id(node)
        if key in active:
            return False
        if key in checked:
            return True
        active.add(key)
        for field in fields["fields"].values():
            if any(
                field.get(k) is not None
                for k in (
                    "validation_alias",
                    "serialization_alias",
                    "serialization_exclude_if",
                )
            ) or field.get("serialization_exclude"):
                return False
            # Defaults, nullable types, functions and mappings have their own
            # node types and are rejected by supports_value.
            if not supports_value(field["schema"]):
                return False
        active.remove(key)
        checked.add(key)
        return True

    try:
        root = resolve(schema)
        return (
            root["type"] == "model"
            and root["cls"] is candidate
            and supports_value(root)
        )
    except KeyError, TypeError, RecursionError:
        return False
