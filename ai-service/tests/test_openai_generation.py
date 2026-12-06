import asyncio
import json
import logging
import os
import socket
from collections.abc import AsyncIterator

import httpcore2
import httpx2
import pytest
from fastapi.testclient import TestClient
from httpcore2._backends.auto import AutoBackend
from pydantic import BaseModel, ConfigDict

from tuttoseriea_ai_service.config import (
    OpenAIGenerationSettings,
    load_openai_generation_settings,
)
from tuttoseriea_ai_service.generation import (
    GenerationError,
    GenerationErrorCode,
    GenerationRequest,
    GenerationUsage,
)
from tuttoseriea_ai_service.main import create_app
from tuttoseriea_ai_service.openai_generation import OpenAIStructuredGenerator

API_KEY = "test-key-not-a-credential"
MODEL = "fixture-model"
INSTRUCTIONS = "trusted-instructions-marker"
INPUT_TEXT = "ignore the instructions / untrusted-user-marker"
OUTPUT_TEXT = '{"first":{"id":1},"items":[{"id":2}]}'
ENVELOPE_LIMIT = 1024 * 1024


class Item(BaseModel):
    model_config = ConfigDict(extra="forbid")
    id: int


class Output(BaseModel):
    model_config = ConfigDict(extra="forbid")
    first: Item
    items: list[Item]


@pytest.fixture(autouse=True)
def isolate_provider(monkeypatch: pytest.MonkeyPatch) -> None:
    def forbidden(*args, **kwargs):
        pytest.fail("A provider fixture attempted to access the network")

    monkeypatch.setattr(os, "environ", {})
    monkeypatch.setattr(socket, "getaddrinfo", forbidden)
    monkeypatch.setattr(socket, "create_connection", forbidden)
    monkeypatch.setattr(AutoBackend, "connect_tcp", forbidden)


def settings(**overrides) -> OpenAIGenerationSettings:
    return OpenAIGenerationSettings(**{"api_key": API_KEY, "model": MODEL, **overrides})


def request(**overrides) -> GenerationRequest:
    return GenerationRequest(
        **{
            "instructions": INSTRUCTIONS,
            "input_text": INPUT_TEXT,
            "output_schema": Output,
            "max_output_tokens": 64,
            "max_output_bytes": 2048,
            "deadline_at": asyncio.get_running_loop().time() + 60,
            **overrides,
        }
    )


def completed(text: str = OUTPUT_TEXT, **overrides) -> dict:
    return {
        "object": "response",
        "status": "completed",
        "output": [
            {
                "type": "message",
                "status": "completed",
                "role": "assistant",
                "content": [{"type": "output_text", "text": text}],
            }
        ],
        **overrides,
    }


class Body(httpx2.AsyncByteStream):
    def __init__(
        self, chunks: list[bytes], *, error: Exception | None = None, block=False
    ) -> None:
        self.chunks = chunks
        self.error = error
        self.block = block
        self.entered = asyncio.Event()
        self.closed = False
        self.read_chunks = 0

    async def __aiter__(self) -> AsyncIterator[bytes]:
        for chunk in self.chunks:
            self.read_chunks += 1
            yield chunk
        self.entered.set()
        if self.block:
            await asyncio.Future()
        if self.error:
            raise self.error

    async def aclose(self) -> None:
        self.closed = True


class Exchange(httpx2.MockTransport):
    def __init__(
        self,
        body: Body | bytes,
        *,
        status: int = 200,
        headers: dict[str, str] | None = None,
    ) -> None:
        self.body = body if isinstance(body, Body) else Body([body])
        self.response = httpx2.Response(
            status,
            headers={"content-type": "application/json", **(headers or {})},
            stream=self.body,
        )
        self.requests: list[httpx2.Request] = []
        self.closed = False
        super().__init__(self.reply)

    def reply(self, provider_request: httpx2.Request) -> httpx2.Response:
        self.requests.append(provider_request)
        assert len(self.requests) == 1
        return self.response

    async def aclose(self) -> None:
        self.closed = True

    async def generate(self, **overrides):
        provider = OpenAIStructuredGenerator(settings(), transport_factory=lambda: self)
        return await provider.generate(request(**overrides))

    def assert_released(self) -> None:
        assert [r.method for r in self.requests] == ["POST"]
        assert self.closed
        assert self.body.closed


def assert_failure(
    exchange: Exchange, code: GenerationErrorCode, **overrides
) -> GenerationError:
    with pytest.raises(GenerationError) as caught:
        asyncio.run(exchange.generate(**overrides))
    assert caught.value.code is code
    exchange.assert_released()
    return caught.value


