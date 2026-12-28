"""Authenticated, read-only YouTube caption retrieval service.

The service retrieves only public captions for an exact 11-character YouTube
video ID. It never accepts URLs, shells, cookies, credentials, or downloads
audio/video. Transcript content is returned once to the authenticated caller
and is never persisted or logged.
"""

from __future__ import annotations

import hmac
import ipaddress
import json
import math
import os
import re
import socket
import threading
import time
from collections import deque
from dataclasses import dataclass
from http import HTTPStatus
from typing import Any, Callable, Iterable, Mapping, Sequence
from urllib.parse import parse_qs, urlsplit

import requests
from requests.adapters import HTTPAdapter
from urllib3.connection import HTTPSConnection as Urllib3HTTPSConnection
from urllib3.connectionpool import HTTPSConnectionPool
from urllib3.exceptions import ConnectTimeoutError, NameResolutionError, NewConnectionError
from urllib3.poolmanager import PoolManager
from urllib3.util import Retry, Timeout
from youtube_transcript_api import (
    AgeRestricted,
    CouldNotRetrieveTranscript,
    FailedToCreateConsentCookie,
    InvalidVideoId,
    IpBlocked,
    NoTranscriptFound,
    PoTokenRequired,
    RequestBlocked,
    TranscriptsDisabled,
    VideoUnavailable,
    VideoUnplayable,
    YouTubeDataUnparsable,
    YouTubeRequestFailed,
    YouTubeTranscriptApi,
    YouTubeTranscriptApiException,
)

SERVICE_NAME = "youtube-transcript"
SERVICE_VERSION = "0.1.0"

TOKEN_FILE_ENV = "YOUTUBE_TRANSCRIPT_API_TOKEN_FILE"
DEFAULT_TOKEN_FILE = "/run/secrets/youtube-transcript-api-token"
TOKEN_FILE_MAX_BYTES = 256
TOKEN_RE = re.compile(r"[A-Za-z0-9_-]{32,128}\Z")

VIDEO_ID_RE = re.compile(r"[A-Za-z0-9_-]{11}\Z")
LANGUAGE_RE = re.compile(r"[A-Za-z]{2,3}(?:-[A-Za-z0-9]{2,8})*\Z")
MAX_LANGUAGE_LENGTH = 35
MAX_LANGUAGES = 5

MAX_REQUEST_BODY_BYTES = 4096
MAX_RESPONSE_BYTES = 2_000_000
MAX_TRANSCRIPT_SEGMENTS = 5000
MAX_TRANSCRIPT_TEXT_CHARS = 750_000

CONNECT_TIMEOUT_SECONDS = 3.0
READ_TIMEOUT_SECONDS = 5.0
PER_REQUEST_TOTAL_TIMEOUT_SECONDS = 8.0
TOTAL_UPSTREAM_TIMEOUT_SECONDS = 12.0

DEFAULT_RATE_LIMIT_REQUESTS = 30
DEFAULT_RATE_LIMIT_WINDOW_SECONDS = 60

ALLOWED_HOST = "www.youtube.com"
ALLOWED_PATH_LIMITS = {
    "/watch": 2_000_000,
    "/youtubei/v1/player": 2_000_000,
    "/api/timedtext": 1_500_000,
}
MAX_UPSTREAM_URL_LENGTH = 4096
INNERTUBE_KEY_RE = re.compile(r"[A-Za-z0-9_-]{1,128}\Z")
CHUNK_SIZE = 16_384

JSON_CONTENT_TYPE = "application/json"

MCP_PATH = "/mcp"
MCP_SUPPORTED_HANDSHAKE_VERSIONS = (
    "2024-11-05",
    "2025-03-26",
    "2025-06-18",
    "2025-11-25",
)
MCP_LATEST_HANDSHAKE_VERSION = "2025-11-25"
MAX_MCP_RESPONSE_BYTES = 4_000_000
MCP_PROTOCOL_VERSION_HEADER = "MCP-Protocol-Version"


class ServiceError(Exception):
    """An error that maps to a fixed public JSON response."""

    def __init__(self, status_code: int, code: str, message: str) -> None:
        super().__init__(message)
        self.status_code = status_code
        self.code = code
        self.message = message


class CaptionsUnavailable(ServiceError):
    """The video has no public caption matching the request."""

    def __init__(self, reason: str, message: str) -> None:
        super().__init__(404, "captions_unavailable", message)
        self.reason = reason


class UpstreamTimeout(ServiceError):
    def __init__(self) -> None:
        super().__init__(504, "upstream_timeout", "Upstream request timed out.")


class OutboundBlocked(ServiceError):
    def __init__(self, message: str = "Outbound request blocked.") -> None:
        super().__init__(502, "outbound_request_blocked", message)


class UpstreamResponseTooLarge(ServiceError):
    def __init__(self) -> None:
        super().__init__(
            502,
            "upstream_response_too_large",
            "Upstream response exceeded the size limit.",
        )


class TranscriptTooLarge(ServiceError):
    def __init__(self) -> None:
        super().__init__(
            502,
            "transcript_too_large",
            "Transcript exceeded the configured size limit.",
        )


class UpstreamError(ServiceError):
    def __init__(
        self,
        code: str = "upstream_error",
        message: str = "Could not retrieve the transcript from YouTube.",
    ) -> None:
        super().__init__(502, code, message)


@dataclass(frozen=True)
class CaptionResult:
    language: str
    language_code: str
    caption_type: str
    is_generated: bool
    segments: list[dict[str, Any]]


