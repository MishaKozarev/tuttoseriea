"""Deterministic, credential-free structured generation for LOCAL and tests."""

import asyncio

from pydantic import BaseModel

from .generation import (
    GenerationError,
    GenerationErrorCode,
    GenerationRequest,
    GenerationResult,
    GenerationUsage,
    decode_result,
    validate_request,
)

_SCRIPTED_ERRORS = frozenset(
    {
        GenerationErrorCode.TEMPORARY_NOT_STARTED,
        GenerationErrorCode.REFUSAL,
        GenerationErrorCode.INCOMPLETE_OUTPUT,
        GenerationErrorCode.OUTCOME_UNKNOWN,
    }
)


class FakeStructuredGenerator:
    def __init__(
        self,
        *,
        payload: bytes | None = None,
        error: GenerationErrorCode | None = None,
        usage: GenerationUsage | None = None,
        gate: asyncio.Event | None = None,
    ) -> None:
        if error is None:
            valid_scenario = type(payload) is bytes
        else:
            valid_scenario = (
                isinstance(error, GenerationErrorCode)
                and error in _SCRIPTED_ERRORS
                and payload is None
                and usage is None
            )
        if (
            not valid_scenario
            or (usage is not None and type(usage) is not GenerationUsage)
            or (gate is not None and not isinstance(gate, asyncio.Event))
        ):
            raise GenerationError(GenerationErrorCode.INVALID_CONFIGURATION)

        self._payload = payload if payload is not None else b""
        self._error = error
        self._usage = usage
        self._gate = gate
        self.attempts = 0
        self.started = asyncio.Event()

    async def generate[T: BaseModel](
        self, request: GenerationRequest[T]
    ) -> GenerationResult[T]:
        validate_request(request)
        loop = asyncio.get_running_loop()
        # No request or prompt is retained. The counter describes attempted
        # dispatches, including a scripted provider refusal/not-started result.
        self.attempts += 1
        self.started.set()
        try:
            async with asyncio.timeout_at(request.deadline_at):
                if self._gate is not None:
                    await self._gate.wait()
        except Exception:
            # Separate the public error from the underlying exception and its text.
            pass
        else:
            if loop.time() < request.deadline_at:
                if self._error is not None:
                    raise GenerationError(self._error)
                return decode_result(request, self._payload, self._usage)
        # A timeout after dispatch is ambiguous. Caller cancellation propagates.
        raise GenerationError(GenerationErrorCode.OUTCOME_UNKNOWN)
