import { PassThrough } from "node:stream";
import { describe, expect, it } from "vitest";
import {
  attachLocalServiceDiagnostics,
  captureLocalServiceOutput,
  createLocalServiceLease,
  getLocalServiceDiagnosticTail,
} from "./provider-local-service-diagnostics.js";

describe("local service diagnostic egress", () => {
  it.each(["Error", "TimeoutError"])(
    "redacts reused leases and preserves %s identity across replacement",
    async (kind) => {
      const first = {
        serverName: "local demo",
        healthUrl: "http://127.0.0.1/health",
        stderrTail: "",
      };
      const stderr = new PassThrough();
      captureLocalServiceOutput({ stderr }, first, { command: "/synthetic/server" }, undefined);
      const original = createLocalServiceLease(() => {}, first, {
        "x-local-key": "synthetic-first",
      });
      const reused = createLocalServiceLease(() => {}, first, {
        "x-local-key": "synthetic-second",
      });
      stderr.write("old-child: synthetic-second\n");
      const error = Object.assign(
        kind === "Error"
          ? new Error("HTTP 500")
          : new DOMException("request timed out", "TimeoutError"),
        { status: 500 },
      );
      expect(await attachLocalServiceDiagnostics(error, reused)).toBe(error);
      expect(error.status).toBe(500);
      expect(error.message).toContain("old-child");
      expect(error.message).not.toContain("synthetic-second");

      const second = { ...first, stderrTail: "" };
      const replacementStderr = new PassThrough();
      captureLocalServiceOutput(
        { stderr: replacementStderr },
        second,
        { command: "/synthetic/server" },
        undefined,
      );
      const replacement = createLocalServiceLease(() => {}, second);
      replacementStderr.write("replacement-child\n");
      expect(getLocalServiceDiagnosticTail(original)).toContain("old-child");
      expect(getLocalServiceDiagnosticTail(original)).not.toContain("synthetic-second");
      expect(getLocalServiceDiagnosticTail(original)).not.toContain("replacement-child");
      expect(getLocalServiceDiagnosticTail(replacement)).not.toContain("old-child");
      expect(getLocalServiceDiagnosticTail(replacement)).toContain("replacement-child");
      stderr.end();
      replacementStderr.end();
    },
  );

  it("redacts retained lines of a multiline secret after the line limit", () => {
    const diagnostics = {
      serverName: "local demo",
      healthUrl: "http://127.0.0.1/health",
      stderrTail: "",
    };
    const stderr = new PassThrough();
    const secret = `synthetic-first-line${"\n".repeat(65)}synthetic-last-line`;
    captureLocalServiceOutput(
      { stderr },
      diagnostics,
      {
        command: "/synthetic/server",
        env: { DIAGNOSTIC_SECRET: secret },
      },
      undefined,
    );
    const lease = createLocalServiceLease(() => {}, diagnostics);
    stderr.write(secret);
    expect(diagnostics.stderrTail).toContain("synthetic-last-line");
    expect(getLocalServiceDiagnosticTail(lease)).not.toContain("synthetic-last-line");
    stderr.end();
  });

  const healthUrl = "http://127.0.0.1:19362/health";
  it.each([
    {
      name: "preserves the port argument matching the health URL",
      url: healthUrl,
      args: ["--port", "19362"],
      output: "port: 19362\n",
      expected: "port: 19362\n",
    },
    {
      name: "redacts the port argument that differs from the health URL port",
      url: healthUrl,
      args: ["--port", "8080"],
      output: "port: 8080\n",
      expected: "port: [redacted]\n",
    },
    {
      name: "redacts a matching port that also appears in another argument",
      url: healthUrl,
      args: ["--port", "19362", "--other", "19362"],
      output: "port: 19362\nother: 19362\n",
      expected: "port: [redacted]\nother: [redacted]\n",
    },
    {
      name: "redacts the port argument when the health URL has no port",
      url: "http://127.0.0.1/health",
      args: ["--port", "19362"],
      output: "port: 19362\n",
      expected: "port: [redacted]\n",
    },
    {
      name: "redacts other arguments when --port is last",
      url: healthUrl,
      args: ["19362", "--port"],
      output: "other: 19362\noption: --port\n",
      expected: "other: [redacted]\noption: [redacted]\n",
    },
    {
      name: "redacts the entire equals-form argument and preserves a standalone port",
      url: healthUrl,
      args: ["--port=19362"],
      output: "arg: --port=19362\nport: 19362\n",
      expected: "arg: [redacted]\nport: 19362\n",
    },
  ])("$name", ({ url, args, output, expected }) => {
    const diagnostics = { serverName: "local demo", healthUrl: url, stderrTail: "" };
    const stderr = new PassThrough();
    const service = { command: "/synthetic/server", args };
    const headers = { "X-Route": "port 19362" };
    captureLocalServiceOutput({ stderr }, diagnostics, service, headers);
    const lease = createLocalServiceLease(() => {}, diagnostics, headers);
    stderr.end(output);

    expect(getLocalServiceDiagnosticTail(lease)).toBe(`; stderr: ${expected}`);
  });
});
