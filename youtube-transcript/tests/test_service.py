from __future__ import annotations

import contextlib
import importlib.metadata
import io
import json
import socket
import tempfile
import unittest
from pathlib import Path
from unittest import mock

import requests
import urllib3.util.connection

APP_DIR = Path(__file__).resolve().parents[1]
if str(APP_DIR) not in __import__("sys").path:
    __import__("sys").path.insert(0, str(APP_DIR))

import app  # noqa: E402

TOKEN = "TestToken_0123456789abcdefghijklmnopqrstuvwxyz"
AUTH_UNSET = object()


def call_app(
    wsgi_app,
    method="GET",
    path="/healthz",
    *,
    body: bytes | None = None,
    token: str | None | object = AUTH_UNSET,
    content_type: str = "application/json",
    content_length: str | None = None,
    extra_environ: dict[str, str] | None = None,
):
    captured = {}

    def start_response(status, headers, exc_info=None):
        captured["status"] = status
        captured["headers"] = dict(headers)

    environ = {
        "REQUEST_METHOD": method,
        "PATH_INFO": path,
        "REMOTE_ADDR": "127.0.0.1",
        "wsgi.input": io.BytesIO(body if body is not None else b""),
    }
    if token is not AUTH_UNSET:
        if token is not None:
            environ["HTTP_AUTHORIZATION"] = (
                token if token.startswith("Bearer ") else f"Bearer {token}"
            )
    if body is not None:
        environ["CONTENT_TYPE"] = content_type
        environ["CONTENT_LENGTH"] = (
            str(len(body)) if content_length is None else content_length
        )
    if extra_environ:
        environ.update(extra_environ)
    result = wsgi_app(environ, start_response)
    raw = b"".join(result)
    return int(captured["status"].split()[0]), captured["headers"], raw


def transcript_body(video_id="dQw4w9WgXcQ", languages=None) -> bytes:
    payload = {"video_id": video_id}
    if languages is not None:
        payload["languages"] = languages
    return json.dumps(payload).encode("utf-8")


def manual_result(text="hello world"):
    return app.CaptionResult(
        language="English",
        language_code="en",
        caption_type="manual",
        is_generated=False,
        segments=[{"text": text, "start": 0.0, "duration": 1.5}],
    )


class InputValidationTests(unittest.TestCase):
    def test_valid_video_ids(self):
        for value in ["dQw4w9WgXcQ", "abcdefghijk", "ABCDEFGHI_-"]:
            self.assertEqual(app._validate_video_id(value), value)

    def test_invalid_video_ids(self):
        for value in [
            "",
            "short",
            "dQw4w9WgXcQx",
            "dQw4w9WgXc",
            "dQw4w9WgXc?",
            "https://www.youtube.com/watch?v=dQw4w9WgXcQ",
            "dQw4w9WgXcQ;id",
            None,
            123,
        ]:
            with self.assertRaises(app.ServiceError) as ctx:
                app._validate_video_id(value)
            self.assertEqual(ctx.exception.status_code, 400)

    def test_valid_languages(self):
        self.assertEqual(app._validate_languages(None), ["en"])
        self.assertEqual(app._validate_languages(["en"]), ["en"])
        self.assertEqual(app._validate_languages(["en-US", "es-419", "zh-Hans"]), ["en-US", "es-419", "zh-Hans"])

    def test_invalid_languages(self):
        for value in [
            [],
            "en",
            [""],
            ["en", "en"],
            ["en", "EN"],
            ["*"],
            ["en*"],
            ["en_US"],
            ["../en"],
            ["e"],
            ["engg"],
            ["a" * 36],
            ["en", "de", "fr", "es", "it", "pt"],
            ["en", 1],
            [None],
            {"en": True},
        ]:
            with self.assertRaises(app.ServiceError):
                app._validate_languages(value)


class RateLimiterTests(unittest.TestCase):
    def test_window_and_retry_after(self):
        now = [100.0]
        limiter = app.SlidingWindowRateLimiter(2, 60, clock=lambda: now[0])
        self.assertEqual(limiter.allow(), (True, 0))
        self.assertEqual(limiter.allow(), (True, 0))
        self.assertEqual(limiter.allow(), (False, 60))
        now[0] = 159.0
        self.assertEqual(limiter.allow(), (False, 1))
        now[0] = 160.0
        self.assertEqual(limiter.allow(), (True, 0))


