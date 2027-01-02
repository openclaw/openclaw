"""Regression tests for the bundled OpenAI transcription shell helper."""

import json
import os
import shutil
import stat
import subprocess
import sys
import threading
from email.parser import BytesParser
from email.policy import default as email_default_policy
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path

import pytest

SCRIPT = Path(__file__).with_name("transcribe.sh")
REQUIRES_REAL_CURL = pytest.mark.skipif(
    shutil.which("bash") is None or shutil.which("node") is None or shutil.which("curl") is None,
    reason="bash, node, and curl are required",
)
REQUIRES_BASH_NODE = pytest.mark.skipif(
    shutil.which("bash") is None or shutil.which("node") is None,
    reason="bash and node are required",
)


def _parse_multipart(content_type: str, body: bytes) -> dict[str, list[str]]:
    raw = f"Content-Type: {content_type}\r\nMIME-Version: 1.0\r\n\r\n".encode("latin-1") + body
    message = BytesParser(policy=email_default_policy).parsebytes(raw)
    fields: dict[str, list[str]] = {}
    for part in message.iter_parts():
        name = part.get_param("name", header="content-disposition")
        if not name:
            continue
        payload = part.get_payload(decode=True) or b""
        fields.setdefault(name, []).append(payload.decode("utf-8", errors="replace"))
    return fields


class _LoopbackRecorder:
    def __init__(self, response_body: str, content_type: str = "application/json") -> None:
        self.response_body = response_body
        self.content_type = content_type
        self.requests: list[dict[str, object]] = []
        recorder = self

        class Handler(BaseHTTPRequestHandler):
            def do_POST(self) -> None:
                length = int(self.headers.get("Content-Length", "0"))
                body = self.rfile.read(length)
                ctype = self.headers.get("Content-Type", "")
                recorder.requests.append(
                    {
                        "path": self.path,
                        "authorization": self.headers.get("Authorization"),
                        "fields": _parse_multipart(ctype, body),
                    }
                )
                encoded = recorder.response_body.encode("utf-8")
                self.send_response(200)
                self.send_header("Content-Type", recorder.content_type)
                self.send_header("Content-Length", str(len(encoded)))
                self.end_headers()
                self.wfile.write(encoded)

            def log_message(self, _format: str, *_args: object) -> None:
                return

        self._server = ThreadingHTTPServer(("127.0.0.1", 0), Handler)
        self._thread = threading.Thread(
            target=self._server.serve_forever,
            kwargs={"poll_interval": 0.01},
            daemon=True,
        )

    @property
    def base_url(self) -> str:
        host, port = self._server.server_address
        return f"http://{host}:{port}/v1"

    def __enter__(self) -> "_LoopbackRecorder":
        self._thread.start()
        return self

    def __exit__(self, *_exc: object) -> None:
        self._server.shutdown()
        self._server.server_close()
        self._thread.join(timeout=5)


def _run_with_loopback(
    tmp_path: Path,
    extra_args: list[str],
    response_body: str = '{"text":"hello world","languages":["en"]}',
    content_type: str = "application/json",
) -> tuple[subprocess.CompletedProcess[str], list[dict[str, object]], Path]:
    tmp_path.mkdir(parents=True, exist_ok=True)
    audio_file = tmp_path / "memo.m4a"
    audio_file.write_bytes(b"fake-audio-bytes")

    with _LoopbackRecorder(response_body, content_type=content_type) as server:
        env = {
            **os.environ,
            "LC_ALL": "C",
            "OPENAI_API_KEY": "test-openai-key",
            "OPENAI_BASE_URL": server.base_url,
        }
        result = subprocess.run(
            ["bash", str(SCRIPT), str(audio_file), *extra_args],
            env=env,
            capture_output=True,
            text=True,
            timeout=15,
        )
        return result, server.requests, audio_file


def _run_with_stub_curl(
    tmp_path: Path,
    extra_args: list[str],
    base_url: str | None = None,
    response_body: str = '{"text":"hello world","languages":["en"]}',
) -> tuple[subprocess.CompletedProcess[str], list[str], Path]:
    bin_dir = tmp_path / "bin"
    bin_dir.mkdir(parents=True, exist_ok=True)
    capture_file = tmp_path / "curl-args.json"
    curl_path = bin_dir / "curl"
    curl_path.write_text(
        f"#!{sys.executable}\n"
        "import json, pathlib, sys\n"
        f"pathlib.Path({str(capture_file)!r}).write_text(\n"
        "    json.dumps(sys.argv[1:]), encoding='utf-8'\n"
        ")\n"
        f"sys.stdout.write({response_body!r})\n",
        encoding="utf-8",
    )
    curl_path.chmod(curl_path.stat().st_mode | stat.S_IXUSR | stat.S_IXGRP | stat.S_IXOTH)

    audio_file = tmp_path / "memo.m4a"
    audio_file.write_bytes(b"fake-audio-bytes")

    env = {
        **os.environ,
        "LC_ALL": "C",
        "OPENAI_API_KEY": "test-openai-key",
        "PATH": f"{bin_dir}{os.pathsep}{os.environ.get('PATH', '')}",
    }
    if base_url is None:
        env.pop("OPENAI_BASE_URL", None)
    else:
        env["OPENAI_BASE_URL"] = base_url

    result = subprocess.run(
        ["bash", str(SCRIPT), str(audio_file), *extra_args],
        env=env,
        capture_output=True,
        text=True,
        timeout=15,
    )
    captured = json.loads(capture_file.read_text(encoding="utf-8")) if capture_file.exists() else []
    return result, captured, audio_file