class SlidingWindowRateLimiter:
    """Single-process authenticated request limiter."""

    def __init__(
        self,
        max_requests: int = DEFAULT_RATE_LIMIT_REQUESTS,
        window_seconds: float = DEFAULT_RATE_LIMIT_WINDOW_SECONDS,
        clock: Callable[[], float] = time.monotonic,
    ) -> None:
        if max_requests < 1 or window_seconds <= 0:
            raise ValueError("rate limiter limits must be positive")
        self._max_requests = max_requests
        self._window_seconds = float(window_seconds)
        self._clock = clock
        self._events: deque[float] = deque()
        self._lock = threading.Lock()

    def allow(self) -> tuple[bool, int]:
        with self._lock:
            now = self._clock()
            cutoff = now - self._window_seconds
            while self._events and self._events[0] <= cutoff:
                self._events.popleft()
            if len(self._events) >= self._max_requests:
                retry_after = max(1, math.ceil(self._window_seconds - (now - self._events[0])))
                return False, retry_after
            self._events.append(now)
            return True, 0


def _remaining_seconds(deadline: float, now: float | None = None) -> float:
    return deadline - (time.monotonic() if now is None else now)


class PinnedHTTPSConnection(Urllib3HTTPSConnection):
    """HTTPS connection that dials only pre-validated, pinned public IPs."""

    def __init__(
        self,
        *args: Any,
        pinned_ips: Sequence[str] = (),
        **kwargs: Any,
    ) -> None:
        self._pinned_ips = tuple(str(ip) for ip in pinned_ips)
        super().__init__(*args, **kwargs)

    def _new_conn(self) -> Any:
        original_dns_host = self._dns_host
        last_error: Exception | None = None
        try:
            if not self._pinned_ips:
                raise NewConnectionError(self, "No pinned public address is available.")
            for ip in self._pinned_ips:
                # Connect to the already-validated numeric address; urllib3's
                # base _new_conn uses _dns_host for TCP connect while TLS SNI
                # and the HTTP Host header continue to use self.host.
                self._dns_host = ip
                try:
                    return super()._new_conn()
                except (NameResolutionError, NewConnectionError, ConnectTimeoutError) as exc:
                    last_error = exc
            if last_error is not None:
                raise last_error
            raise NewConnectionError(self, "No pinned public address connected.")
        finally:
            self._dns_host = original_dns_host


class PinnedHTTPSConnectionPool(HTTPSConnectionPool):
    ConnectionCls = PinnedHTTPSConnection


class PinnedPoolManager(PoolManager):
    def __init__(self, *args: Any, **kwargs: Any) -> None:
        super().__init__(*args, **kwargs)
        classes = dict(self.pool_classes_by_scheme)
        classes["https"] = PinnedHTTPSConnectionPool
        self.pool_classes_by_scheme = classes
        self._pinned_ips: tuple[str, ...] = ()

    def set_pinned_ips(self, pinned_ips: Sequence[str]) -> None:
        self._pinned_ips = tuple(str(ip) for ip in pinned_ips)
        self.clear()

    def _new_pool(
        self,
        scheme: str,
        host: str,
        port: int,
        request_context: dict[str, Any] | None = None,
    ) -> Any:
        pool = super()._new_pool(scheme, host, port, request_context=request_context)
        if scheme == "https":
            pool.conn_kw["pinned_ips"] = self._pinned_ips
        return pool


class PinnedHTTPAdapter(HTTPAdapter):
    """Requests adapter that passes the current validated DNS pins to pools."""

    def init_poolmanager(
        self,
        connections: int,
        maxsize: int,
        block: bool = False,
        **pool_kwargs: Any,
    ) -> None:
        self._pool_connections = connections
        self._pool_maxsize = maxsize
        self._pool_block = block
        self.poolmanager = PinnedPoolManager(
            num_pools=connections,
            maxsize=maxsize,
            block=block,
            **pool_kwargs,
        )

    def set_pinned_ips(self, pinned_ips: Sequence[str]) -> None:
        self.poolmanager.set_pinned_ips(pinned_ips)