class SafeSessionTests(unittest.TestCase):
    def setUp(self):
        self.public_resolver = lambda *args, **kwargs: [
            (socket.AF_INET, socket.SOCK_STREAM, 6, "", ("142.250.72.14", 443))
        ]
        self.session = app.SafeSession(
            "dQw4w9WgXcQ",
            deadline=app.time.monotonic() + 12,
            resolver=self.public_resolver,
        )

    def test_blocks_arbitrary_urls_schemes_hosts_ports_and_userinfo(self):
        self.session.set_allowed_endpoints({("GET", "/watch")})
        bad_urls = [
            "http://www.youtube.com/watch?v=dQw4w9WgXcQ",
            "https://evil.example/watch?v=dQw4w9WgXcQ",
            "https://www.youtube.com.evil.example/watch?v=dQw4w9WgXcQ",
            "https://user:pass@www.youtube.com/watch?v=dQw4w9WgXcQ",
            "https://www.youtube.com:8443/watch?v=dQw4w9WgXcQ",
            "https://127.0.0.1/watch?v=dQw4w9WgXcQ",
            "https://[::1]/watch?v=dQw4w9WgXcQ",
            "https://www.youtube.com/watch?v=dQw4w9WgXcQ#frag",
            "https://www.youtube.com/watch?v=wrong123456",
            "https://www.youtube.com/shorts/dQw4w9WgXcQ",
        ]
        for url in bad_urls:
            with self.subTest(url=url):
                with self.assertRaises(app.OutboundBlocked):
                    self.session._validate_url("GET", url)

    def test_enforces_operation_endpoint_allowlist(self):
        url = "https://www.youtube.com/watch?v=dQw4w9WgXcQ"
        with self.assertRaises(app.OutboundBlocked):
            self.session._validate_url("GET", url)
        self.session.set_allowed_endpoints({("GET", "/watch")})
        self.assertEqual(self.session._validate_url("GET", url), "/watch")
        self.session.set_allowed_endpoints({("GET", "/api/timedtext")})
        timed = "https://www.youtube.com/api/timedtext?v=dQw4w9WgXcQ&lang=en&fmt=srv3"
        self.assertEqual(self.session._validate_url("GET", timed), "/api/timedtext")
        self.session.set_allowed_endpoints({("POST", "/youtubei/v1/player")})
        inner = "https://www.youtube.com/youtubei/v1/player?key=abc_123"
        self.assertEqual(self.session._validate_url("POST", inner), "/youtubei/v1/player")

    def test_rejects_private_or_mixed_resolution(self):
        self.session._resolver = lambda *args, **kwargs: [
            (socket.AF_INET, socket.SOCK_STREAM, 6, "", ("127.0.0.1", 443))
        ]
        with self.assertRaises(app.OutboundBlocked):
            self.session._validate_resolution()
        self.session._resolver = lambda *args, **kwargs: [
            (socket.AF_INET, socket.SOCK_STREAM, 6, "", ("10.0.0.5", 443)),
            (socket.AF_INET, socket.SOCK_STREAM, 6, "", ("142.250.72.14", 443)),
        ]
        with self.assertRaises(app.OutboundBlocked):
            self.session._validate_resolution()

    def test_rejects_redirects_without_following(self):
        class RedirectResponse:
            status_code = 302
            headers = {"Location": "http://169.254.169.254/latest/meta-data/"}

            def close(self):
                pass

        self.session.set_allowed_endpoints({("GET", "/watch")})
        with mock.patch.object(requests.Session, "request", return_value=RedirectResponse()) as req:
            with self.assertRaises(app.OutboundBlocked):
                self.session.get("https://www.youtube.com/watch?v=dQw4w9WgXcQ")
        _, kwargs = req.call_args
        self.assertFalse(kwargs["allow_redirects"])
        self.assertTrue(kwargs["stream"])
        self.assertEqual(kwargs["timeout"].total, app.PER_REQUEST_TOTAL_TIMEOUT_SECONDS)

    def test_response_size_limit(self):
        class LargeResponse:
            status_code = 200
            headers = {}

            def iter_content(self, chunk_size=16384):
                yield b"x" * 10
                yield b"y" * (app.ALLOWED_PATH_LIMITS["/watch"] + 1)

            def close(self):
                pass

        self.session.set_allowed_endpoints({("GET", "/watch")})
        with mock.patch.object(requests.Session, "request", return_value=LargeResponse()):
            with self.assertRaises(app.UpstreamResponseTooLarge):
                self.session.get("https://www.youtube.com/watch?v=dQw4w9WgXcQ")

    def test_timeout_maps_to_total_timeout_error(self):
        class SlowResponse:
            status_code = 200
            headers = {}

            def iter_content(self, chunk_size=16384):
                yield b"partial"
                raise requests.exceptions.ReadTimeout("slow")

            def close(self):
                pass

        self.session.set_allowed_endpoints({("GET", "/watch")})
        with mock.patch.object(requests.Session, "request", return_value=SlowResponse()):
            with self.assertRaises(app.UpstreamTimeout):
                self.session.get("https://www.youtube.com/watch?v=dQw4w9WgXcQ")

    def test_pinned_https_connection_dials_validated_ip_and_preserves_hostname(self):
        connection = app.PinnedHTTPSConnection(
            host="www.youtube.com",
            port=443,
            pinned_ips=("142.250.72.14",),
        )
        sentinel = object()
        with mock.patch.object(
            urllib3.util.connection, "create_connection", return_value=sentinel
        ) as create_connection:
            result = connection._new_conn()
        self.assertIs(result, sentinel)
        address = create_connection.call_args.args[0]
        self.assertEqual(address, ("142.250.72.14", 443))
        self.assertEqual(connection.host, "www.youtube.com")

    def test_session_installs_resolved_pins_before_request(self):
        self.session.set_allowed_endpoints({("GET", "/watch")})

        class TinyResponse:
            status_code = 200
            headers = {}

            def iter_content(self, chunk_size=16384):
                yield b"ok"

            def close(self):
                pass

        with mock.patch.object(requests.Session, "request", return_value=TinyResponse()):
            self.session.get("https://www.youtube.com/watch?v=dQw4w9WgXcQ")
        self.assertEqual(
            self.session._https_adapter.poolmanager._pinned_ips,
            ("142.250.72.14",),
        )

    def test_no_env_proxy_use_and_no_cookies_or_auth(self):
        self.assertFalse(self.session.trust_env)
        self.assertEqual(self.session.proxies, {})
        self.assertIsNone(self.session.auth)
        self.session.set_allowed_endpoints({("GET", "/watch")})

        class TinyResponse:
            status_code = 200
            headers = {}

            def iter_content(self, chunk_size=16384):
                yield b"ok"

            def close(self):
                pass

        with mock.patch.object(requests.Session, "request", return_value=TinyResponse()) as req:
            self.session.get("https://www.youtube.com/watch?v=dQw4w9WgXcQ")
        self.assertNotIn("cookies", req.call_args.kwargs)
        self.assertNotIn("auth", req.call_args.kwargs)
        self.assertEqual(self.session.cookies, {})


