import { afterEach, describe, expect, it, vi } from "vitest";
import * as diagnostics from "./diagnostic-tail.js";
import { buildContext } from "./execute-events.tool-result-args.test-support.js";
import { executePreparedCliRun as executePreparedCliRunImpl } from "./execute.js";
import {
  createManagedRun,
  createSuccessfulProcessExit,
  supervisorSpawnMock,
  wrapPreparedCliRunWithTestAdmission,
} from "./execute.test-support.js";
import { cliBackendLog, CLI_BACKEND_LOG_OUTPUT_ENV } from "./log.js";

// mock-isolation: The supervisor fixture owns execution; never spawn host CLI processes.
vi.mock("../../process/supervisor/adapters/child.js", () => ({
  createChildAdapter: vi.fn(),
}));

const executePreparedCliRun = wrapPreparedCliRunWithTestAdmission(executePreparedCliRunImpl);
const CLI_RUNNER_OUTPUT_TAIL_BYTES = 64 * 1024;
const MULTIBYTE_CHARACTER = String.fromCodePoint(0x1f642);

afterEach(() => {
  supervisorSpawnMock.mockReset();
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
});

it("skips both diagnostic reads on a successful quiet streamed turn", async () => {
  vi.stubEnv(CLI_BACKEND_LOG_OUTPUT_ENV, "0");
  const createTail = diagnostics.createCliDiagnosticTail;
  const read = vi.fn();
  vi.spyOn(diagnostics, "createCliDiagnosticTail").mockImplementation(() => {
    const tail = createTail();
    return {
      ...tail,
      text: () => {
        read();
        return tail.text();
      },
    };
  });
  const context = buildContext("quiet-stream");
  Object.assign(context.preparedBackend.backend, {
    serialize: false,
    jsonlDialect: "claude-stream-json",
  });
  supervisorSpawnMock.mockImplementationOnce(async (input) => {
    input.onStderr?.("diagnostic");
    input.onStdout?.('{"type":"result","subtype":"success","result":"done"}\n');
    return createManagedRun(createSuccessfulProcessExit());
  });
  await executePreparedCliRun(context);
  expect(diagnostics.createCliDiagnosticTail).toHaveBeenCalledTimes(2);
  expect(read).not.toHaveBeenCalled();
});

describe.each(["stdout", "stderr"] as const)("CLI %s diagnostic tail", (stream) => {
  it.each([
    {
      name: "a large chunk",
      chunks: [
        `${"x".repeat(10)}${MULTIBYTE_CHARACTER}${"y".repeat(CLI_RUNNER_OUTPUT_TAIL_BYTES - 3)}`,
      ],
      expected: "y".repeat(CLI_RUNNER_OUTPUT_TAIL_BYTES - 3),
    },
    {
      name: "rolling overflow",
      chunks: [
        `${"x".repeat(10)}${MULTIBYTE_CHARACTER}${"y".repeat(CLI_RUNNER_OUTPUT_TAIL_BYTES - 14)}`,
        "z".repeat(11),
      ],
      expected: `${"y".repeat(CLI_RUNNER_OUTPUT_TAIL_BYTES - 14)}${"z".repeat(11)}`,
    },
    {
      name: "a burst of small multibyte records",
      chunks: [...Array<string>(512).fill("я".repeat(153)), "!"],
      expected: `${"я".repeat(CLI_RUNNER_OUTPUT_TAIL_BYTES / 2 - 1)}!`,
    },
    {
      name: "a split surrogate pair spanning the ring boundary",
      chunks: [
        "x".repeat(CLI_RUNNER_OUTPUT_TAIL_BYTES - 1),
        MULTIBYTE_CHARACTER[0]!,
        MULTIBYTE_CHARACTER[1]!,
      ],
      expected: `${"x".repeat(CLI_RUNNER_OUTPUT_TAIL_BYTES - 4)}${MULTIBYTE_CHARACTER}`,
    },
  ])("keeps $name UTF-8 safe within the byte limit", async ({ chunks, expected }) => {
    vi.stubEnv(CLI_BACKEND_LOG_OUTPUT_ENV, "1");
    const info = vi.spyOn(cliBackendLog, "info").mockImplementation(() => {});
    const context = buildContext(`output-tail-${stream}`);
    Object.assign(context.preparedBackend.backend, { output: "text", serialize: false });
    supervisorSpawnMock.mockImplementationOnce(async (input) => {
      expect(input.captureOutput).toBe(false);
      if (stream === "stderr") {
        input.onStdout?.("done");
      }
      // Count work rather than wall time. A rolling tail must not encode the
      // entire retained window on every small overflow.
      const encode = vi.spyOn(Buffer, "from");
      try {
        for (const chunk of chunks) {
          if (stream === "stdout") {
            input.onStdout?.(chunk);
          } else {
            input.onStderr?.(chunk);
          }
        }
        const encodedChars = encode.mock.calls.reduce(
          (total, [value]) => total + (typeof value === "string" ? value.length : 0),
          0,
        );
        expect(encodedChars).toBeLessThanOrEqual(2 * chunks.join("").length);
      } finally {
        encode.mockRestore();
      }
      return createManagedRun(createSuccessfulProcessExit());
    });

    await executePreparedCliRun(context);

    const prefix = `cli ${stream}:\n`;
    const messages = info.mock.calls
      .map(([message]) => message)
      .filter((message) => message.startsWith(prefix));
    expect(messages).toHaveLength(1);
    const output = messages[0]!.slice(prefix.length);
    expect(output).toBe(expected);
  });
});