class SafeSession(requests.Session):
    """Strictly bounded requests.Session for the three YouTube endpoints."""

    def __init__(
        self,
        video_id: str,
        deadline: float,
        *,
        resolver: Callable[..., list[tuple[Any, ...]]] = socket.getaddrinfo,
    ) -> None:
        super().__init__()
        self.trust_env = False
        self.proxies = {}
        self.auth = None
        self._video_id = video_id
        self._deadline = deadline
        self._resolver = resolver
        self._allowed_endpoints: frozenset[tuple[str, str]] = frozenset()
        self.headers.update(
            {
                "User-Agent": f"{SERVICE_NAME}/{SERVICE_VERSION}",
                "Connection": "close",
                "Accept-Encoding": "gzip, deflate",
            }
        )
        no_retries = Retry(
            total=0,
            connect=0,
            read=0,
            redirect=0,
            status=0,
            other=0,
            backoff_factor=0,
        )
        self._https_adapter = PinnedHTTPAdapter(max_retries=no_retries)
        self.mount("https://", self._https_adapter)
        self.mount("http://", HTTPAdapter(max_retries=no_retries))

    def set_allowed_endpoints(self, endpoints: Iterable[tuple[str, str]]) -> None:
        self._allowed_endpoints = frozenset((m.upper(), p) for m, p in endpoints)

    def _check_deadline(self) -> float:
        remaining = _remaining_seconds(self._deadline)
        if remaining <= 0:
            raise UpstreamTimeout()
        return remaining

    def _validate_url(self, method: str, url: str) -> str:
        if not isinstance(url, str) or len(url) > MAX_UPSTREAM_URL_LENGTH:
            raise OutboundBlocked()
        parts = urlsplit(url)
        if (
            parts.scheme != "https"
            or parts.hostname != ALLOWED_HOST
            or parts.username is not None
            or parts.password is not None
            or parts.port not in (None, 443)
            or parts.fragment
        ):
            raise OutboundBlocked()
        method = method.upper()
        path = parts.path
        if (method, path) not in self._allowed_endpoints:
            raise OutboundBlocked()
        if path not in ALLOWED_PATH_LIMITS:
            raise OutboundBlocked()

        query = parse_qs(parts.query, keep_blank_values=True)
        if path == "/watch":
            if method != "GET" or query != {"v": [self._video_id]}:
                raise OutboundBlocked()
        elif path == "/youtubei/v1/player":
            keys = query.get("key")
            if (
                method != "POST"
                or set(query) != {"key"}
                or keys is None
                or len(keys) != 1
                or not INNERTUBE_KEY_RE.fullmatch(keys[0])
            ):
                raise OutboundBlocked()
        elif path == "/api/timedtext":
            if method != "GET" or query.get("v") != [self._video_id]:
                raise OutboundBlocked()
        else:  # pragma: no cover - guarded by ALLOWED_PATH_LIMITS
            raise OutboundBlocked()
        return path

    def _validate_resolution(self) -> tuple[str, ...]:
        try:
            infos = self._resolver(
                ALLOWED_HOST,
                443,
                type=socket.SOCK_STREAM,
            )
        except OSError as exc:
            raise OutboundBlocked("Could not resolve the allowlisted host.") from exc
        if not infos:
            raise OutboundBlocked("Could not resolve the allowlisted host.")
        pinned: list[str] = []
        for info in infos:
            address = info[4][0]
            try:
                ip = ipaddress.ip_address(str(address).split("%", 1)[0])
            except ValueError as exc:
                raise OutboundBlocked("Invalid resolved address.") from exc
            if not ip.is_global:
                raise OutboundBlocked("Resolved address is not public.")
            value = str(ip)
            if value not in pinned:
                pinned.append(value)
        if not pinned:
            raise OutboundBlocked("Could not resolve the allowlisted host.")
        return tuple(pinned)

    def _read_bounded_response(self, response: requests.Response, path: str) -> None:
        limit = ALLOWED_PATH_LIMITS[path]
        declared = response.headers.get("Content-Length")
        if declared is not None:
            try:
                declared_length = int(declared, 10)
            except (TypeError, ValueError):
                raise OutboundBlocked("Invalid upstream Content-Length.")
            if declared_length < 0 or declared_length > limit:
                raise UpstreamResponseTooLarge()

        chunks: list[bytes] = []
        total = 0
        try:
            for chunk in response.iter_content(chunk_size=CHUNK_SIZE):
                self._check_deadline()
                if not chunk:
                    continue
                total += len(chunk)
                if total > limit:
                    raise UpstreamResponseTooLarge()
                chunks.append(chunk)
        except requests.exceptions.Timeout as exc:
            raise UpstreamTimeout() from exc
        finally:
            response.close()
        self._check_deadline()
        response._content = b"".join(chunks)
        response._content_consumed = True

    def request(self, method: str, url: str, **kwargs: Any) -> requests.Response:
        method = method.upper()
        path = self._validate_url(method, url)
        if kwargs.get("auth") is not None or kwargs.get("cookies") is not None:
            raise OutboundBlocked()
        if kwargs.get("data") is not None and kwargs.get("json") is not None:
            raise OutboundBlocked()
        pinned_ips = self._validate_resolution()
        self._https_adapter.set_pinned_ips(pinned_ips)
        remaining = self._check_deadline()

        per_request_total = min(PER_REQUEST_TOTAL_TIMEOUT_SECONDS, remaining)
        kwargs.pop("allow_redirects", None)
        kwargs["allow_redirects"] = False
        kwargs["stream"] = True
        kwargs["timeout"] = Timeout(
            total=per_request_total,
            connect=min(CONNECT_TIMEOUT_SECONDS, per_request_total),
            read=min(READ_TIMEOUT_SECONDS, per_request_total),
        )

        self.cookies.clear()
        try:
            response = super().request(method, url, **kwargs)
        except requests.exceptions.Timeout as exc:
            raise UpstreamTimeout() from exc
        finally:
            self.cookies.clear()

        try:
            if 300 <= response.status_code < 400:
                raise OutboundBlocked("Upstream redirect was rejected.")
            self._read_bounded_response(response, path)
            return response
        except Exception:
            response.close()
            raise
        finally:
            self.cookies.clear()


