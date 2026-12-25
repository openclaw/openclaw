"""Regression tests for the bundled OpenAI transcription shell helper."""

import json
import os
import shutil
import stat
import subprocess
import sys
from pathlib import Path

import pytest

SCRIPT = Path(__file__).with_name("transcribe.sh")


def _install_fake_curl(bin_dir: Path, capture_file: Path, response_body: str) -> None:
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


def _run_transcribe(
    tmp_path: Path,
    extra_args: list[str],
    response_body: str = '{"text":"hello world","languages":["en"]}',
) -> tuple[subprocess.CompletedProcess[str], list[str], Path]:
    bin_dir = tmp_path / "bin"
    bin_dir.mkdir(parents=True, exist_ok=True)
    capture_file = tmp_path / "curl-args.json"
    _install_fake_curl(bin_dir, capture_file, response_body)

    audio_file = tmp_path / "memo.m4a"
    audio_file.write_bytes(b"fake-audio")

    env = {
        **os.environ,
        "LC_ALL": "C",
        "OPENAI_API_KEY": "test-openai-key",
        "PATH": f"{bin_dir}{os.pathsep}{os.environ.get('PATH', '')}",
    }
    env.pop("OPENAI_BASE_URL", None)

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


@pytest.mark.skipif(
    shutil.which("bash") is None or shutil.which("node") is None,
    reason="bash and node are required",
)
def test_default_uses_gpt_transcribe_with_json_and_languages_array(tmp_path: Path) -> None:
    result, curl_args, audio_file = _run_transcribe(
        tmp_path,
        ["--language", "en", "--prompt", "Speaker names: Peter"],
    )
    assert result.returncode == 0, result.stderr
    fields = _form_strings(curl_args)
    assert "model=gpt-transcribe" in fields
    assert "response_format=json" in fields
    assert "languages[]=en" in fields
    assert "language=en" not in fields
    assert "prompt=Speaker names: Peter" in fields

    out_file = audio_file.with_suffix(".txt")
    assert result.stdout.strip() == str(out_file)
    assert out_file.read_text(encoding="utf-8") == "hello world"


@pytest.mark.skipif(
    shutil.which("bash") is None or shutil.which("node") is None,
    reason="bash and node are required",
)
@pytest.mark.parametrize(
    ("model", "json_flag", "expected_suffix"),
    [
        ("gpt-transcribe", [], ".txt"),
        ("gpt-transcribe", ["--json"], ".json"),
        ("gpt-transcribe-2026-08-26", ["--json"], ".json"),
        ("openai/gpt-transcribe", [], ".txt"),
    ],
)
def test_explicit_gpt_transcribe_variants_keep_json_and_languages_array(
    tmp_path: Path,
    model: str,
    json_flag: list[str],
    expected_suffix: str,
) -> None:
    payload = '{"text":"bonjour","languages":["fr"]}'
    result, curl_args, audio_file = _run_transcribe(
        tmp_path,
        ["--model", model, "--language", "fr", *json_flag],
        response_body=payload,
    )
    assert result.returncode == 0, result.stderr
    fields = _form_strings(curl_args)
    assert f"model={model}" in fields
    assert "response_format=json" in fields
    assert "languages[]=fr" in fields
    assert "language=fr" not in fields

    out_file = audio_file.with_suffix(expected_suffix)
    assert result.stdout.strip() == str(out_file)
    expected_content = payload if json_flag else "bonjour"
    assert out_file.read_text(encoding="utf-8") == expected_content


@pytest.mark.skipif(
    shutil.which("bash") is None or shutil.which("node") is None,
    reason="bash and node are required",
)
@pytest.mark.parametrize(
    ("model", "expected_format", "response_body", "expected_text"),
    [
        ("whisper-1", "text", "plain transcript\n", "plain transcript\n"),
        ("gpt-4o-transcribe", "json", '{"text":"legacy json"}', "legacy json"),
    ],
)
def test_legacy_models_keep_singular_language_field(
    tmp_path: Path,
    model: str,
    expected_format: str,
    response_body: str,
    expected_text: str,
) -> None:
    result, curl_args, audio_file = _run_transcribe(
        tmp_path,
        ["--model", model, "--language", "de"],
        response_body=response_body,
    )
    assert result.returncode == 0, result.stderr
    fields = _form_strings(curl_args)
    assert f"model={model}" in fields
    assert f"response_format={expected_format}" in fields
    assert "language=de" in fields
    assert "languages[]=de" not in fields
    assert audio_file.with_suffix(".txt").read_text(encoding="utf-8") == expected_text


@pytest.mark.skipif(
    shutil.which("bash") is None or shutil.which("node") is None,
    reason="bash and node are required",
)
def test_legacy_diarize_keeps_chunking_and_rejects_prompt(tmp_path: Path) -> None:
    diarize_body = json.dumps(
        {
            "segments": [
                {"speaker": "A", "text": "Hello"},
                {"speaker": "B", "text": "World"},
            ],
        }
    )
    result, curl_args, audio_file = _run_transcribe(
        tmp_path,
        ["--model", "gpt-4o-transcribe-diarize", "--language", "en"],
        response_body=diarize_body,
    )
    assert result.returncode == 0, result.stderr
    fields = _form_strings(curl_args)
    assert "response_format=diarized_json" in fields
    assert "chunking_strategy=auto" in fields
    assert "language=en" in fields
    assert audio_file.with_suffix(".txt").read_text(encoding="utf-8") == "A: Hello\nB: World"

    rejected, rejected_args, _ = _run_transcribe(
        tmp_path / "reject",
        ["--model", "gpt-4o-transcribe-diarize", "--prompt", "names"],
    )
    assert rejected.returncode == 2
    assert rejected_args == []
