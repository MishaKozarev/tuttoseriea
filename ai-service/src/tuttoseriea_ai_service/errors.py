import logging
import re
from http import HTTPStatus
from typing import Any
from uuid import uuid4

from fastapi import FastAPI, Request, status
from fastapi.exceptions import RequestValidationError
from fastapi.responses import JSONResponse
from starlette.exceptions import HTTPException as StarletteHTTPException

from tuttoseriea_ai_service.api_models import (
    REQUEST_ID_PATTERN,
    ErrorDetail,
    ErrorEnvelope,
)
from tuttoseriea_ai_service.structured_logging import exception_context

REQUEST_ID_HEADER = "X-Request-ID"

ERROR_CODE_FORBIDDEN = "FORBIDDEN"
ERROR_CODE_INTERNAL_API_KEY_INVALID = "INTERNAL_API_KEY_INVALID"
ERROR_CODE_INTERNAL_API_KEY_MISSING = "INTERNAL_API_KEY_MISSING"
ERROR_CODE_INTERNAL_SERVER_ERROR = "INTERNAL_SERVER_ERROR"
ERROR_CODE_METHOD_NOT_ALLOWED = "METHOD_NOT_ALLOWED"
ERROR_CODE_NOT_FOUND = "NOT_FOUND"
ERROR_CODE_UNAUTHORIZED = "UNAUTHORIZED"
ERROR_CODE_VALIDATION_ERROR = "VALIDATION_ERROR"

_REQUEST_ID_PATTERN = re.compile(REQUEST_ID_PATTERN)
_INTERNAL_ERROR_MESSAGE = "Internal server error"
_VALIDATION_ERROR_MESSAGE = "Request validation failed"

logger = logging.getLogger(__name__)

_ERROR_DOCUMENTATION = {
    400: ("Bad request", "HTTP_400"),
    413: ("Request too large", "HTTP_413"),
    401: ("Missing internal API key", ERROR_CODE_INTERNAL_API_KEY_MISSING),
    403: ("Invalid internal API key", ERROR_CODE_INTERNAL_API_KEY_INVALID),
    404: ("Resource not found", ERROR_CODE_NOT_FOUND),
    405: ("Method not allowed", ERROR_CODE_METHOD_NOT_ALLOWED),
    422: (_VALIDATION_ERROR_MESSAGE, ERROR_CODE_VALIDATION_ERROR),
    500: (_INTERNAL_ERROR_MESSAGE, ERROR_CODE_INTERNAL_SERVER_ERROR),
}
_FRAMEWORK_RESPONSES = {
    404: "NotFoundResponse",
    405: "MethodNotAllowedResponse",
    422: "ValidationErrorResponse",
}


def request_id_response_header() -> dict[str, Any]:
    return {
        REQUEST_ID_HEADER: {
            "description": "Matches error.requestId on error responses.",
            "required": True,
            "schema": {"type": "string", "pattern": REQUEST_ID_PATTERN},
        },
    }


def error_responses(*status_codes: int) -> dict[int, dict[str, Any]]:
    """Explicit responses also replace FastAPI's native validation-error schema."""
    result = {}
    for status_code in status_codes:
        message, code = _ERROR_DOCUMENTATION[status_code]
        result[status_code] = {
            "model": ErrorEnvelope,
            "description": message,
            "headers": request_id_response_header(),
            "content": {
                "application/json": {
                    "example": {
                        "error": {
                            "code": code,
                            "message": message,
                            "requestId": "example-request",
                        },
                    },
                },
            },
        }
    return result


def _document_error_contract(app: FastAPI) -> None:
    default_openapi = app.openapi

    def openapi() -> dict[str, Any]:
        if app.openapi_schema is not None:
            return app.openapi_schema
        schema = default_openapi()
        reusable = schema.setdefault("components", {}).setdefault("responses", {})
        # A router-generated 404/405 has no matching path+method operation. Keep
        # its schema reusable without inventing API paths or supported methods.
        for status_code, name in _FRAMEWORK_RESPONSES.items():
            response = error_responses(status_code)[status_code]
            del response["model"]
            response["content"]["application/json"]["schema"] = {
                "$ref": "#/components/schemas/ErrorEnvelope",
            }
            reusable[name] = response
        for path in schema.get("paths", {}).values():
            for method, operation in path.items():
                if method not in {
                    "get",
                    "post",
                    "put",
                    "patch",
                    "delete",
                    "options",
                    "head",
                    "trace",
                }:
                    continue
                parameters = operation.setdefault("parameters", [])
                if not any(
                    p.get("in") == "header"
                    and p.get("name", "").lower() == REQUEST_ID_HEADER.lower()
                    for p in parameters
                ):
                    parameters.append(
                        {
                            "name": REQUEST_ID_HEADER,
                            "in": "header",
                            "required": False,
                            "description": (
                                "Optional correlation ID. "
                                "Trimmed valid values are reused; "
                                "missing or invalid values are replaced by a UUID. "
                                "Invalid values do not cause validation errors."
                            ),
                            "schema": {"type": "string"},
                        }
                    )
        return schema

    app.openapi = openapi