def _build_caption_result(fetched: Any, expected_video_id: str) -> CaptionResult:
    if getattr(fetched, "video_id", None) != expected_video_id:
        raise UpstreamError("Invalid upstream transcript metadata.")
    language = getattr(fetched, "language", None)
    language_code = getattr(fetched, "language_code", None)
    is_generated = getattr(fetched, "is_generated", None)
    snippets = getattr(fetched, "snippets", None)
    if (
        not isinstance(language, str)
        or not language
        or len(language) > 128
        or not isinstance(language_code, str)
        or not LANGUAGE_RE.fullmatch(language_code)
        or not isinstance(is_generated, bool)
        or not isinstance(snippets, Sequence)
        or isinstance(snippets, (str, bytes))
    ):
        raise UpstreamError("Invalid upstream transcript metadata.")
    if len(snippets) > MAX_TRANSCRIPT_SEGMENTS:
        raise TranscriptTooLarge()

    segments: list[dict[str, Any]] = []
    total_chars = 0
    for snippet in snippets:
        text = getattr(snippet, "text", None)
        start = getattr(snippet, "start", None)
        duration = getattr(snippet, "duration", None)
        if (
            not isinstance(text, str)
            or isinstance(start, bool)
            or isinstance(duration, bool)
            or not isinstance(start, (int, float))
            or not isinstance(duration, (int, float))
        ):
            raise UpstreamError("Invalid upstream transcript segment.")
        start_f = float(start)
        duration_f = float(duration)
        if (
            not math.isfinite(start_f)
            or not math.isfinite(duration_f)
            or start_f < 0
            or duration_f < 0
        ):
            raise UpstreamError("Invalid upstream transcript timing.")
        total_chars += len(text)
        if total_chars > MAX_TRANSCRIPT_TEXT_CHARS:
            raise TranscriptTooLarge()
        segments.append({"text": text, "start": start_f, "duration": duration_f})

    return CaptionResult(
        language=language,
        language_code=language_code,
        caption_type="auto_generated" if is_generated else "manual",
        is_generated=is_generated,
        segments=segments,
    )


def extract_transcript(video_id: str, languages: Sequence[str]) -> CaptionResult:
    """Fetch and bound a single public YouTube caption track."""
    session = SafeSession(
        video_id,
        deadline=time.monotonic() + TOTAL_UPSTREAM_TIMEOUT_SECONDS,
    )
    api = YouTubeTranscriptApi(http_client=session)
    try:
        session.set_allowed_endpoints(
            {("GET", "/watch"), ("POST", "/youtubei/v1/player")}
        )
        transcript_list = api.list(video_id)
        try:
            transcript = transcript_list.find_transcript(list(languages))
        except NoTranscriptFound as exc:
            raise CaptionsUnavailable(
                "no_matching_transcript",
                "No public transcript matches the requested language(s).",
            ) from exc
        if getattr(transcript, "video_id", None) != video_id:
            raise UpstreamError("Invalid upstream transcript metadata.")

        session.set_allowed_endpoints({("GET", "/api/timedtext")})
        fetched = transcript.fetch(preserve_formatting=False)
        return _build_caption_result(fetched, video_id)
    except ServiceError:
        raise
    except NoTranscriptFound as exc:
        raise CaptionsUnavailable(
            "no_matching_transcript",
            "No public transcript matches the requested language(s).",
        ) from exc
    except TranscriptsDisabled as exc:
        raise CaptionsUnavailable(
            "transcripts_disabled",
            "Captions are disabled for this video.",
        ) from exc
    except VideoUnavailable as exc:
        raise CaptionsUnavailable(
            "video_unavailable",
            "The video is unavailable.",
        ) from exc
    except VideoUnplayable as exc:
        raise CaptionsUnavailable(
            "video_unplayable",
            "The video cannot be played with public captions.",
        ) from exc
    except InvalidVideoId as exc:
        raise ServiceError(400, "invalid_video_id", "Invalid YouTube video ID.") from exc
    except AgeRestricted as exc:
        raise ServiceError(
            422,
            "age_restricted",
            "Age-restricted videos are not supported.",
        ) from exc
    except (RequestBlocked, IpBlocked) as exc:
        raise ServiceError(
            503,
            "youtube_blocked",
            "YouTube refused the upstream request.",
        ) from exc
    except (PoTokenRequired, FailedToCreateConsentCookie) as exc:
        raise UpstreamError() from exc
    except (
        YouTubeDataUnparsable,
        YouTubeRequestFailed,
        CouldNotRetrieveTranscript,
    ) as exc:
        raise UpstreamError() from exc
    except YouTubeTranscriptApiException as exc:
        raise UpstreamError() from exc
    except requests.exceptions.Timeout as exc:
        raise UpstreamTimeout() from exc
    except requests.exceptions.RequestException as exc:
        raise UpstreamError() from exc


def _validate_video_id(value: Any) -> str:
    if not isinstance(value, str) or not VIDEO_ID_RE.fullmatch(value):
        raise ServiceError(
            400,
            "invalid_video_id",
            "video_id must be an exact 11-character YouTube video ID.",
        )
    return value


def _validate_languages(value: Any) -> list[str]:
    if value is None:
        return ["en"]
    if (
        not isinstance(value, list)
        or not (1 <= len(value) <= MAX_LANGUAGES)
    ):
        raise ServiceError(
            400,
            "invalid_languages",
            f"languages must be a list of 1 to {MAX_LANGUAGES} language codes.",
        )
    seen: set[str] = set()
    result: list[str] = []
    for item in value:
        if (
            not isinstance(item, str)
            or len(item) > MAX_LANGUAGE_LENGTH
            or not LANGUAGE_RE.fullmatch(item)
        ):
            raise ServiceError(
                400,
                "invalid_languages",
                "Each language must be a valid BCP-47-like language code.",
            )
        key = item.lower()
        if key in seen:
            raise ServiceError(400, "invalid_languages", "Duplicate language code.")
        seen.add(key)
        result.append(item)
    return result