class ExtractorMappingTests(unittest.TestCase):
    def test_manual_and_generated_result_shapes(self):
        class Snippet:
            def __init__(self, text, start, duration):
                self.text = text
                self.start = start
                self.duration = duration

        class Fetched:
            def __init__(self, generated):
                self.video_id = "dQw4w9WgXcQ"
                self.language = "English"
                self.language_code = "en"
                self.is_generated = generated
                self.snippets = [Snippet("hello", 0, 1.25), Snippet("world", 1.25, 2)]

        class Transcript:
            video_id = "dQw4w9WgXcQ"

            def __init__(self, generated):
                self.generated = generated

            def fetch(self, preserve_formatting=False):
                assert preserve_formatting is False
                return Fetched(self.generated)

        class TranscriptList:
            def __init__(self, generated):
                self.generated = generated

            def find_transcript(self, languages):
                assert languages == ["en"]
                return Transcript(self.generated)

        class FakeApi:
            def __init__(self, http_client):
                self.http_client = http_client
                self.generated = False

            def list(self, video_id):
                assert video_id == "dQw4w9WgXcQ"
                return TranscriptList(self.generated)

        with mock.patch.object(app, "YouTubeTranscriptApi", FakeApi):
            manual = app.extract_transcript("dQw4w9WgXcQ", ["en"])
        self.assertEqual(manual.caption_type, "manual")
        self.assertFalse(manual.is_generated)
        self.assertEqual(manual.segments[0], {"text": "hello", "start": 0.0, "duration": 1.25})

        # Generated caption metadata maps to auto_generated.
        fetched_generated = Fetched(True)
        result = app._build_caption_result(fetched_generated, "dQw4w9WgXcQ")
        self.assertEqual(result.caption_type, "auto_generated")
        self.assertTrue(result.is_generated)

    def test_unavailable_exception_mapping(self):
        class FakeApi:
            def __init__(self, http_client):
                pass

            def list(self, video_id):
                raise app.TranscriptsDisabled(video_id)

        with mock.patch.object(app, "YouTubeTranscriptApi", FakeApi):
            with self.assertRaises(app.CaptionsUnavailable) as ctx:
                app.extract_transcript("dQw4w9WgXcQ", ["en"])
        self.assertEqual(ctx.exception.reason, "transcripts_disabled")
        self.assertEqual(ctx.exception.status_code, 404)

    def test_transcript_limits(self):
        class Snippet:
            text = "x" * 10
            start = 0.0
            duration = 1.0

        class Fetched:
            video_id = "dQw4w9WgXcQ"
            language = "English"
            language_code = "en"
            is_generated = False
            snippets = [Snippet() for _ in range(app.MAX_TRANSCRIPT_SEGMENTS + 1)]

        with self.assertRaises(app.TranscriptTooLarge):
            app._build_caption_result(Fetched(), "dQw4w9WgXcQ")