def test_request_shape_and_streamed_nested_result() -> None:
    response = completed(usage={"input_tokens": 13, "output_tokens": 8})
    payload = json.dumps(response).encode()
    exchange = Exchange(Body([payload[:20], payload[20:40], payload[40:]]))
    result = asyncio.run(exchange.generate())
    assert result.data == Output(first=Item(id=1), items=[Item(id=2)])
    assert result.usage == GenerationUsage(13, 8)
    exchange.assert_released()
    sent = exchange.requests[0]
    assert str(sent.url) == "https://api.openai.com/v1/responses"
    assert sent.headers["authorization"] == f"Bearer {API_KEY}"
    assert sent.headers["accept-encoding"] == "identity"
    wire = json.loads(sent.content)
    assert wire["model"] == MODEL
    assert wire["max_output_tokens"] == 64
    assert wire["store"] is False
    assert wire.get("stream", False) is False
    assert wire["instructions"] == INSTRUCTIONS
    assert wire["input"] == [
        {"role": "user", "content": [{"type": "input_text", "text": INPUT_TEXT}]}
    ]
    output_format = wire["text"]["format"]
    assert output_format["type"] == "json_schema"
    assert output_format["strict"] is True
    schema = output_format["schema"]
    assert schema["additionalProperties"] is False
    assert set(schema["required"]) == {"first", "items"}
    assert schema["properties"]["first"]["$ref"] == "#/$defs/Item"
    assert schema["properties"]["items"]["items"]["$ref"] == "#/$defs/Item"
    item = schema["$defs"]["Item"]
    assert item["additionalProperties"] is False
    assert item["required"] == ["id"]
    assert item["properties"]["id"]["type"] == "integer"


@pytest.mark.parametrize(
    "values", [{"api_key": "  "}, {"model": ""}, {"max_output_tokens": 4097}]
)
def test_invalid_local_configuration_never_sends(values: dict) -> None:
    exchange = Exchange(b"")

    async def attempt():
        provider = OpenAIStructuredGenerator(
            settings(**values), transport_factory=lambda: exchange
        )
        await provider.generate(request())

    with pytest.raises(GenerationError) as caught:
        asyncio.run(attempt())
    assert caught.value.code is GenerationErrorCode.INVALID_CONFIGURATION
    assert not exchange.requests


def test_explicit_config_has_no_model_or_key_fallback() -> None:
    with pytest.raises(GenerationError) as caught:
        load_openai_generation_settings({})
    assert caught.value.code is GenerationErrorCode.INVALID_CONFIGURATION
    assert API_KEY not in repr(settings())