def _load_token_from_file(path: str | None = None) -> str:
    token_path = path or os.environ.get(TOKEN_FILE_ENV, DEFAULT_TOKEN_FILE)
    try:
        with open(token_path, "r", encoding="utf-8") as handle:
            raw = handle.read(TOKEN_FILE_MAX_BYTES + 1)
    except OSError as exc:
        raise RuntimeError("API bearer token file is not readable.") from exc
    if len(raw) > TOKEN_FILE_MAX_BYTES:
        raise RuntimeError("API bearer token file is too large.")
    token = raw.strip()
    if not TOKEN_RE.fullmatch(token):
        raise RuntimeError("API bearer token file has an invalid format.")
    return token


def _encode_json(payload: Mapping[str, Any]) -> bytes:
    return json.dumps(
        payload,
        ensure_ascii=False,
        allow_nan=False,
        separators=(",", ":"),
    ).encode("utf-8")


def _reject_json_constant(value: str) -> Any:
    raise ValueError(f"Invalid JSON constant: {value}")


TRANSCRIPT_TOOL = {
    "name": "transcript",
    "description": (
        "Retrieve public YouTube captions (manual or automatically generated) "
        "for an exact 11-character video ID. Read-only; returns caption metadata "
        "and timestamped text segments."
    ),
    "inputSchema": {
        "type": "object",
        "properties": {
            "video_id": {
                "type": "string",
                "pattern": "^[A-Za-z0-9_-]{11}$",
                "description": "Exact 11-character YouTube video ID; not a URL.",
            },
            "languages": {
                "type": "array",
                "items": {
                    "type": "string",
                    "pattern": "^[A-Za-z]{2,3}(?:-[A-Za-z0-9]{2,8})*$",
                    "maxLength": MAX_LANGUAGE_LENGTH,
                },
                "minItems": 1,
                "maxItems": MAX_LANGUAGES,
                "uniqueItems": True,
                "default": ["en"],
                "description": "Language codes in priority order.",
            },
        },
        "required": ["video_id"],
        "additionalProperties": False,
    },
    "annotations": {
        "title": "Public YouTube transcript",
        "readOnlyHint": True,
        "destructiveHint": False,
        "idempotentHint": True,
        "openWorldHint": True,
    },
}


def _build_transcript_payload(video_id: str, result: CaptionResult) -> dict[str, Any]:
    if result.caption_type not in ("manual", "auto_generated"):
        raise UpstreamError("Invalid caption type.")
    payload = {
        "video_id": video_id,
        "captions": {
            "available": True,
            "language": result.language,
            "language_code": result.language_code,
            "caption_type": result.caption_type,
            "is_generated": result.is_generated,
            "segments": result.segments,
        },
    }
    if len(_encode_json(payload)) > MAX_RESPONSE_BYTES:
        raise TranscriptTooLarge()
    return payload


def _build_captions_unavailable_payload(
    video_id: str, exc: CaptionsUnavailable
) -> dict[str, Any]:
    return {
        "video_id": video_id,
        "captions": {
            "available": False,
            "reason": exc.reason,
        },
        "error": {"code": exc.code, "message": exc.message},
    }