class ApplicationError(Exception):
    def __init__(self, *, code: str, message: str, status_code: int) -> None:
        super().__init__(message)
        self.code = code
        self.message = message
        self.status_code = status_code


def normalize_request_id(value: str | None) -> str | None:
    request_id = value.strip() if value is not None else None

    if not request_id or not _REQUEST_ID_PATTERN.fullmatch(request_id):
        return None

    return request_id


def create_request_id() -> str:
    return str(uuid4())


def get_request_id(request: Request) -> str:
    state_request_id = normalize_request_id(getattr(request.state, "request_id", None))

    if state_request_id is not None:
        return state_request_id

    request_id = (
        normalize_request_id(
            request.headers.get(REQUEST_ID_HEADER),
        )
        or create_request_id()
    )
    request.state.request_id = request_id
    return request_id


def error_response(
    request: Request,
    *,
    code: str,
    message: str,
    status_code: int,
) -> JSONResponse:
    request_id = get_request_id(request)

    envelope = ErrorEnvelope(
        error=ErrorDetail(code=code, message=message, requestId=request_id),
    )
    return JSONResponse(
        envelope.model_dump(mode="json"),
        headers={REQUEST_ID_HEADER: request_id},
        status_code=status_code,
    )


def _http_error_code(status_code: int) -> str:
    return {
        status.HTTP_401_UNAUTHORIZED: ERROR_CODE_UNAUTHORIZED,
        status.HTTP_403_FORBIDDEN: ERROR_CODE_FORBIDDEN,
        status.HTTP_404_NOT_FOUND: ERROR_CODE_NOT_FOUND,
        status.HTTP_405_METHOD_NOT_ALLOWED: ERROR_CODE_METHOD_NOT_ALLOWED,
    }.get(status_code, f"HTTP_{status_code}")


def _http_error_message(status_code: int) -> str:
    message = {
        status.HTTP_401_UNAUTHORIZED: "Unauthorized",
        status.HTTP_403_FORBIDDEN: "Forbidden",
        status.HTTP_404_NOT_FOUND: "Resource not found",
        status.HTTP_405_METHOD_NOT_ALLOWED: "Method not allowed",
    }.get(status_code)

    if message is not None:
        return message

    try:
        return HTTPStatus(status_code).phrase
    except ValueError:
        return "HTTP error"


async def request_id_middleware(request: Request, call_next: Any) -> Any:
    request_id = (
        normalize_request_id(
            request.headers.get(REQUEST_ID_HEADER),
        )
        or create_request_id()
    )
    request.state.request_id = request_id

    response = await call_next(request)
    response.headers[REQUEST_ID_HEADER] = request_id
    route_path = getattr(request.scope.get("route"), "path", None)
    logger.info(
        "AI service request completed",
        extra={
            "context": {
                "event": "http.request",
                "method": request.method,
                "path": route_path if isinstance(route_path, str) else "<unmatched>",
                "statusCode": response.status_code,
            },
            "request_id": request_id,
        },
    )
    return response


async def application_error_handler(
    request: Request,
    exception: ApplicationError,
) -> JSONResponse:
    return error_response(
        request,
        code=exception.code,
        message=exception.message,
        status_code=exception.status_code,
    )


async def validation_error_handler(
    request: Request,
    _exception: RequestValidationError,
) -> JSONResponse:
    return error_response(
        request,
        code=ERROR_CODE_VALIDATION_ERROR,
        message=_VALIDATION_ERROR_MESSAGE,
        status_code=422,
    )


async def http_exception_handler(
    request: Request,
    exception: StarletteHTTPException,
) -> JSONResponse:
    return error_response(
        request,
        code=_http_error_code(exception.status_code),
        message=_http_error_message(exception.status_code),
        status_code=exception.status_code,
    )


async def unexpected_exception_handler(
    request: Request,
    exception: Exception,
) -> JSONResponse:
    request_id = get_request_id(request)
    logger.error(
        "Unexpected AI service exception",
        extra={
            "context": {
                "event": "api.unexpected_error",
                **exception_context(exception),
            },
            "request_id": request_id,
        },
    )

    return error_response(
        request,
        code=ERROR_CODE_INTERNAL_SERVER_ERROR,
        message=_INTERNAL_ERROR_MESSAGE,
        status_code=status.HTTP_500_INTERNAL_SERVER_ERROR,
    )


def register_error_handling(app: FastAPI) -> None:
    _document_error_contract(app)
    app.middleware("http")(request_id_middleware)
    app.add_exception_handler(ApplicationError, application_error_handler)
    app.add_exception_handler(RequestValidationError, validation_error_handler)
    app.add_exception_handler(StarletteHTTPException, http_exception_handler)
    app.add_exception_handler(Exception, unexpected_exception_handler)
