"""Single-attempt structured generation through the OpenAI Responses API."""

import asyncio
import logging
from collections.abc import Awaitable, Callable
from contextlib import AsyncExitStack
from contextvars import ContextVar

import httpx2
from pydantic import BaseModel

from ._openai_output import decode_response, openai_schema
from .config import OpenAIGenerationSettings
from .generation import (
    GenerationError,
    GenerationErrorCode,
    GenerationRequest,
    GenerationResult,
    validate_request,
)

MAX_ENVELOPE_BYTES = 1024 * 1024
_RESPONSES_URL = "https://api.openai.com/v1/responses"
_provider_io = ContextVar("openai_provider_io", default=False)


def _allow_transport_log(record: logging.LogRecord) -> bool:
    # httpcore2's DEBUG traces can contain raw headers and exception messages.
    # Preserve diagnostic logging for unrelated requests in concurrent tasks.
    return not _provider_io.get()


def _https_transport() -> httpx2.AsyncHTTPTransport:
    return httpx2.AsyncHTTPTransport(trust_env=False, retries=0, http2=False)


def _wire_request(
    settings: OpenAIGenerationSettings, request: GenerationRequest
) -> httpx2.Request:
    user_message = {
        "role": "user",
        "content": [{"type": "input_text", "text": request.input_text}],
    }
    return httpx2.Request(
        "POST",
        _RESPONSES_URL,
        headers={
            "Authorization": f"Bearer {settings.api_key}",
            "Accept": "application/json",
            "Accept-Encoding": "identity",
        },
        json={
            "model": settings.model,
            "instructions": request.instructions,
            "input": [user_message],
            "text": {
                "format": {
                    "type": "json_schema",
                    "name": "structured_result",
                    "strict": True,
                    "schema": openai_schema(request.output_schema),
                }
            },
            "max_output_tokens": request.max_output_tokens,
            "store": False,
            "stream": False,
        },
    )


async def _close_by_deadline(
    close: Callable[[], Awaitable[None]], deadline: float
) -> None:
    # Give each owned resource a close attempt, including the pool if closing
    # the response failed or stalled. Never leave a detached cleanup task.
    async with asyncio.timeout_at(deadline):
        await close()


async def _send_once(
    transport: httpx2.AsyncBaseTransport, request: httpx2.Request, deadline: float
) -> httpx2.Response:
    # In httpcore2 2.13 the pool owns the connection only after TLS succeeds.
    # Keep a close handle during that gap in case cancellation interrupts TLS.
    close_connecting_stream = None

    async def trace(event: str, info: dict) -> None:
        nonlocal close_connecting_stream
        if event == "connection.connect_tcp.complete":
            close_connecting_stream = info["return_value"].aclose
        elif event == "connection.start_tls.complete":
            close_connecting_stream = None

    request.extensions["trace"] = trace
    try:
        try:
            return await transport.handle_async_request(request)
        except (httpx2.ConnectTimeout, httpx2.PoolTimeout):
            # A fresh direct connection timed out before sending HTTP.
            pass
        raise GenerationError(GenerationErrorCode.TEMPORARY_NOT_STARTED)
    finally:
        if close_connecting_stream is not None:
            await _close_by_deadline(close_connecting_stream, deadline)