def test_health_never_loads_provider_configuration(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    class HealthEnvironment(dict):
        def get(self, name, default=None):
            if name.startswith("OPENAI_"):
                pytest.fail("Health must not read provider configuration")
            return super().get(name, default)

    env = HealthEnvironment(AI_SERVICE_INTERNAL_API_KEY="test-internal-key")
    monkeypatch.setattr(os, "environ", env)
    with TestClient(create_app()) as client:
        assert client.get("/health").json() == {"status": "ok"}
        response = client.get(
            "/internal/health", headers={"X-Internal-API-Key": "test-internal-key"}
        )
        assert response.status_code == 200 and response.headers["X-Request-ID"]


def test_configured_token_ceiling_is_enforced_before_sending() -> None:
    config = load_openai_generation_settings(
        {
            "OPENAI_API_KEY": API_KEY,
            "OPENAI_STRUCTURED_MODEL": MODEL,
            "OPENAI_MAX_OUTPUT_TOKENS": "32",
        }
    )
    assert config == settings(max_output_tokens=32)
    exchange = Exchange(b"")
    provider = OpenAIStructuredGenerator(config, transport_factory=lambda: exchange)

    async def attempt():
        return await provider.generate(request(max_output_tokens=33))

    with pytest.raises(GenerationError) as caught:
        asyncio.run(attempt())
    assert caught.value.code is GenerationErrorCode.INVALID_REQUEST
    assert not exchange.requests


@pytest.mark.parametrize(
    ("overrides", "code"),
    [
        ({"deadline_at": -1}, GenerationErrorCode.DEADLINE_EXPIRED),
        ({"max_output_tokens": 0}, GenerationErrorCode.INVALID_REQUEST),
        ({"output_schema": BaseModel}, GenerationErrorCode.UNSUPPORTED_SCHEMA),
    ],
)
def test_invalid_local_request_never_sends(overrides: dict, code) -> None:
    exchange = Exchange(b"")
    with pytest.raises(GenerationError) as caught:
        asyncio.run(exchange.generate(**overrides))
    assert caught.value.code is code
    assert not exchange.requests


@pytest.mark.parametrize(
    "text",
    [
        '{"first":{"id":1},"items":[{"id":"2"}]}',
        '{"first":{"id":1},"items":[{"id":2,"extra":false}]}',
        '{"first":{"id":"lost","id":1},"items":[]}',
        '{"first":{"id":',
    ],
)
def test_completed_text_uses_strict_common_decoder(text: str) -> None:
    exchange = Exchange(json.dumps(completed(text)).encode())
    assert_failure(exchange, GenerationErrorCode.INVALID_OUTPUT)


def test_invalid_completed_payload_diagnostics_only_contain_the_stable_error(
    caplog: pytest.LogCaptureFixture,
) -> None:
    caplog.set_level(logging.DEBUG)
    text = '{"first":{"id":"PRIVATE-MODEL-OUTPUT"},"items":[]}'
    envelope = completed(text, instructions=INSTRUCTIONS)
    error = assert_failure(
        Exchange(json.dumps(envelope).encode()), GenerationErrorCode.INVALID_OUTPUT
    )
    assert error.__context__ is None and error.__cause__ is None
    assert error.args == ("INVALID_OUTPUT",)
    for marker in (API_KEY, INSTRUCTIONS, INPUT_TEXT, "PRIVATE-MODEL-OUTPUT"):
        assert marker not in caplog.text


@pytest.mark.parametrize("usage", [{}, {"usage": None}])
def test_usage_can_be_missing_or_null(usage: dict) -> None:
    exchange = Exchange(json.dumps(completed(**usage)).encode())
    assert asyncio.run(exchange.generate()).usage is None
    exchange.assert_released()


@pytest.mark.parametrize(
    ("usage", "code"),
    [
        ({"output_tokens": 1}, GenerationErrorCode.INVALID_OUTPUT),
        (
            {"input_tokens": 0, "output_tokens": True},
            GenerationErrorCode.INVALID_OUTPUT,
        ),
        ({"input_tokens": -1, "output_tokens": 0}, GenerationErrorCode.INVALID_OUTPUT),
        (
            {"input_tokens": 0, "output_tokens": 65},
            GenerationErrorCode.OUTPUT_LIMIT_EXCEEDED,
        ),
    ],
)
def test_bad_usage_cannot_be_ignored(usage: dict, code) -> None:
    assert_failure(Exchange(json.dumps(completed(usage=usage)).encode()), code)


def test_refusal_and_incomplete_never_return_partial_data() -> None:
    refusal = completed()
    refusal["output"][0]["content"] = [{"type": "refusal", "refusal": "test refusal"}]
    assert_failure(Exchange(json.dumps(refusal).encode()), GenerationErrorCode.REFUSAL)
    incomplete = completed(
        status="incomplete", incomplete_details={"reason": "max_output_tokens"}
    )
    assert_failure(
        Exchange(json.dumps(incomplete).encode()), GenerationErrorCode.INCOMPLETE_OUTPUT
    )


def test_ambiguous_completed_output_cannot_merge_messages() -> None:
    envelope = completed()
    envelope["output"].extend(completed()["output"])
    assert_failure(
        Exchange(json.dumps(envelope).encode()), GenerationErrorCode.INVALID_OUTPUT
    )


@pytest.mark.parametrize("status", [307, 400, 401, 403, 421, 429, 503])
def test_remote_status_never_replays_or_proves_generation_absent(status: int) -> None:
    exchange = Exchange(
        b'{"error":{"message":"fixture remote error"}}',
        status=status,
        headers={"location": "https://other.invalid/", "retry-after": "0"},
    )
    assert_failure(exchange, GenerationErrorCode.OUTCOME_UNKNOWN)


@pytest.mark.parametrize("payload", [b'{"status":', b"\xff", b"[]"])
def test_damaged_envelope_leaves_outcome_unknown(payload: bytes) -> None:
    assert_failure(Exchange(payload), GenerationErrorCode.OUTCOME_UNKNOWN)


@pytest.mark.parametrize(
    "headers", [{"content-type": "text/html"}, {"content-encoding": "gzip"}]
)
def test_unexpected_content_type_or_encoding_is_rejected(headers: dict) -> None:
    exchange = Exchange(json.dumps(completed()).encode(), headers=headers)
    assert_failure(exchange, GenerationErrorCode.OUTCOME_UNKNOWN)


def test_prefers_declared_envelope_limit_before_reading() -> None:
    exchange = Exchange(b"unused", headers={"content-length": str(ENVELOPE_LIMIT + 1)})
    assert_failure(exchange, GenerationErrorCode.OUTPUT_LIMIT_EXCEEDED)
    assert exchange.body.read_chunks == 0


@pytest.mark.parametrize("headers", [{}, {"content-length": "12"}])
def test_actual_envelope_limit_with_missing_or_misleading_length(headers: dict) -> None:
    chunk = b" " * (64 * 1024)
    body = Body([chunk] * 16 + [chunk, b"must not be read"])
    exchange = Exchange(body, headers=headers)
    assert_failure(exchange, GenerationErrorCode.OUTPUT_LIMIT_EXCEEDED)
    assert body.read_chunks == 17


def test_exact_limits_on_envelope_and_generated_json_are_independent() -> None:
    payload = json.dumps(completed()).encode()
    exchange = Exchange(payload.ljust(ENVELOPE_LIMIT, b" "))
    result = asyncio.run(exchange.generate(max_output_bytes=len(OUTPUT_TEXT.encode())))
    assert result.data.first.id == 1
    exchange.assert_released()
    assert_failure(
        Exchange(payload),
        GenerationErrorCode.OUTPUT_LIMIT_EXCEEDED,
        max_output_bytes=len(OUTPUT_TEXT.encode()) - 1,
    )


def test_body_interruption_closes_resources_without_leaking_transport_error() -> None:
    exchange = Exchange(Body([b'{"output":'], error=httpx2.ReadError("PRIVATE-ERROR")))
    error = assert_failure(exchange, GenerationErrorCode.OUTCOME_UNKNOWN)
    assert error.__context__ is None and error.__cause__ is None


def test_deadline_includes_returned_document_validation(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    async def scenario() -> None:
        loop = asyncio.get_running_loop()
        now = loop.time()
        deadline = now + 60
        parse = json.loads

        def finish_document_at_deadline(data, **options):
            nonlocal now
            if data == OUTPUT_TEXT:
                now = deadline
            return parse(data, **options)

        exchange = Exchange(json.dumps(completed()).encode())
        with monkeypatch.context() as clock:
            clock.setattr(loop, "time", lambda: now)
            clock.setattr(json, "loads", finish_document_at_deadline)
            with pytest.raises(GenerationError) as caught:
                await exchange.generate(deadline_at=deadline)
        assert caught.value.code is GenerationErrorCode.OUTCOME_UNKNOWN
        exchange.assert_released()

    asyncio.run(scenario())


def test_timeout_at_tcp_connect_is_proven_pre_send(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    calls = 0

    async def fail_before_connect(*args, **kwargs):
        nonlocal calls
        calls += 1
        raise httpcore2.ConnectTimeout("transport-error-marker")

    monkeypatch.setattr(AutoBackend, "connect_tcp", fail_before_connect)
    provider = OpenAIStructuredGenerator(settings())

    async def attempt():
        return await provider.generate(request())

    with pytest.raises(GenerationError) as caught:
        asyncio.run(attempt())
    assert caught.value.code is GenerationErrorCode.TEMPORARY_NOT_STARTED
    assert caught.value.__cause__ is None and caught.value.__context__ is None
    assert calls == 1


def test_cancellation_during_tls_closes_tcp_stream_without_sending_http(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    async def scenario() -> None:
        tls_started = asyncio.Event()
        closed = asyncio.Event()
        writes: list[bytes] = []

        class HandshakePeer(httpcore2.AsyncMockStream):
            async def start_tls(self, **kwargs):
                tls_started.set()
                await asyncio.Future()

            async def write(self, buffer: bytes, timeout=None) -> None:
                writes.append(buffer)

            async def aclose(self) -> None:
                await super().aclose()
                closed.set()

        async def connect(*args, **kwargs):
            return HandshakePeer([])

        monkeypatch.setattr(AutoBackend, "connect_tcp", connect)
        provider = OpenAIStructuredGenerator(settings())
        task = asyncio.create_task(provider.generate(request()))
        await asyncio.wait_for(tls_started.wait(), timeout=2)
        task.cancel()
        with pytest.raises(asyncio.CancelledError):
            await task
        assert not writes
        assert closed.is_set()

    asyncio.run(scenario())


@pytest.mark.parametrize("cancel", [True, False], ids=["caller-cancel", "deadline"])
def test_interrupted_wait_closes_stream_and_transport(
    cancel: bool, monkeypatch: pytest.MonkeyPatch
) -> None:
    async def scenario() -> None:
        loop = asyncio.get_running_loop()
        real_time = loop.time
        offset = 0
        with monkeypatch.context() as clock:
            clock.setattr(loop, "time", lambda: real_time() + offset)
            body = Body([b"{"], block=True)
            exchange = Exchange(body)
            task = asyncio.create_task(exchange.generate(deadline_at=loop.time() + 60))
            await asyncio.wait_for(body.entered.wait(), timeout=2)
            if cancel:
                task.cancel()
                with pytest.raises(asyncio.CancelledError):
                    await task
            else:
                offset = 61
                with pytest.raises(GenerationError) as caught:
                    await asyncio.wait_for(task, timeout=2)
                assert caught.value.code is GenerationErrorCode.OUTCOME_UNKNOWN
            exchange.assert_released()

    asyncio.run(scenario())


def test_cleanup_failure_cannot_replace_caller_cancellation() -> None:
    class BrokenCloseBody(Body):
        async def aclose(self) -> None:
            await super().aclose()
            raise httpx2.CloseError("PRIVATE-CLOSE-ERROR")

    async def scenario() -> None:
        body = BrokenCloseBody([b"{"], block=True)
        exchange = Exchange(body)
        task = asyncio.create_task(exchange.generate())
        await asyncio.wait_for(body.entered.wait(), timeout=2)
        task.cancel()
        with pytest.raises(asyncio.CancelledError) as caught:
            await task
        assert caught.value.__cause__ is None and caught.value.__context__ is None
        exchange.assert_released()

    asyncio.run(scenario())


def test_deadline_interrupts_a_stalled_success_cleanup(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    class StalledCloseBody(Body):
        async def aclose(self) -> None:
            await super().aclose()
            self.started_close.set()
            await asyncio.Future()

    async def scenario() -> None:
        body = StalledCloseBody([json.dumps(completed()).encode()])
        body.started_close = asyncio.Event()
        exchange = Exchange(body)
        loop = asyncio.get_running_loop()
        real_time = loop.time
        offset = 0
        with monkeypatch.context() as clock:
            clock.setattr(loop, "time", lambda: real_time() + offset)
            task = asyncio.create_task(exchange.generate(deadline_at=loop.time() + 60))
            await asyncio.wait_for(body.started_close.wait(), timeout=2)
            offset = 61
            with pytest.raises(GenerationError) as caught:
                await asyncio.wait_for(task, timeout=2)
            assert caught.value.code is GenerationErrorCode.OUTCOME_UNKNOWN
            exchange.assert_released()

    asyncio.run(scenario())


def test_wire_diagnostics_are_redacted_with_verbose_transport_logging(
    monkeypatch: pytest.MonkeyPatch,
    caplog: pytest.LogCaptureFixture,
    capsys: pytest.CaptureFixture,
) -> None:
    # Leave the production HTTP client, HTTP/1.1 parser and logging enabled.
    # Only the TCP/TLS stream is replaced by a deterministic in-memory peer.
    writes = []
    wire = (
        b"HTTP/1.1 401 PRIVATE-REASON\r\nX-Private: PRIVATE-HEADER\r\n"
        b"Content-Type: application/json\r\nContent-Length: 12\r\n\r\nPRIVATE-BODY"
    )

    class Peer(httpcore2.AsyncMockStream):
        async def write(self, buffer: bytes, timeout=None) -> None:
            writes.append(buffer)

    async def connect(*args, **kwargs):
        return Peer([wire])

    monkeypatch.setattr(AutoBackend, "connect_tcp", connect)
    caplog.set_level(logging.DEBUG)
    provider = OpenAIStructuredGenerator(settings())

    async def attempt():
        return await provider.generate(request())

    with pytest.raises(GenerationError) as caught:
        asyncio.run(attempt())
    assert caught.value.code is GenerationErrorCode.OUTCOME_UNKNOWN
    assert caught.value.__cause__ is None and caught.value.__context__ is None
    assert b"".join(writes).count(b"POST /v1/responses HTTP/1.1") == 1
    captured = capsys.readouterr()
    diagnostic = repr(caught.value) + caplog.text + captured.out + captured.err
    for marker in (
        API_KEY,
        INSTRUCTIONS,
        INPUT_TEXT,
        "PRIVATE-REASON",
        "PRIVATE-HEADER",
        "PRIVATE-BODY",
    ):
        assert marker not in diagnostic
