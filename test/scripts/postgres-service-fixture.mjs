import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

const image = "pgvector/pgvector:pg17@sha256:" + "a".repeat(64);

export function runPostgresHarnessFixture() {
  return spawnSync("python3", ["-I", "-S", "test/scripts/fixtures/ci-postgres-harness.py"], {
    encoding: "utf8",
    timeout: 5_000,
  });
}

function startServiceBlock() {
  const action = fs.readFileSync(".github/actions/postgres-conformance/action.yml", "utf8");
  const lines = action.slice(action.indexOf("- name: Start PostgreSQL service")).split("\n");
  const start = lines.findIndex((line) => /^\s+run: \|\s*$/u.test(line));
  assert.ok(start >= 0);
  const indent = lines[start].search(/\S/u) + 2;
  const body = [];
  for (const line of lines.slice(start + 1)) {
    if (line.trim() && line.search(/\S/u) < indent) {
      break;
    }
    body.push(line.slice(indent));
  }
  return body.join("\n");
}

export function runPostgresServiceFixture({ pullFailures = 0, attempts = 3, runStatus = 0 } = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "openclaw-postgres-service-"));
  const trace = path.join(dir, "trace");
  try {
    fs.symlinkSync("/bin/bash", path.join(dir, "bash"));
    fs.writeFileSync(
      path.join(dir, "timeout"),
      `#!/bin/sh
set -eu
if [ "\${1:-}" = "--kill-after=1s" ]; then exit 0; fi
if [ "\${1:-}" = "--kill-after=30s" ]; then shift; fi
shift
exec "$@"
`,
      { mode: 0o755 },
    );
    fs.writeFileSync(
      path.join(dir, "docker"),
      `#!/bin/sh
set -eu
case "$1" in
  pull)
    printf 'pull %s\\n' "$2" >> "$TRACE"
    [ "$2" = "$POSTGRES_IMAGE" ] || exit 91
    count=0
    if [ -f "$COUNT" ]; then read -r count < "$COUNT"; fi
    count=$((count + 1))
    printf '%s\\n' "$count" > "$COUNT"
    if [ "$count" -le "$PULL_FAILURES" ]; then exit 125; fi
    : > "$READY"
    ;;
  run)
    printf 'run\\n' >> "$TRACE"
    [ -f "$READY" ] || exit 125
    case " $* " in *" --pull=never "*) ;; *) exit 92 ;; esac
    exit "$RUN_STATUS"
    ;;
  exec)
    [ -f "$READY" ] || exit 93
    case "$*" in
      *"CREATE EXTENSION vector"*) printf 'exec extensions\\n' >> "$TRACE" ;;
      *"pg_isready"*) printf 'exec readiness\\n' >> "$TRACE" ;;
      *) exit 95 ;;
    esac
    ;;
  *) exit 94 ;;
esac
`,
      { mode: 0o755 },
    );
    const result = spawnSync("/bin/bash", ["-e", "-o", "pipefail", "-c", startServiceBlock()], {
      cwd: process.cwd(),
      encoding: "utf8",
      timeout: 5_000,
      env: {
        PATH: dir,
        GITHUB_ACTION_PATH: path.resolve(".github/actions/postgres-conformance"),
        POSTGRES_IMAGE: image,
        OPENCLAW_DOCKER_PULL_ATTEMPTS: String(attempts),
        OPENCLAW_DOCKER_PULL_TIMEOUT_SECONDS: "42",
        OPENCLAW_DOCKER_PULL_RETRY_DELAY_SECONDS: "0",
        TRACE: trace,
        COUNT: path.join(dir, "count"),
        READY: path.join(dir, "ready"),
        PULL_FAILURES: String(pullFailures),
        RUN_STATUS: String(runStatus),
      },
    });
    return {
      status: result.status,
      stdout: result.stdout,
      stderr: result.stderr,
      calls: fs.existsSync(trace) ? fs.readFileSync(trace, "utf8").trim().split("\n") : [],
      image,
    };
  } finally {
    fs.rmSync(dir, { recursive: true });
  }
}
