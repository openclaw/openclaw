// Protocol v1 stand-in for OpenClaw.WindowsAi.Helper.
// Usage: node fake-helper.mjs <startup-mode> [--allow-execution-provider-acquisition]
// Generate prompts "hang", "timeout", "crash" and "slow" select per-request behavior.
import { createInterface } from "node:readline";

const [mode = "ok", ...flags] = process.argv.slice(2);
const generationEnabled = flags.includes("--allow-execution-provider-acquisition");
const GENERATE_FIELDS = new Set([
  "v",
  "id",
  "op",
  "prompt",
  "system",
  "temperature",
  "topP",
  "topK",
  "deadlineMs",
]);
const limits = {
  defaultDeadlineMs: 60_000,
  maxDeadlineMs: 120_000,
  maxRequestChars: 4_096,
  maxPromptUtf8Bytes: 2_048,
};

const write = (value) => process.stdout.write(`${JSON.stringify(value)}\n`);
const result = (id, op, outcome, extra = {}) =>
  write({ v: 1, type: "result", id, op, outcome, ...extra });

if (mode === "exit64") {
  process.stderr.write("unknown argument\n");
  process.exit(64);
}
if (mode === "bad-hello") {
  write({ v: 1, type: "hello", protocol: 2 });
} else if (mode !== "silent") {
  write({
    v: 1,
    type: "hello",
    protocol: 1,
    helper: "openclaw-windows-ai-helper",
    bootId: String(process.pid),
    sdk: { package: "AionInstructPreview.Text.Framework", version: "1.1.1" },
    generationEnabled: mode === "lying-hello" ? !generationEnabled : generationEnabled,
    limits,
  });
}

let busy = false;
createInterface({ input: process.stdin }).on("line", (line) => {
  const request = JSON.parse(line);
  const { id, op } = request;
  if (op === "status") {
    result(id, op, "ok", {
      architecture: { process: "Arm64", supported: true },
      framework: {
        windowsAppRuntime: { state: "present" },
        aionInstructPreview:
          mode === "missing-framework"
            ? { state: "missing", hresult: "0x80070002" }
            : { state: "present" },
      },
      generation: {
        enabled: generationEnabled,
        gate: generationEnabled ? "operator_allowed" : "operator_not_allowed",
      },
      model: "aion-instruct-preview",
      busy,
      npuReadiness: "unknown",
    });
    return;
  }
  if (op !== "generate") {
    result(id, op, "unknown_op");
    return;
  }
  if (Object.keys(request).some((key) => !GENERATE_FIELDS.has(key))) {
    result(id, op, "invalid_request", { detail: "unsupported_field" });
    return;
  }
  if (busy) {
    result(id, op, "busy");
    return;
  }
  if (!generationEnabled) {
    result(id, op, "generation_disabled", { detail: "operator_not_allowed" });
    return;
  }
  if (request.prompt === "hang") {
    busy = true;
    return;
  }
  if (request.prompt === "timeout") {
    busy = true;
    result(id, op, "timeout", { cancellationRequested: true, settled: false });
    return;
  }
  if (request.prompt === "crash") {
    process.stderr.write("native callback faulted\n");
    process.exit(3);
  }
  busy = true;
  setTimeout(
    () => {
      busy = false;
      result(id, op, "ok", { text: JSON.stringify({ pid: process.pid, request }) });
    },
    request.prompt === "slow" ? 100 : 0,
  );
});