class WsgiTests(unittest.TestCase):
    def setUp(self):
        self.extractor_calls = []
        self.app = app.create_app(
            TOKEN,
            extractor=self._extractor,
            rate_limiter=app.SlidingWindowRateLimiter(100, 60),
        )

    def _extractor(self, video_id, languages):
        self.extractor_calls.append((video_id, list(languages)))
        return manual_result()

    def test_health_check_is_unauthenticated_and_read_only(self):
        status, headers, body = call_app(self.app, "GET", "/healthz", token=None)
        self.assertEqual(status, 200)
        self.assertEqual(json.loads(body), {"status": "ok", "service": "youtube-transcript"})
        self.assertEqual(headers["Cache-Control"], "no-store")
        self.assertEqual(headers["X-Content-Type-Options"], "nosniff")

    def test_success_json_and_arguments(self):
        status, headers, body = call_app(
            self.app,
            "POST",
            "/v1/transcript",
            body=transcript_body("dQw4w9WgXcQ", ["en-US", "en"]),
            token=TOKEN,
        )
        self.assertEqual(status, 200)
        self.assertEqual(headers["Content-Type"], "application/json; charset=utf-8")
        self.assertEqual(headers["Cache-Control"], "no-store")
        data = json.loads(body)
        self.assertEqual(data["video_id"], "dQw4w9WgXcQ")
        self.assertTrue(data["captions"]["available"])
        self.assertEqual(data["captions"]["language"], "English")
        self.assertEqual(data["captions"]["language_code"], "en")
        self.assertEqual(data["captions"]["caption_type"], "manual")
        self.assertFalse(data["captions"]["is_generated"])
        self.assertEqual(data["captions"]["segments"][0]["text"], "hello world")
        self.assertEqual(self.extractor_calls, [("dQw4w9WgXcQ", ["en-US", "en"])])

    def test_authentication_required_and_constant_time_checked(self):
        for token in [None, "", "wrong", "Bearer wrong", "Basic abc"]:
            status, headers, body = call_app(
                self.app,
                "POST",
                "/v1/transcript",
                body=transcript_body(),
                token=token,
            )
            self.assertEqual(status, 401)
            self.assertIn("WWW-Authenticate", headers)
            self.assertEqual(json.loads(body)["error"]["code"], "unauthorized")
        self.assertEqual(self.extractor_calls, [])

    def test_validation_errors_and_body_limits(self):
        cases = [
            ("GET", "/v1/transcript", None, {}, 405),
            ("POST", "/unknown", transcript_body(), {}, 404),
            ("POST", "/v1/transcript", b"{}", {"content_type": "text/plain"}, 415),
            ("POST", "/v1/transcript", b"{}", {"content_type": "application/json; charset=latin-1"}, 415),
            ("POST", "/v1/transcript", b"{}", {"extra_environ": {"CONTENT_LENGTH": None}}, 411),
            ("POST", "/v1/transcript", b"x" * (app.MAX_REQUEST_BODY_BYTES + 1), {}, 413),
            ("POST", "/v1/transcript", b"not-json", {}, 400),
            ("POST", "/v1/transcript", b"[]", {}, 400),
            ("POST", "/v1/transcript", json.dumps({"video_id": "dQw4w9WgXcQ", "extra": 1}).encode(), {}, 400),
            ("POST", "/v1/transcript", json.dumps({"video_id": "https://youtu.be/dQw4w9WgXcQ"}).encode(), {}, 400),
            ("POST", "/v1/transcript", json.dumps({"video_id": "dQw4w9WgXcQ", "languages": ["en*"]}).encode(), {}, 400),
        ]
        for method, path, body, opts, expected in cases:
            with self.subTest(method=method, path=path, opts=opts):
                status, _, _ = call_app(
                    self.app,
                    method,
                    path,
                    body=body,
                    token=TOKEN,
                    **opts,
                )
                self.assertEqual(status, expected)
        self.assertEqual(self.extractor_calls, [])

    def test_rate_limit_returns_429_with_retry_after(self):
        now = [0.0]
        limited_app = app.create_app(
            TOKEN,
            extractor=self._extractor,
            rate_limiter=app.SlidingWindowRateLimiter(2, 60, clock=lambda: now[0]),
        )
        for _ in range(2):
            status, _, _ = call_app(
                limited_app, "POST", "/v1/transcript", body=transcript_body(), token=TOKEN
            )
            self.assertEqual(status, 200)
        status, headers, body = call_app(
            limited_app, "POST", "/v1/transcript", body=transcript_body(), token=TOKEN
        )
        self.assertEqual(status, 429)
        self.assertEqual(headers["Retry-After"], "60")
        self.assertEqual(json.loads(body)["error"]["code"], "rate_limited")
        now[0] = 60.0
        status, _, _ = call_app(
            limited_app, "POST", "/v1/transcript", body=transcript_body(), token=TOKEN
        )
        self.assertEqual(status, 200)

    def test_transcript_contents_are_not_logged_or_printed(self):
        sentinel = "PRIVATE_TRANSCRIPT_SENTINEL_123"
        test_app = app.create_app(
            TOKEN,
            extractor=lambda video_id, languages: manual_result(sentinel),
            rate_limiter=app.SlidingWindowRateLimiter(100, 60),
        )
        out = io.StringIO()
        err = io.StringIO()
        with contextlib.redirect_stdout(out), contextlib.redirect_stderr(err):
            status, _, body = call_app(
                test_app, "POST", "/v1/transcript", body=transcript_body(), token=TOKEN
            )
        self.assertEqual(status, 200)
        self.assertIn(sentinel, body.decode("utf-8"))
        self.assertNotIn(sentinel, out.getvalue())
        self.assertNotIn(sentinel, err.getvalue())

    def test_captions_unavailable_shape(self):
        def unavailable(video_id, languages):
            raise app.CaptionsUnavailable("no_matching_transcript", "No public transcript.")

        test_app = app.create_app(
            TOKEN,
            extractor=unavailable,
            rate_limiter=app.SlidingWindowRateLimiter(100, 60),
        )
        status, _, body = call_app(
            test_app, "POST", "/v1/transcript", body=transcript_body(), token=TOKEN
        )
        self.assertEqual(status, 404)
        payload = json.loads(body)
        self.assertEqual(payload["captions"], {"available": False, "reason": "no_matching_transcript"})
        self.assertEqual(payload["error"]["code"], "captions_unavailable")


