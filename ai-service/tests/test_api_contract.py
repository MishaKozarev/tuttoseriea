from uuid import UUID

import pytest
from fastapi import FastAPI
from fastapi.testclient import TestClient
from pydantic import ValidationError

from tuttoseriea_ai_service.api_models import (
    REQUEST_ID_PATTERN,
    ErrorEnvelope,
    HealthResponse,
)
from tuttoseriea_ai_service.errors import (
    REQUEST_ID_HEADER,
    error_responses,
)


@pytest.mark.parametrize(
    "value",
    [
        {"status": "unavailable"},
        {"status": 1},
        {"status": "ok", "extra": "not allowed"},
        {},
    ],
)
def test_health_model_is_closed_and_literal(value: object) -> None:
    with pytest.raises(ValidationError):
        HealthResponse.model_validate(value)
    assert HealthResponse(status="ok").model_dump() == {"status": "ok"}


@pytest.mark.parametrize(
    "value",
    [
        {"error": {"code": 1, "message": "Safe", "requestId": "id"}},
        {"error": {"code": "FAIL", "message": 1, "requestId": "id"}},
        {"error": {"code": "FAIL", "message": "Safe", "requestId": "bad id"}},
        {
            "error": {
                "code": "FAIL",
                "message": "Safe",
                "requestId": "id",
                "detail": "not allowed",
            }
        },
        {
            "error": {"code": "FAIL", "message": "Safe", "requestId": "id"},
            "detail": "not allowed",
        },
    ],
)
def test_error_model_rejects_coercion_and_extra_fields(value: object) -> None:
    with pytest.raises(ValidationError):
        ErrorEnvelope.model_validate(value)


@pytest.mark.parametrize("case", ["401", "403", "404", "405", "422", "500"])
@pytest.mark.parametrize("request_id", [None, "invalid id!", "  retained-ID:42  "])
def test_runtime_errors_share_the_typed_envelope_and_request_id(
    app: FastAPI,
    case: str,
    request_id: str | None,
) -> None:
    # These fault/validation routes exist only on the fresh test application.
    @app.get("/test/validation", responses=error_responses(422))
    def validation(limit: int) -> dict[str, int]:
        return {"limit": limit}

    @app.get("/test/unexpected")
    def unexpected() -> None:
        raise RuntimeError("secret internal payload")

    cases = {
        "401": ("GET", "/internal/health", {}, "INTERNAL_API_KEY_MISSING"),
        "403": (
            "GET",
            "/internal/health",
            {"X-Internal-API-Key": "wrong-key"},
            "INTERNAL_API_KEY_INVALID",
        ),
        "404": ("GET", "/not-a-route", {}, "NOT_FOUND"),
        "405": ("POST", "/health", {}, "METHOD_NOT_ALLOWED"),
        "422": ("GET", "/test/validation?limit=invalid", {}, "VALIDATION_ERROR"),
        "500": ("GET", "/test/unexpected", {}, "INTERNAL_SERVER_ERROR"),
    }
    method, path, headers, code = cases[case]
    if request_id is not None:
        headers[REQUEST_ID_HEADER] = request_id
    with TestClient(app, raise_server_exceptions=False) as client:
        response = client.request(method, path, headers=headers)

    assert response.status_code == int(case)
    envelope = ErrorEnvelope.model_validate(response.json())
    assert response.json() == envelope.model_dump(mode="json")
    assert envelope.error.code == code
    assert response.headers[REQUEST_ID_HEADER] == envelope.error.requestId
    if request_id == "  retained-ID:42  ":
        assert envelope.error.requestId == "retained-ID:42"
    else:
        assert str(UUID(envelope.error.requestId)) == envelope.error.requestId
    assert "secret internal payload" not in response.text
    assert "wrong-key" not in response.text
    if case == "405":
        assert "Allow" not in response.headers