def _form_strings(curl_args: list[str]) -> list[str]:
    values: list[str] = []
    idx = 0
    while idx < len(curl_args):
        if curl_args[idx] == "--form-string" and idx + 1 < len(curl_args):
            values.append(curl_args[idx + 1])
            idx += 2
        else:
            idx += 1
    return values


@REQUIRES_BASH_NODE
@pytest.mark.parametrize(
    ("base_url", "expected_url"),
    [
        (None, "https://api.openai.com/v1/audio/transcriptions"),
        ("", "https://api.openai.com/v1/audio/transcriptions"),
        ("https://api.openai.com/v1/", "https://api.openai.com/v1/audio/transcriptions"),
        ("https://api.openai.com:443/v1", "https://api.openai.com:443/v1/audio/transcriptions"),
        ("https://api.openai.com:443/v1/", "https://api.openai.com:443/v1/audio/transcriptions"),
    ],
)
def test_hosted_openai_default_uses_gpt_transcribe_with_json_and_languages_array(
    tmp_path: Path,
    base_url: str | None,
    expected_url: str,
) -> None:
    result, curl_args, audio_file = _run_with_stub_curl(
        tmp_path,
        ["--language", "en", "--prompt", "Project Atlas"],
        base_url=base_url,
    )
    assert result.returncode == 0, result.stderr
    assert expected_url in curl_args
    fields = _form_strings(curl_args)
    assert "model=gpt-transcribe" in fields
    assert "response_format=json" in fields
    assert "languages[]=en" in fields
    assert "language=en" not in fields
    assert "prompt=Project Atlas" in fields

    out_file = audio_file.with_suffix(".txt")
    assert result.stdout.strip() == str(out_file)
    assert out_file.read_text(encoding="utf-8") == "hello world"


@REQUIRES_BASH_NODE
def test_explicit_empty_model_is_preserved_on_hosted_openai(tmp_path: Path) -> None:
    result, curl_args, audio_file = _run_with_stub_curl(
        tmp_path,
        ["--model", "", "--language", "en"],
        base_url=None,
        response_body="raw empty-model response\n",
    )
    assert result.returncode == 0, result.stderr
    fields = _form_strings(curl_args)
    assert "model=" in fields
    assert "response_format=text" in fields
    assert "language=en" in fields
    assert "languages[]=en" not in fields
    assert (
        audio_file.with_suffix(".txt").read_text(encoding="utf-8") == "raw empty-model response\n"
    )


@REQUIRES_REAL_CURL
def test_explicit_empty_model_is_preserved_on_compatible_endpoint_with_real_curl(
    tmp_path: Path,
) -> None:
    result, requests, audio_file = _run_with_loopback(
        tmp_path,
        ["--model", "", "--language", "en"],
        response_body="empty-model proxy transcript\n",
        content_type="text/plain",
    )
    assert result.returncode == 0, result.stderr
    assert len(requests) == 1
    assert requests[0]["fields"] == {
        "file": ["fake-audio-bytes"],
        "model": [""],
        "response_format": ["text"],
        "language": ["en"],
    }
    assert (
        audio_file.with_suffix(".txt").read_text(encoding="utf-8")
        == "empty-model proxy transcript\n"
    )


@REQUIRES_REAL_CURL
def test_compatible_endpoint_preserves_gpt_4o_transcribe_default_with_real_curl(
    tmp_path: Path,
) -> None:
    result, requests, audio_file = _run_with_loopback(
        tmp_path,
        ["--language", "en"],
        response_body='{"text":"proxy default transcript"}',
    )
    assert result.returncode == 0, result.stderr
    assert len(requests) == 1
    req = requests[0]
    assert req["path"] == "/v1/audio/transcriptions"
    assert req["authorization"] == "Bearer test-openai-key"
    fields = req["fields"]
    assert fields == {
        "file": ["fake-audio-bytes"],
        "model": ["gpt-4o-transcribe"],
        "response_format": ["json"],
        "language": ["en"],
    }
    assert audio_file.with_suffix(".txt").read_text(encoding="utf-8") == "proxy default transcript"