class AuthenticationFileTests(unittest.TestCase):
    def test_token_file_loading_and_rejection(self):
        with tempfile.TemporaryDirectory() as td:
            good = Path(td) / "token"
            good.write_text(TOKEN + "\n", encoding="utf-8")
            self.assertEqual(app._load_token_from_file(str(good)), TOKEN)

            bad = Path(td) / "bad"
            bad.write_text("short", encoding="utf-8")
            with self.assertRaises(RuntimeError):
                app._load_token_from_file(str(bad))

            with self.assertRaises(RuntimeError):
                app._load_token_from_file(str(Path(td) / "missing"))


class DependencyAndPolicyTests(unittest.TestCase):
    def test_runtime_dependencies_are_exactly_pinned_with_hashes(self):
        expected = {
            "youtube-transcript-api": "1.2.6",
            "defusedxml": "0.7.1",
            "requests": "2.34.2",
            "certifi": "2026.11.20",
            "charset-normalizer": "3.5.3",
            "idna": "3.22",
            "urllib3": "2.8.1",
            "gunicorn": "27.0.1",
        }
        req = (APP_DIR / "requirements.txt").read_text(encoding="utf-8")
        self.assertIn("--require-hashes", req)
        for package, version in expected.items():
            self.assertIn(f"{package}=={version}", req)
            self.assertEqual(importlib.metadata.version(package), version)
        self.assertNotIn("yt-dlp", req.lower())
        self.assertNotIn("ffmpeg", req.lower())
        self.assertNotIn("youtube-dl", req.lower())

    def test_dockerfile_and_compose_security_controls(self):
        dockerfile = (APP_DIR / "Dockerfile").read_text(encoding="utf-8")
        self.assertIn(
            "FROM python:3.12-slim-bookworm@sha256:632b142d1919e68b62ff253ce73cec78dc0ea7ae7809f096f50e36311ac3d0b2",
            dockerfile,
        )
        self.assertNotIn(":latest", dockerfile)
        self.assertIn("USER 1000:1000", dockerfile)
        self.assertNotIn("yt-dlp", dockerfile.lower())
        self.assertNotIn("ffmpeg", dockerfile.lower())

        compose = (APP_DIR.parent / "youtube-transcript.yml").read_text(encoding="utf-8")
        for forbidden in [
            "ports:",
            "/var/run/docker.sock",
            "/run/user/1000/podman/podman.sock",
            "/home/yohlime/Documents/obsidian",
            "OPENALEX_API_KEY",
            "youtube-transcript-backend",
        ]:
            self.assertNotIn(forbidden, compose)
        for required in [
            "read_only: true",
            "cap_drop:",
            "no-new-privileges:true",
            "pids_limit: 64",
            "mem_limit: 256m",
            "cpus: 0.5",
            "tmpfs:",
            "healthcheck:",
            "openclaw-guard",
            "youtube-transcript-egress",
        ]:
            self.assertIn(required, compose)
        root_compose = (APP_DIR.parent / "docker-compose.yml").read_text(encoding="utf-8")
        self.assertIn("  - youtube-transcript.yml\n", root_compose)
        self.assertIn("  youtube-transcript-egress:\n", root_compose)
        self.assertNotIn("youtube-transcript-backend", compose)


