import os
import re
from collections.abc import Mapping
from dataclasses import dataclass, field

from .generation import MAX_OUTPUT_TOKENS, GenerationError, GenerationErrorCode

AI_SERVICE_INTERNAL_API_KEY_ENV = "AI_SERVICE_INTERNAL_API_KEY"


class ConfigurationError(RuntimeError):
    pass


@dataclass(frozen=True, slots=True)
class Settings:
    ai_service_internal_api_key: str


def require_env(env: Mapping[str, str], name: str) -> str:
    value = env.get(name)

    if value is None or value.strip() == "":
        raise ConfigurationError(f"{name} is required")

    return value


def load_settings(env: Mapping[str, str] | None = None) -> Settings:
    source = os.environ if env is None else env

    return Settings(
        ai_service_internal_api_key=require_env(
            source,
            AI_SERVICE_INTERNAL_API_KEY_ENV,
        ),
    )


@dataclass(frozen=True, slots=True)
class OpenAIGenerationSettings:
    api_key: str = field(repr=False)
    model: str
    max_output_tokens: int = MAX_OUTPUT_TOKENS

    def __post_init__(self) -> None:
        if (
            type(self.api_key) is not str
            or not re.fullmatch(r"[!-~]+", self.api_key)
            or type(self.model) is not str
            or not re.fullmatch(r"[A-Za-z0-9][A-Za-z0-9._:-]*", self.model)
            or type(self.max_output_tokens) is not int
            or not 1 <= self.max_output_tokens <= MAX_OUTPUT_TOKENS
        ):
            raise GenerationError(GenerationErrorCode.INVALID_CONFIGURATION)


def load_openai_generation_settings(
    env: Mapping[str, str] | None = None,
) -> OpenAIGenerationSettings:
    """Load provider settings only when the caller opts in to the adapter."""
    source = os.environ if env is None else env
    limit = source.get("OPENAI_MAX_OUTPUT_TOKENS", str(MAX_OUTPUT_TOKENS))
    if (
        type(limit) is not str
        or len(limit) > len(str(MAX_OUTPUT_TOKENS))
        or not limit.isascii()
        or not limit.isdecimal()
    ):
        raise GenerationError(GenerationErrorCode.INVALID_CONFIGURATION)
    return OpenAIGenerationSettings(
        api_key=source.get("OPENAI_API_KEY", ""),
        model=source.get("OPENAI_STRUCTURED_MODEL", ""),
        max_output_tokens=int(limit),
    )
