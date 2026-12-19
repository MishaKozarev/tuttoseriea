import logging
import os
from collections.abc import AsyncIterator
from contextlib import asynccontextmanager

from fastapi import APIRouter, Depends, FastAPI, HTTPException, Request
from fastapi.routing import APIRoute
from starlette.types import Message, Receive, Scope, Send

from tuttoseriea_ai_service.api_models import HealthResponse
from tuttoseriea_ai_service.config import load_settings
from tuttoseriea_ai_service.errors import (
    error_responses,
    register_error_handling,
    request_id_response_header,
)
from tuttoseriea_ai_service.execution import (
    ExecutionRequest,
    Outcome,
    execute,
    local_generator,
)
from tuttoseriea_ai_service.security import require_internal_api_key
from tuttoseriea_ai_service.structured_logging import (
    configure_logging,
    exception_context,
)

configure_logging()

logger = logging.getLogger(__name__)


class LimitedRoute(APIRoute):
    async def handle(self, scope: Scope, receive: Receive, send: Send) -> None:
        remaining = 512 * 1024

        async def limited() -> Message:
            nonlocal remaining
            message = await receive()
            remaining -= len(message.get("body", b""))
            if remaining < 0:
                raise HTTPException(413)
            return message

        await super().handle(scope, limited, send)


@asynccontextmanager
async def lifespan(app: FastAPI) -> AsyncIterator[None]:
    try:
        app.state.settings = load_settings()
        app.state.generator = (
            local_generator()
            if os.getenv("AI_GENERATION_TEST_MODE") == "synthetic"
            else None
        )
    except Exception as exception:
        logger.error(
            "AI service startup failed",
            extra={
                "context": {
                    "event": "service.startup_failed",
                    **exception_context(exception),
                },
                "request_id": None,
            },
        )
        raise

    logger.info(
        "AI service startup complete",
        extra={
            "context": {"event": "service.startup_complete"},
            "request_id": None,
        },
    )
    yield


def create_app() -> FastAPI:
    app = FastAPI(
        title="TuttoSerieA AI Service",
        version="0.1.0",
        summary="Internal FastAPI service foundation for AI workflows.",
        description=(
            "All responses include X-Request-ID. Application and framework errors "
            "use ErrorEnvelope; error.requestId matches that header. Unknown URLs "
            "return 404/NOT_FOUND; unsupported methods return 405/METHOD_NOT_ALLOWED "
            "(see reusable NotFoundResponse and MethodNotAllowedResponse). "
            "Operations with validated input use ValidationErrorResponse (422)."
        ),
        responses=error_responses(500),
        lifespan=lifespan,
    )
    register_error_handling(app)

    @app.get(
        "/health",
        tags=["health"],
        response_model=HealthResponse,
        responses={200: {"headers": request_id_response_header()}},
    )
    def health() -> HealthResponse:
        return HealthResponse(status="ok")

    @app.get(
        "/internal/health",
        tags=["internal"],
        dependencies=[Depends(require_internal_api_key)],
        response_model=HealthResponse,
        responses={
            200: {"headers": request_id_response_header()},
            **error_responses(401, 403),
        },
    )
    def internal_health() -> HealthResponse:
        return HealthResponse(status="ok")

    internal = APIRouter(route_class=LimitedRoute)

    @internal.post(
        "/internal/generation/execute",
        tags=["internal"],
        dependencies=[Depends(require_internal_api_key)],
        response_model=Outcome,
        responses={
            200: {"headers": request_id_response_header()},
            **error_responses(400, 401, 403, 413, 422),
        },
    )
    async def generation(request: Request, data: ExecutionRequest) -> Outcome:
        return await execute(data, request.app.state.generator)

    app.include_router(internal)
    return app


app = create_app()
