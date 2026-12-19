import json
from uuid import uuid4

import pytest
from fastapi.testclient import TestClient

from tuttoseriea_ai_service.execution import INSTRUCTIONS
from tuttoseriea_ai_service.fake_generation import FakeStructuredGenerator
from tuttoseriea_ai_service.generation import GenerationErrorCode, GenerationUsage

PATH = "/internal/generation/execute"


@pytest.fixture
def data():
    return dict(
        operationId=str(uuid4()),
        workflowKey="synthetic.structured.v1",
        workflowVersion="v1",
        promptVersion="v1",
        generationProfileVersion="fake.v1",
        inputSchemaVersion=1,
        inputSnapshot={"text": "sensitive-input"},
        generationConfig=dict(
            provider="fake",
            model="synthetic",
            timeoutMs=10000,
            maxOutputTokens=4096,
            maxOutputBytes=65536,
        ),
        remainingMs=9000,
    )


def test_auth_limits_and_default_disabled(
    app, data, internal_auth_headers, monkeypatch
):
    monkeypatch.delenv("AI_GENERATION_TEST_MODE", raising=False)
    with TestClient(app) as client:
        assert client.post(PATH, json=data).status_code == 401
        assert (
            client.post(
                PATH, json=data, headers={"X-Internal-API-Key": "bad"}
            ).status_code
            == 403
        )
        response = client.post(PATH, json=data, headers=internal_auth_headers)
        assert response.json()["code"] == "VERSION_UNAVAILABLE"
        response = client.post(
            PATH,
            content=b" " * (512 * 1024 + 1),
            headers={**internal_auth_headers, "Content-Type": "application/json"},
        )
        assert response.status_code == 413
        assert response.json()["error"]["code"] == "HTTP_413"


def test_maximum_escaped_http_envelopes(app, data, internal_auth_headers, monkeypatch):
    monkeypatch.setenv("AI_GENERATION_TEST_MODE", "synthetic")
    data["inputSnapshot"]["text"] = "\x01" * (65536 - len(INSTRUCTIONS))
    assert 380 * 1024 < len(json.dumps(data)) < 512 * 1024
    empty = b'{"items":[{"label":""}]}'
    size = 65536 - len(empty)
    payload = empty.replace(
        b'""', b'"' + b"\\u0001" * (size // 6) + b"x" * (size % 6) + b'"'
    )
    assert len(payload) == 65536
    fake = FakeStructuredGenerator(
        payload=payload, usage=GenerationUsage(2147483647, 4096)
    )
    with TestClient(app) as client:
        app.state.generator = fake
        response = client.post(PATH, json=data, headers=internal_auth_headers)
        assert response.status_code == 200
        assert 65536 < len(response.content) < 128 * 1024
        assert response.json()["usage"]["outputTokens"] == 4096
        data["inputSnapshot"]["text"] += "x"
        assert (
            client.post(PATH, json=data, headers=internal_auth_headers).json()["code"]
            == "INVALID_REQUEST"
        )
        assert fake.attempts == 1


@pytest.mark.parametrize(
    "override",
    [
        {"workflowVersion": "v2"},
        {"instructions": "unsafe"},
        {"promptVersion": "v9"},
        {"workflowKey": "arbitrary"},
        {"inputSnapshot": {"text": "x", "extra": True}},
        {"generationProfileVersion": "other"},
        {"inputSchemaVersion": True},
    ],
)
def test_closed_registry(app, data, internal_auth_headers, override, monkeypatch):
    monkeypatch.setenv("AI_GENERATION_TEST_MODE", "synthetic")
    with TestClient(app) as client:
        response = client.post(
            PATH, json=data | override, headers=internal_auth_headers
        )
        assert response.status_code == 422
        assert "sensitive-input" not in response.text
        assert app.state.generator.attempts == 0


@pytest.mark.parametrize(
    ("code", "state"),
    [
        ("REFUSAL", "failed"),
        ("INCOMPLETE_OUTPUT", "failed"),
        ("OUTCOME_UNKNOWN", "outcome_unknown"),
        ("TEMPORARY_NOT_STARTED", "not_started"),
    ],
)
def test_attempt(app, data, internal_auth_headers, code, state, caplog):
    with TestClient(app) as client:
        fake = FakeStructuredGenerator(error=GenerationErrorCode(code))
        app.state.generator = fake
        response = client.post(
            PATH, json=data, headers={**internal_auth_headers, "X-Request-ID": "job-1"}
        )
        assert response.headers["X-Request-ID"] == "job-1"
        assert response.json()["status"] == state
        assert fake.attempts == 1
        for secret in ("sensitive-input", "expected-key", INSTRUCTIONS):
            assert secret not in caplog.text + response.text