async def _read_envelope(response: httpx2.Response, deadline: float) -> bytearray:
    if response.status_code != 200:
        # A redirect, authentication error, quota error or 5xx cannot establish
        # the generation outcome. Discard its body without buffering it.
        raise GenerationError(GenerationErrorCode.OUTCOME_UNKNOWN)
    media_type = response.headers.get("content-type", "").partition(";")[0]
    encoding = response.headers.get("content-encoding", "identity")
    if (
        media_type.strip().lower() != "application/json"
        or encoding.lower() != "identity"
    ):
        raise GenerationError(GenerationErrorCode.OUTCOME_UNKNOWN)

    length = response.headers.get("content-length")
    if length is not None:
        if not length.isascii() or not length.isdecimal():
            raise GenerationError(GenerationErrorCode.OUTCOME_UNKNOWN)
        length = length.lstrip("0") or "0"
        if (
            len(length) > len(str(MAX_ENVELOPE_BYTES))
            or int(length) > MAX_ENVELOPE_BYTES
        ):
            raise GenerationError(GenerationErrorCode.OUTPUT_LIMIT_EXCEEDED)

    envelope = bytearray()
    loop = asyncio.get_running_loop()
    async for chunk in response.stream:
        if loop.time() >= deadline:
            raise GenerationError(GenerationErrorCode.OUTCOME_UNKNOWN)
        if len(chunk) > MAX_ENVELOPE_BYTES - len(envelope):
            raise GenerationError(GenerationErrorCode.OUTPUT_LIMIT_EXCEEDED)
        envelope.extend(chunk)
    if length is not None and len(envelope) != int(length):
        raise GenerationError(GenerationErrorCode.OUTCOME_UNKNOWN)
    return envelope


class OpenAIStructuredGenerator:
    def __init__(
        self,
        settings: OpenAIGenerationSettings,
        *,
        transport_factory: Callable[[], httpx2.AsyncBaseTransport] = _https_transport,
    ) -> None:
        if not isinstance(settings, OpenAIGenerationSettings):
            raise GenerationError(GenerationErrorCode.INVALID_CONFIGURATION)
        self._settings = settings
        self._transport_factory = transport_factory
        for name in ("httpcore2.connection", "httpcore2.http11"):
            logging.getLogger(name).addFilter(_allow_transport_log)

    async def generate[T: BaseModel](
        self, request: GenerationRequest[T]
    ) -> GenerationResult[T]:
        validate_request(request)
        if request.max_output_tokens > self._settings.max_output_tokens:
            raise GenerationError(GenerationErrorCode.INVALID_REQUEST)

        loop = asyncio.get_running_loop()
        task = asyncio.current_task()
        initial_cancellations = task.cancelling()
        attempted = False
        log_scope = _provider_io.set(True)
        try:
            # Release the response before the transport, even when the deadline
            # cancels a read. No provider work is handed to a background task.
            async with AsyncExitStack() as resources:
                async with asyncio.timeout_at(request.deadline_at):
                    wire_request = _wire_request(self._settings, request)
                    transport = self._transport_factory()
                    resources.push_async_callback(
                        _close_by_deadline, transport.aclose, request.deadline_at
                    )
                    if loop.time() >= request.deadline_at:
                        raise GenerationError(GenerationErrorCode.DEADLINE_EXPIRED)
                    attempted = True
                    # The transport API sends exactly this request. No client
                    # redirect, auth challenge, cookie or retry loop is involved.
                    response = await _send_once(
                        transport, wire_request, request.deadline_at
                    )
                    resources.push_async_callback(
                        _close_by_deadline, response.aclose, request.deadline_at
                    )
                    envelope = await _read_envelope(response, request.deadline_at)
                    result = decode_response(request, envelope)
        except asyncio.CancelledError:
            # Cleanup may run while a transport error is active. Propagate
            # cancellation outside that exception context.
            code = None
        except GenerationError as exc:
            code = exc.code
        except Exception:
            # Transport, TLS, JSON and cleanup exceptions may retain raw inputs.
            # Never attach them to a domain error. Caller cancellation propagates.
            code = (
                GenerationErrorCode.OUTCOME_UNKNOWN if attempted
                else GenerationErrorCode.INVALID_CONFIGURATION
            )
        else:
            if loop.time() < request.deadline_at:
                return result
            code = GenerationErrorCode.OUTCOME_UNKNOWN
        finally:
            _provider_io.reset(log_scope)
        # A close failure must not replace the caller's cancellation. The
        # timeout context has already removed any cancellation it requested.
        if code is None or task.cancelling() > initial_cancellations:
            raise asyncio.CancelledError()
        if loop.time() >= request.deadline_at:
            code = (
                GenerationErrorCode.OUTCOME_UNKNOWN if attempted
                else GenerationErrorCode.DEADLINE_EXPIRED
            )
        raise GenerationError(code)