class TranscriptApp:
    def __init__(
        self,
        token: str,
        *,
        extractor: Callable[[str, Sequence[str]], CaptionResult] = extract_transcript,
        rate_limiter: SlidingWindowRateLimiter | None = None,
    ) -> None:
        if not isinstance(token, str) or not TOKEN_RE.fullmatch(token):
            raise ValueError("token must match [A-Za-z0-9_-]{32,128}")
        self._expected_auth = f"Bearer {token}".encode("utf-8")
        self._extractor = extractor
        self._rate_limiter = rate_limiter or SlidingWindowRateLimiter()

    def __call__(self, environ: Mapping[str, Any], start_response: Callable[..., Any]) -> list[bytes]:
        try:
            return self._dispatch(environ, start_response)
        except Exception:
            return self._respond_error(
                start_response,
                500,
                "internal_error",
                "Internal service error.",
            )

    def _dispatch(self, environ: Mapping[str, Any], start_response: Callable[..., Any]) -> list[bytes]:
        method = str(environ.get("REQUEST_METHOD", "")).upper()
        path = str(environ.get("PATH_INFO", ""))

        if path == "/healthz":
            if method != "GET":
                return self._respond_error(
                    start_response,
                    405,
                    "method_not_allowed",
                    "Method not allowed.",
                    extra_headers=[("Allow", "GET")],
                )
            return self._respond_json(
                start_response,
                200,
                {"status": "ok", "service": SERVICE_NAME},
            )

        if path == MCP_PATH:
            return self._handle_mcp(environ, start_response)

        if path != "/v1/transcript":
            return self._respond_error(
                start_response,
                404,
                "not_found",
                "Not found.",
            )
        if method != "POST":
            return self._respond_error(
                start_response,
                405,
                "method_not_allowed",
                "Method not allowed.",
                extra_headers=[("Allow", "POST")],
            )
        if not self._is_authorized(environ):
            return self._respond_error(
                start_response,
                401,
                "unauthorized",
                "A valid Bearer token is required.",
                extra_headers=[("WWW-Authenticate", 'Bearer realm="youtube-transcript"')],
            )
        allowed, retry_after = self._rate_limiter.allow()
        if not allowed:
            return self._respond_error(
                start_response,
                429,
                "rate_limited",
                "Request rate limit exceeded.",
                extra_headers=[("Retry-After", str(retry_after))],
            )

        try:
            video_id, languages = self._parse_request(environ)
        except ServiceError as exc:
            return self._respond_error(
                start_response,
                exc.status_code,
                exc.code,
                exc.message,
            )

        try:
            result = self._extractor(video_id, languages)
            payload = _build_transcript_payload(video_id, result)
            return self._respond_bytes(start_response, 200, _encode_json(payload))
        except CaptionsUnavailable as exc:
            payload = _build_captions_unavailable_payload(video_id, exc)
            return self._respond_json(start_response, exc.status_code, payload)
        except ServiceError as exc:
            return self._respond_error(
                start_response,
                exc.status_code,
                exc.code,
                exc.message,
            )
        except requests.exceptions.RequestException:
            return self._respond_error(
                start_response,
                502,
                "upstream_error",
                "Could not retrieve the transcript from YouTube.",
            )

    def _handle_mcp(
        self,
        environ: Mapping[str, Any],
        start_response: Callable[..., Any],
    ) -> list[bytes]:
        origin = environ.get("HTTP_ORIGIN")
        if isinstance(origin, str) and origin.strip() != "":
            return self._respond_error(
                start_response,
                403,
                "forbidden_origin",
                "Origin header is not allowed.",
            )
        if not self._is_authorized(environ):
            return self._respond_error(
                start_response,
                401,
                "unauthorized",
                "A valid Bearer token is required.",
                extra_headers=[("WWW-Authenticate", 'Bearer realm="youtube-transcript"')],
            )
        method = str(environ.get("REQUEST_METHOD", "")).upper()
        if method != "POST":
            return self._respond_error(
                start_response,
                405,
                "method_not_allowed",
                "Method not allowed.",
                extra_headers=[("Allow", "POST")],
            )
        if not self._mcp_accepts_json_and_sse(environ.get("HTTP_ACCEPT")):
            return self._respond_error(
                start_response,
                406,
                "not_acceptable",
                "Accept must include application/json and text/event-stream.",
            )
        try:
            message = self._read_json_body(environ)
        except ServiceError as exc:
            code = -32700 if exc.code == "invalid_json" else -32600
            return self._respond_mcp_error(
                start_response,
                exc.status_code,
                None,
                code,
                exc.message,
            )
        if not isinstance(message, dict):
            return self._respond_mcp_error(
                start_response,
                400,
                None,
                -32600,
                "JSON-RPC body must be a single object.",
            )
        return self._handle_mcp_jsonrpc(start_response, environ, message)

    def _handle_mcp_jsonrpc(
        self,
        start_response: Callable[..., Any],
        environ: Mapping[str, Any],
        message: dict[str, Any],
    ) -> list[bytes]:
        if message.get("jsonrpc") != "2.0":
            return self._respond_mcp_error(
                start_response, 400, None, -32600, "Invalid JSON-RPC request."
            )
        method = message.get("method")
        if not isinstance(method, str) or not method:
            return self._respond_mcp_error(
                start_response, 400, None, -32600, "Invalid JSON-RPC method."
            )
        has_id = "id" in message
        request_id = message.get("id") if has_id else None
        if has_id and not (
            request_id is None
            or isinstance(request_id, str)
            or (isinstance(request_id, int) and not isinstance(request_id, bool))
        ):
            return self._respond_mcp_error(
                start_response, 400, None, -32600, "Invalid JSON-RPC id."
            )
        params = message.get("params")
        if not has_id:
            if params is not None and not isinstance(params, (dict, list)):
                return self._respond_mcp_error(
                    start_response, 400, None, -32600, "Invalid JSON-RPC params."
                )
            return self._respond_empty(start_response, 202)

        if method == "server/discover":
            return self._respond_mcp_error(
                start_response, 200, request_id, -32601, "Method not found."
            )

        protocol_header = environ.get("HTTP_MCP_PROTOCOL_VERSION")
        if (
            protocol_header is not None
            and method != "initialize"
            and protocol_header not in MCP_SUPPORTED_HANDSHAKE_VERSIONS
        ):
            return self._respond_mcp_error(
                start_response,
                400,
                request_id,
                -32600,
                "Unsupported MCP-Protocol-Version.",
            )

        if method == "initialize":
            if params is None:
                params = {}
            if not isinstance(params, dict):
                return self._respond_mcp_error(
                    start_response, 400, request_id, -32602, "Invalid params."
                )
            requested = params.get("protocolVersion")
            if not isinstance(requested, str) or not requested:
                return self._respond_mcp_error(
                    start_response, 200, request_id, -32602, "Invalid params."
                )
            negotiated = (
                requested
                if requested in MCP_SUPPORTED_HANDSHAKE_VERSIONS
                else MCP_LATEST_HANDSHAKE_VERSION
            )
            result = {
                "protocolVersion": negotiated,
                "capabilities": {"tools": {"listChanged": False}},
                "serverInfo": {"name": SERVICE_NAME, "version": SERVICE_VERSION},
                "instructions": (
                    "Read-only public YouTube caption retrieval. Use the "
                    "transcript(video_id, languages) tool with an exact "
                    "11-character video ID."
                ),
            }
            return self._respond_mcp_result(start_response, request_id, result)

        if method in ("notifications/initialized", "ping"):
            if params is not None and not isinstance(params, dict):
                return self._respond_mcp_error(
                    start_response, 400, request_id, -32602, "Invalid params."
                )
            return self._respond_mcp_result(start_response, request_id, {})

        if method == "tools/list":
            if params is not None and not isinstance(params, dict):
                return self._respond_mcp_error(
                    start_response, 200, request_id, -32602, "Invalid params."
                )
            return self._respond_mcp_result(
                start_response,
                request_id,
                {"tools": [TRANSCRIPT_TOOL]},
            )

        if method == "tools/call":
            return self._handle_mcp_tool_call(start_response, request_id, params)

        return self._respond_mcp_error(
            start_response, 200, request_id, -32601, "Method not found."
        )

    def _handle_mcp_tool_call(
        self,
        start_response: Callable[..., Any],
        request_id: Any,
        params: Any,
    ) -> list[bytes]:
        if not isinstance(params, dict):
            return self._respond_mcp_error(
                start_response, 200, request_id, -32602, "Invalid params."
            )
        if set(params) - {"name", "arguments", "_meta"}:
            return self._respond_mcp_error(
                start_response, 200, request_id, -32602, "Invalid tool call params."
            )
        if params.get("name") != "transcript":
            return self._respond_mcp_error(
                start_response, 200, request_id, -32602, "Unknown tool."
            )
        arguments = params.get("arguments")
        if not isinstance(arguments, dict):
            return self._respond_mcp_error(
                start_response, 200, request_id, -32602, "arguments must be an object."
            )
        if set(arguments) - {"video_id", "languages"}:
            return self._respond_mcp_error(
                start_response, 200, request_id, -32602, "Unknown tool argument."
            )
        if "video_id" not in arguments:
            return self._respond_mcp_error(
                start_response, 200, request_id, -32602, "video_id is required."
            )
        try:
            video_id = _validate_video_id(arguments["video_id"])
            languages = _validate_languages(arguments.get("languages"))
        except ServiceError as exc:
            return self._respond_mcp_error(
                start_response, 200, request_id, -32602, exc.message
            )

        allowed, retry_after = self._rate_limiter.allow()
        if not allowed:
            return self._respond_mcp_error(
                start_response,
                429,
                request_id,
                -32000,
                "Request rate limit exceeded.",
                extra_headers=[("Retry-After", str(retry_after))],
            )
        try:
            result = self._extractor(video_id, languages)
            payload = _build_transcript_payload(video_id, result)
            return self._respond_mcp_tool_result(
                start_response, request_id, payload, is_error=False
            )
        except CaptionsUnavailable as exc:
            return self._respond_mcp_tool_result(
                start_response,
                request_id,
                _build_captions_unavailable_payload(video_id, exc),
                is_error=True,
            )
        except ServiceError as exc:
            return self._respond_mcp_tool_result(
                start_response,
                request_id,
                {"error": {"code": exc.code, "message": exc.message}},
                is_error=True,
            )
        except requests.exceptions.RequestException:
            return self._respond_mcp_tool_result(
                start_response,
                request_id,
                {
                    "error": {
                        "code": "upstream_error",
                        "message": "Could not retrieve the transcript from YouTube.",
                    }
                },
                is_error=True,
            )
        except Exception:
            return self._respond_mcp_tool_result(
                start_response,
                request_id,
                {
                    "error": {
                        "code": "internal_error",
                        "message": "Internal service error.",
                    }
                },
                is_error=True,
            )

    def _respond_mcp_tool_result(
        self,
        start_response: Callable[..., Any],
        request_id: Any,
        payload: Mapping[str, Any],
        *,
        is_error: bool,
    ) -> list[bytes]:
        payload_bytes = _encode_json(payload)
        if len(payload_bytes) > MAX_MCP_RESPONSE_BYTES:
            fallback = {
                "content": [
                    {
                        "type": "text",
                        "text": '{"error":{"code":"response_too_large","message":"Tool response exceeded the size limit."}}',
                    }
                ],
                "isError": True,
            }
            return self._respond_mcp_result(start_response, request_id, fallback)
        result = {
            "content": [
                {"type": "text", "text": payload_bytes.decode("utf-8")}
            ],
            "structuredContent": payload,
            "isError": is_error,
        }
        return self._respond_mcp_result(start_response, request_id, result)

    def _respond_mcp_result(
        self,
        start_response: Callable[..., Any],
        request_id: Any,
        result: Mapping[str, Any],
    ) -> list[bytes]:
        body = _encode_json({"jsonrpc": "2.0", "id": request_id, "result": result})
        if len(body) > MAX_MCP_RESPONSE_BYTES:
            fallback_result = {
                "content": [
                    {
                        "type": "text",
                        "text": '{"error":{"code":"response_too_large","message":"MCP response exceeded the size limit."}}',
                    }
                ],
                "isError": True,
            }
            body = _encode_json(
                {"jsonrpc": "2.0", "id": request_id, "result": fallback_result}
            )
        return self._respond_bytes(start_response, 200, body)

    def _respond_mcp_error(
        self,
        start_response: Callable[..., Any],
        status_code: int,
        request_id: Any,
        code: int,
        message: str,
        *,
        extra_headers: Iterable[tuple[str, str]] = (),
    ) -> list[bytes]:
        body = _encode_json(
            {
                "jsonrpc": "2.0",
                "id": request_id,
                "error": {"code": code, "message": message},
            }
        )
        return self._respond_bytes(
            start_response,
            status_code,
            body,
            extra_headers=extra_headers,
        )

    def _respond_empty(
        self,
        start_response: Callable[..., Any],
        status_code: int,
    ) -> list[bytes]:
        headers = [
            ("Content-Length", "0"),
            ("Cache-Control", "no-store"),
            ("X-Content-Type-Options", "nosniff"),
        ]
        phrase = HTTPStatus(status_code).phrase
        start_response(f"{status_code} {phrase}", headers)
        return [b""]

    @staticmethod
    def _mcp_accepts_json_and_sse(value: Any) -> bool:
        if not isinstance(value, str) or not value.strip():
            return False
        media_types = {
            part.split(";", 1)[0].strip().lower()
            for part in value.split(",")
            if part.strip()
        }
        has_wildcard = "*/*" in media_types
        has_json = has_wildcard or bool(
            media_types.intersection({"application/json", "application/*"})
        )
        has_sse = has_wildcard or bool(
            media_types.intersection({"text/event-stream", "text/*"})
        )
        return has_json and has_sse

    def _is_authorized(self, environ: Mapping[str, Any]) -> bool:
        supplied = environ.get("HTTP_AUTHORIZATION")
        if not isinstance(supplied, str):
            return False
        return hmac.compare_digest(supplied.encode("utf-8"), self._expected_auth)

    def _read_json_body(self, environ: Mapping[str, Any]) -> Any:
        content_type = environ.get("CONTENT_TYPE", "")
        media_type, _, params = content_type.partition(";")
        if media_type.strip().lower() != JSON_CONTENT_TYPE:
            raise ServiceError(
                415,
                "unsupported_media_type",
                "Content-Type must be application/json.",
            )
        if params.strip():
            charset = params.strip().lower().replace(" ", "")
            if charset not in ("charset=utf-8", "charset=utf8"):
                raise ServiceError(
                    415,
                    "unsupported_media_type",
                    "Only UTF-8 JSON is supported.",
                )

        raw_length = environ.get("CONTENT_LENGTH")
        if not isinstance(raw_length, str) or not re.fullmatch(r"[0-9]{1,10}", raw_length):
            raise ServiceError(
                411,
                "length_required",
                "Content-Length is required.",
            )
        content_length = int(raw_length)
        if content_length > MAX_REQUEST_BODY_BYTES:
            raise ServiceError(
                413,
                "payload_too_large",
                "Request body is too large.",
            )
        if content_length < 1:
            raise ServiceError(400, "invalid_request", "Request body is required.")

        stream = environ.get("wsgi.input")
        if stream is None:
            raise ServiceError(400, "invalid_request", "Request body is missing.")
        body = stream.read(content_length + 1)
        if len(body) != content_length:
            raise ServiceError(400, "invalid_request", "Invalid request body length.")
        try:
            decoded = body.decode("utf-8")
            return json.loads(decoded, parse_constant=_reject_json_constant)
        except (UnicodeDecodeError, ValueError):
            raise ServiceError(400, "invalid_json", "Request body must be valid JSON.")

    def _parse_request(self, environ: Mapping[str, Any]) -> tuple[str, list[str]]:
        parsed = self._read_json_body(environ)
        if not isinstance(parsed, dict):
            raise ServiceError(400, "invalid_request", "JSON body must be an object.")
        if set(parsed) - {"video_id", "languages"}:
            raise ServiceError(400, "invalid_request", "Unknown JSON field.")
        if "video_id" not in parsed:
            raise ServiceError(400, "invalid_request", "video_id is required.")
        video_id = _validate_video_id(parsed["video_id"])
        languages = _validate_languages(parsed.get("languages"))
        return video_id, languages

    def _respond_json(
        self,
        start_response: Callable[..., Any],
        status_code: int,
        payload: Mapping[str, Any],
        *,
        extra_headers: Iterable[tuple[str, str]] = (),
    ) -> list[bytes]:
        body = _encode_json(payload)
        return self._respond_bytes(
            start_response,
            status_code,
            body,
            extra_headers=extra_headers,
        )

    def _respond_error(
        self,
        start_response: Callable[..., Any],
        status_code: int,
        code: str,
        message: str,
        *,
        extra_headers: Iterable[tuple[str, str]] = (),
    ) -> list[bytes]:
        return self._respond_json(
            start_response,
            status_code,
            {"error": {"code": code, "message": message}},
            extra_headers=extra_headers,
        )

    def _respond_bytes(
        self,
        start_response: Callable[..., Any],
        status_code: int,
        body: bytes,
        *,
        extra_headers: Iterable[tuple[str, str]] = (),
    ) -> list[bytes]:
        headers = [
            ("Content-Type", "application/json; charset=utf-8"),
            ("Content-Length", str(len(body))),
            ("Cache-Control", "no-store"),
            ("X-Content-Type-Options", "nosniff"),
            ("Referrer-Policy", "no-referrer"),
            ("Content-Security-Policy", "default-src 'none'; frame-ancestors 'none'"),
        ]
        headers.extend(extra_headers)
        phrase = HTTPStatus(status_code).phrase
        start_response(f"{status_code} {phrase}", headers)
        return [body]


def create_app(
    token: str | None = None,
    *,
    token_file: str | None = None,
    extractor: Callable[[str, Sequence[str]], CaptionResult] = extract_transcript,
    rate_limiter: SlidingWindowRateLimiter | None = None,
) -> TranscriptApp:
    resolved_token = token if token is not None else _load_token_from_file(token_file)
    return TranscriptApp(
        resolved_token,
        extractor=extractor,
        rate_limiter=rate_limiter,
    )


_APPLICATION: TranscriptApp | None = None


def application(environ: Mapping[str, Any], start_response: Callable[..., Any]) -> list[bytes]:
    """WSGI entrypoint used by Gunicorn; loads the mounted token on first use."""
    global _APPLICATION
    if _APPLICATION is None:
        _APPLICATION = create_app()
    return _APPLICATION(environ, start_response)