class McpEndpointTests(unittest.TestCase):
    def setUp(self):
        self.calls = []
        self.app = app.create_app(
            TOKEN,
            extractor=self._extractor,
            rate_limiter=app.SlidingWindowRateLimiter(100, 60),
        )

    def _extractor(self, video_id, languages):
        self.calls.append((video_id, list(languages)))
        return manual_result("PRIVATE_MCP_TRANSCRIPT_SENTINEL")

    def mcp_post(
        self,
        message,
        *,
        token=TOKEN,
        accept="application/json, text/event-stream",
        protocol=None,
        origin=None,
        content_type="application/json",
        wsgi_app=None,
    ):
        raw = (
            message
            if isinstance(message, bytes)
            else json.dumps(message).encode("utf-8")
        )
        extra = {"HTTP_ACCEPT": accept}
        if protocol is not None:
            extra["HTTP_MCP_PROTOCOL_VERSION"] = protocol
        if origin is not None:
            extra["HTTP_ORIGIN"] = origin
        status, headers, body = call_app(
            wsgi_app or self.app,
            "POST",
            "/mcp",
            body=raw,
            token=token,
            content_type=content_type,
            extra_environ=extra,
        )
        parsed = json.loads(body) if body else None
        return status, headers, parsed, body

    def init_message(self, request_id=1, version="2025-11-25"):
        return {
            "jsonrpc": "2.0",
            "id": request_id,
            "method": "initialize",
            "params": {
                "protocolVersion": version,
                "capabilities": {},
                "clientInfo": {"name": "synthetic-test", "version": "1"},
            },
        }

    def test_initialize_discover_fallback_and_initialized_notification(self):
        status, _, data, _ = self.mcp_post(
            {
                "jsonrpc": "2.0",
                "id": 10,
                "method": "server/discover",
                "params": {"_meta": {}},
            },
            protocol="2026-07-28",
        )
        self.assertEqual(status, 200)
        self.assertEqual(data["error"]["code"], -32601)

        status, _, data, _ = self.mcp_post(self.init_message(11, "2025-11-25"))
        self.assertEqual(status, 200)
        result = data["result"]
        self.assertEqual(result["protocolVersion"], "2025-11-25")
        self.assertEqual(result["capabilities"], {"tools": {"listChanged": False}})
        self.assertEqual(result["serverInfo"]["name"], "youtube-transcript")
        self.assertIsInstance(result["instructions"], str)

        status, _, data, body = self.mcp_post(
            {"jsonrpc": "2.0", "method": "notifications/initialized"},
            protocol="2025-11-25",
        )
        self.assertEqual(status, 202)
        self.assertIsNone(data)
        self.assertEqual(body, b"")

    def test_initialize_counteroffers_latest_legacy_version(self):
        status, _, data, _ = self.mcp_post(self.init_message(1, "2026-07-28"))
        self.assertEqual(status, 200)
        self.assertEqual(data["result"]["protocolVersion"], "2025-11-25")

    def test_tools_list_exposes_exactly_one_readonly_transcript_tool(self):
        for request_id in (1, 2):
            status, _, data, _ = self.mcp_post(
                {"jsonrpc": "2.0", "id": request_id, "method": "tools/list"},
                protocol="2025-11-25",
            )
            self.assertEqual(status, 200)
            tools = data["result"]["tools"]
            self.assertEqual(len(tools), 1)
            tool = tools[0]
            self.assertEqual(tool["name"], "transcript")
            self.assertTrue(tool["annotations"]["readOnlyHint"])
            self.assertFalse(tool["annotations"]["destructiveHint"])
            self.assertEqual(tool["inputSchema"]["additionalProperties"], False)
            self.assertEqual(tool["inputSchema"]["required"], ["video_id"])
            self.assertEqual(
                set(tool["inputSchema"]["properties"]), {"video_id", "languages"}
            )
        self.assertEqual(self.calls, [])

    def test_authentication_denies_missing_wrong_and_bearer_variants(self):
        for token in [None, "", "wrong", "Bearer wrong", "Basic abc"]:
            status, headers, data, _ = self.mcp_post(
                self.init_message(), token=token
            )
            self.assertEqual(status, 401)
            self.assertIn("WWW-Authenticate", headers)
            self.assertEqual(data["error"]["code"], "unauthorized")
        status, headers, _ = call_app(self.app, "GET", "/mcp", token=None)
        self.assertEqual(status, 401)
        self.assertIn("WWW-Authenticate", headers)
        self.assertEqual(self.calls, [])

    def test_origin_accept_content_type_and_protocol_rejections(self):
        status, _, data, _ = self.mcp_post(
            self.init_message(), origin="https://evil.example"
        )
        self.assertEqual(status, 403)
        self.assertEqual(data["error"]["code"], "forbidden_origin")

        for accept in ["", "application/json", "text/event-stream"]:
            status, _, data, _ = self.mcp_post(self.init_message(), accept=accept)
            self.assertEqual(status, 406)
            self.assertEqual(data["error"]["code"], "not_acceptable")

        status, _, data, _ = self.mcp_post(
            self.init_message(), content_type="text/plain"
        )
        self.assertEqual(status, 415)

        status, _, data, _ = self.mcp_post(
            {"jsonrpc": "2.0", "id": 1, "method": "tools/list"},
            protocol="2099-01-01",
        )
        self.assertEqual(status, 400)
        self.assertEqual(data["error"]["code"], -32600)

        status, headers, _ = call_app(
            self.app, "GET", "/mcp", token=TOKEN,
            extra_environ={"HTTP_ORIGIN": "https://evil.example"},
        )
        self.assertEqual(status, 403)

        status, headers, _ = call_app(self.app, "GET", "/mcp", token=TOKEN)
        self.assertEqual(status, 405)
        self.assertEqual(headers["Allow"], "POST")
        status, headers, _ = call_app(self.app, "DELETE", "/mcp", token=TOKEN)
        self.assertEqual(status, 405)
        self.assertEqual(headers["Allow"], "POST")

    def test_jsonrpc_parse_and_envelope_rejections(self):
        status, _, data, _ = self.mcp_post(b"{not-json")
        self.assertEqual(status, 400)
        self.assertEqual(data["error"]["code"], -32700)

        status, _, data, _ = self.mcp_post([self.init_message()])
        self.assertEqual(status, 400)
        self.assertEqual(data["error"]["code"], -32600)

        status, _, data, _ = self.mcp_post(
            {"jsonrpc": "1.0", "id": 1, "method": "tools/list"}
        )
        self.assertEqual(status, 400)
        self.assertEqual(data["error"]["code"], -32600)

        status, _, data, _ = self.mcp_post(
            {"jsonrpc": "2.0", "id": True, "method": "tools/list"}
        )
        self.assertEqual(status, 400)
        self.assertEqual(data["error"]["code"], -32600)

    def test_tools_call_success_returns_structured_transcript_result(self):
        status, headers, data, raw = self.mcp_post(
            {
                "jsonrpc": "2.0",
                "id": 7,
                "method": "tools/call",
                "params": {
                    "name": "transcript",
                    "arguments": {
                        "video_id": "dQw4w9WgXcQ",
                        "languages": ["en-US", "en"],
                    },
                },
            },
            protocol="2025-11-25",
        )
        self.assertEqual(status, 200)
        self.assertEqual(headers["Content-Type"], "application/json; charset=utf-8")
        result = data["result"]
        self.assertFalse(result["isError"])
        self.assertEqual(result["content"][0]["type"], "text")
        self.assertEqual(
            json.loads(result["content"][0]["text"]), result["structuredContent"]
        )
        payload = result["structuredContent"]
        self.assertEqual(payload["video_id"], "dQw4w9WgXcQ")
        self.assertTrue(payload["captions"]["available"])
        self.assertEqual(payload["captions"]["language"], "English")
        self.assertEqual(payload["captions"]["language_code"], "en")
        self.assertEqual(payload["captions"]["caption_type"], "manual")
        self.assertFalse(payload["captions"]["is_generated"])
        self.assertEqual(len(payload["captions"]["segments"]), 1)
        self.assertEqual(
            payload["captions"]["segments"][0]["text"],
            "PRIVATE_MCP_TRANSCRIPT_SENTINEL",
        )
        self.assertEqual(self.calls, [("dQw4w9WgXcQ", ["en-US", "en"])])
        self.assertIn(b"PRIVATE_MCP_TRANSCRIPT_SENTINEL", raw)

    def test_tools_call_is_restricted_to_transcript_tool(self):
        status, _, data, _ = self.mcp_post(
            {
                "jsonrpc": "2.0",
                "id": 2,
                "method": "tools/call",
                "params": {"name": "other_tool", "arguments": {"video_id": "dQw4w9WgXcQ"}},
            },
            protocol="2025-11-25",
        )
        self.assertEqual(status, 200)
        self.assertEqual(data["error"]["code"], -32602)
        self.assertEqual(self.calls, [])

    def test_tools_call_malformed_arguments_are_denied(self):
        cases = [
            {"name": "transcript"},
            {"name": "transcript", "arguments": []},
            {"name": "transcript", "arguments": {}},
            {"name": "transcript", "arguments": {"video_id": "short"}},
            {
                "name": "transcript",
                "arguments": {"video_id": "https://youtu.be/dQw4w9WgXcQ"},
            },
            {
                "name": "transcript",
                "arguments": {"video_id": "dQw4w9WgXcQ", "languages": ["en*"]},
            },
            {
                "name": "transcript",
                "arguments": {"video_id": "dQw4w9WgXcQ", "extra": True},
            },
            {
                "name": "transcript",
                "arguments": {"video_id": "dQw4w9WgXcQ", "languages": ["en", "en"]},
            },
            {"name": "transcript", "arguments": {"video_id": "dQw4w9WgXcQ"}, "extra": 1},
        ]
        for params in cases:
            with self.subTest(params=params):
                status, _, data, _ = self.mcp_post(
                    {
                        "jsonrpc": "2.0",
                        "id": 3,
                        "method": "tools/call",
                        "params": params,
                    },
                    protocol="2025-11-25",
                )
                self.assertEqual(status, 200)
                self.assertEqual(data["error"]["code"], -32602)
        self.assertEqual(self.calls, [])

    def test_tools_call_reuses_caption_error_handling(self):
        def unavailable(video_id, languages):
            raise app.CaptionsUnavailable("transcripts_disabled", "Captions are disabled.")

        unavailable_app = app.create_app(
            TOKEN,
            extractor=unavailable,
            rate_limiter=app.SlidingWindowRateLimiter(100, 60),
        )
        status, _, data, _ = self.mcp_post(
            {
                "jsonrpc": "2.0",
                "id": 4,
                "method": "tools/call",
                "params": {
                    "name": "transcript",
                    "arguments": {"video_id": "dQw4w9WgXcQ"},
                },
            },
            wsgi_app=unavailable_app,
        )
        self.assertEqual(status, 200)
        result = data["result"]
        self.assertTrue(result["isError"])
        payload = result["structuredContent"]
        self.assertEqual(payload["video_id"], "dQw4w9WgXcQ")
        self.assertEqual(payload["captions"], {"available": False, "reason": "transcripts_disabled"})
        self.assertEqual(payload["error"]["code"], "captions_unavailable")

        def timeout(video_id, languages):
            raise app.UpstreamTimeout()

        timeout_app = app.create_app(
            TOKEN,
            extractor=timeout,
            rate_limiter=app.SlidingWindowRateLimiter(100, 60),
        )
        status, _, data, _ = self.mcp_post(
            {
                "jsonrpc": "2.0",
                "id": 5,
                "method": "tools/call",
                "params": {
                    "name": "transcript",
                    "arguments": {"video_id": "dQw4w9WgXcQ"},
                },
            },
            wsgi_app=timeout_app,
        )
        self.assertEqual(status, 200)
        self.assertTrue(data["result"]["isError"])
        self.assertEqual(data["result"]["structuredContent"]["error"]["code"], "upstream_timeout")

    def test_mcp_rate_limit_reuses_shared_limiter_for_tool_calls(self):
        now = [10.0]
        limited_app = app.create_app(
            TOKEN,
            extractor=self._extractor,
            rate_limiter=app.SlidingWindowRateLimiter(1, 60, clock=lambda: now[0]),
        )
        # Control methods do not consume transcript extraction quota.
        status, _, _, _ = self.mcp_post(self.init_message(), wsgi_app=limited_app)
        self.assertEqual(status, 200)
        status, _, _, _ = self.mcp_post(
            {"jsonrpc": "2.0", "id": 2, "method": "tools/list"},
            wsgi_app=limited_app,
        )
        self.assertEqual(status, 200)
        call = {
            "jsonrpc": "2.0",
            "id": 3,
            "method": "tools/call",
            "params": {
                "name": "transcript",
                "arguments": {"video_id": "dQw4w9WgXcQ"},
            },
        }
        status, _, _, _ = self.mcp_post(call, wsgi_app=limited_app)
        self.assertEqual(status, 200)
        status, headers, data, _ = self.mcp_post(call, wsgi_app=limited_app)
        self.assertEqual(status, 429)
        self.assertEqual(headers["Retry-After"], "60")
        self.assertEqual(data["error"]["code"], -32000)
        # Same limiter is shared with the existing REST endpoint.
        status, headers, _ = call_app(
            limited_app,
            "POST",
            "/v1/transcript",
            body=transcript_body(),
            token=TOKEN,
        )
        self.assertEqual(status, 429)
        self.assertEqual(headers["Retry-After"], "60")
        now[0] = 70.0
        status, _, _, _ = self.mcp_post(call, wsgi_app=limited_app)
        self.assertEqual(status, 200)

    def test_mcp_transcript_content_is_not_logged_or_printed(self):
        out = io.StringIO()
        err = io.StringIO()
        with contextlib.redirect_stdout(out), contextlib.redirect_stderr(err):
            status, _, data, _ = self.mcp_post(
                {
                    "jsonrpc": "2.0",
                    "id": 9,
                    "method": "tools/call",
                    "params": {
                        "name": "transcript",
                        "arguments": {"video_id": "dQw4w9WgXcQ"},
                    },
                }
            )
        self.assertEqual(status, 200)
        self.assertIn(
            "PRIVATE_MCP_TRANSCRIPT_SENTINEL",
            data["result"]["structuredContent"]["captions"]["segments"][0]["text"],
        )
        self.assertNotIn("PRIVATE_MCP_TRANSCRIPT_SENTINEL", out.getvalue())
        self.assertNotIn("PRIVATE_MCP_TRANSCRIPT_SENTINEL", err.getvalue())


if __name__ == "__main__":
    unittest.main()