@pytest.mark.parametrize(
    "payload",
    [
        {"status": "failed"},
        {"status": "ok", "detail": "secret health payload"},
    ],
)
def test_invalid_health_output_becomes_safe_500(
    app: FastAPI,
    payload: dict[str, str],
) -> None:
    @app.get("/test/bad-health", response_model=HealthResponse)
    def bad_health() -> dict[str, str]:
        return payload

    with TestClient(app, raise_server_exceptions=False) as client:
        response = client.get("/test/bad-health")
    assert response.status_code == 500
    assert ErrorEnvelope.model_validate(response.json()).error.code == (
        "INTERNAL_SERVER_ERROR"
    )
    assert "secret health payload" not in response.text


def test_production_openapi_describes_actual_health_and_framework_errors(
    app: FastAPI,
) -> None:
    contract = app.openapi()
    assert app.openapi() is contract
    generation = "/internal/generation/execute"
    assert set(contract["paths"]) == {"/health", "/internal/health", generation}
    post = contract["paths"][generation]["post"]
    assert post["security"] == [{"APIKeyHeader": []}]
    assert set(post["responses"]) == {"200","400","401","403","413","422","500"}
    assert "404/NOT_FOUND" in contract["info"]["description"]
    assert "405/METHOD_NOT_ALLOWED" in contract["info"]["description"]
    schemas = contract["components"]["schemas"]
    assert schemas["HealthResponse"]["additionalProperties"] is False
    assert schemas["HealthResponse"]["required"] == ["status"]
    assert schemas["HealthResponse"]["properties"]["status"]["const"] == "ok"
    assert schemas["ErrorEnvelope"]["additionalProperties"] is False
    assert schemas["ErrorDetail"]["additionalProperties"] is False
    assert set(schemas["ErrorDetail"]["required"]) == {
        "code",
        "message",
        "requestId",
    }
    assert schemas["ErrorDetail"]["properties"]["requestId"]["pattern"] == (
        REQUEST_ID_PATTERN
    )
    for path in ("/health", "/internal/health"):
        operation = contract["paths"][path]["get"]
        responses = operation["responses"]
        assert responses["200"]["content"]["application/json"]["schema"] == {
            "$ref": "#/components/schemas/HealthResponse",
        }
        assert set(responses) == (
            {"200", "500", "401", "403"}
            if path == "/internal/health"
            else {"200", "500"}
        )
        for status_code, response in responses.items():
            assert REQUEST_ID_HEADER in response["headers"]
            assert response["headers"][REQUEST_ID_HEADER]["required"] is True
            if status_code != "200":
                assert response["content"]["application/json"]["schema"] == {
                    "$ref": "#/components/schemas/ErrorEnvelope",
                }
        parameters = operation["parameters"]
        assert len(parameters) == 1
        assert parameters[0]["name"] == REQUEST_ID_HEADER
        assert parameters[0]["in"] == "header"
        assert parameters[0]["required"] is False
        assert "pattern" not in parameters[0]["schema"]
    internal = contract["paths"]["/internal/health"]["get"]
    assert internal["security"] == [{"APIKeyHeader": []}]
    assert "security" not in contract["paths"]["/health"]["get"]
    for name in (
        "ValidationErrorResponse",
        "NotFoundResponse",
        "MethodNotAllowedResponse",
    ):
        response = contract["components"]["responses"][name]
        assert response["content"]["application/json"]["schema"] == {
            "$ref": "#/components/schemas/ErrorEnvelope",
        }
        assert REQUEST_ID_HEADER in response["headers"]
        assert response["headers"][REQUEST_ID_HEADER]["required"] is True


def test_reusable_validation_response_overrides_fastapi_default(app: FastAPI) -> None:
    @app.get("/test/validation", responses=error_responses(422))
    def validation(limit: int) -> dict[str, int]:
        return {"limit": limit}

    contract = app.openapi()
    response = contract["paths"]["/test/validation"]["get"]["responses"]["422"]
    assert response["content"]["application/json"]["schema"] == {
        "$ref": "#/components/schemas/ErrorEnvelope",
    }
    assert "HTTPValidationError" not in contract["components"]["schemas"]