@REQUIRES_REAL_CURL
@pytest.mark.parametrize(
    ("extra_args", "expected_fields"),
    [
        (
            ["--model", "proxy/gpt-4o-transcribe-diarize", "--prompt", "names"],
            {
                "file": ["fake-audio-bytes"],
                "model": ["proxy/gpt-4o-transcribe-diarize"],
                "response_format": ["text"],
                "prompt": ["names"],
            },
        ),
        (
            ["--model", "proxy/gpt-4o-transcribe-diarize"],
            {
                "file": ["fake-audio-bytes"],
                "model": ["proxy/gpt-4o-transcribe-diarize"],
                "response_format": ["text"],
            },
        ),
    ],
)
def test_prefixed_legacy_alias_reaches_compatible_endpoint_unchanged_with_real_curl(
    tmp_path: Path,
    extra_args: list[str],
    expected_fields: dict[str, list[str]],
) -> None:
    result, requests, audio_file = _run_with_loopback(
        tmp_path,
        extra_args,
        response_body="alias transcript\n",
        content_type="text/plain",
    )
    assert result.returncode == 0, result.stderr
    assert len(requests) == 1
    assert requests[0]["fields"] == expected_fields
    assert audio_file.with_suffix(".txt").read_text(encoding="utf-8") == "alias transcript\n"


@REQUIRES_REAL_CURL
@pytest.mark.parametrize(
    ("model", "json_flag", "expected_suffix"),
    [
        ("gpt-transcribe", [], ".txt"),
        ("gpt-transcribe", ["--json"], ".json"),
        ("gpt-transcribe-2026-08-26", ["--json"], ".json"),
        ("openai/gpt-transcribe", [], ".txt"),
    ],
)
def test_explicit_gpt_transcribe_variants_keep_json_and_languages_array_with_real_curl(
    tmp_path: Path,
    model: str,
    json_flag: list[str],
    expected_suffix: str,
) -> None:
    payload = '{"text":"bonjour","languages":["fr"]}'
    result, requests, audio_file = _run_with_loopback(
        tmp_path,
        ["--model", model, "--language", "fr", "--prompt", "Project Atlas", *json_flag],
        response_body=payload,
    )
    assert result.returncode == 0, result.stderr
    assert len(requests) == 1
    fields = requests[0]["fields"]
    assert fields == {
        "file": ["fake-audio-bytes"],
        "model": [model],
        "response_format": ["json"],
        "languages[]": ["fr"],
        "prompt": ["Project Atlas"],
    }

    out_file = audio_file.with_suffix(expected_suffix)
    assert result.stdout.strip() == str(out_file)
    expected_content = payload if json_flag else "bonjour"
    assert out_file.read_text(encoding="utf-8") == expected_content


@REQUIRES_REAL_CURL
@pytest.mark.parametrize(
    ("model", "expected_format", "response_body", "content_type", "expected_text"),
    [
        ("whisper-1", "text", "plain transcript\n", "text/plain", "plain transcript\n"),
        ("gpt-4o-transcribe", "json", '{"text":"legacy json"}', "application/json", "legacy json"),
    ],
)
def test_legacy_models_keep_singular_language_field_with_real_curl(
    tmp_path: Path,
    model: str,
    expected_format: str,
    response_body: str,
    content_type: str,
    expected_text: str,
) -> None:
    result, requests, audio_file = _run_with_loopback(
        tmp_path,
        ["--model", model, "--language", "de"],
        response_body=response_body,
        content_type=content_type,
    )
    assert result.returncode == 0, result.stderr
    assert len(requests) == 1
    fields = requests[0]["fields"]
    assert fields == {
        "file": ["fake-audio-bytes"],
        "model": [model],
        "response_format": [expected_format],
        "language": ["de"],
    }
    assert audio_file.with_suffix(".txt").read_text(encoding="utf-8") == expected_text


@REQUIRES_REAL_CURL
def test_legacy_diarize_keeps_chunking_and_rejects_prompt_with_real_curl(tmp_path: Path) -> None:
    diarize_body = json.dumps(
        {
            "segments": [
                {"speaker": "A", "text": "Hello"},
                {"speaker": "B", "text": "World"},
            ],
        }
    )
    result, requests, audio_file = _run_with_loopback(
        tmp_path,
        ["--model", "gpt-4o-transcribe-diarize", "--language", "en"],
        response_body=diarize_body,
    )
    assert result.returncode == 0, result.stderr
    assert len(requests) == 1
    fields = requests[0]["fields"]
    assert fields == {
        "file": ["fake-audio-bytes"],
        "model": ["gpt-4o-transcribe-diarize"],
        "response_format": ["diarized_json"],
        "language": ["en"],
        "chunking_strategy": ["auto"],
    }
    assert audio_file.with_suffix(".txt").read_text(encoding="utf-8") == "A: Hello\nB: World"

    rejected, rejected_requests, _ = _run_with_loopback(
        tmp_path / "reject",
        ["--model", "gpt-4o-transcribe-diarize", "--prompt", "names"],
    )
    assert rejected.returncode == 2
    assert rejected_requests == []
