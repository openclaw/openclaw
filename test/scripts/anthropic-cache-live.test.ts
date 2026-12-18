import { afterEach, assert, expect, it, vi } from "vitest";

const originalArgv = process.argv;

afterEach(() => {
  process.argv = originalArgv;
  vi.unstubAllGlobals();
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
});

it.each([false, true])(
  "checks retained Anthropic runtime context (rewritten=%s)",
  async (rewritten) => {
    vi.resetModules();
    process.argv = [
      process.execPath,
      "anthropic-cache-live.mts",
      "--mock",
      "--provider",
      "anthropic",
    ];
    if (rewritten) {
      const loader = await import("../../scripts/e2e/lib/anthropic-cache/transport-loader.mts");
      const internals = await loader.loadAnthropicProviderInternals();
      let requests = 0;
      vi.spyOn(loader, "loadAnthropicProviderInternals").mockResolvedValue({
        ...internals,
        streamAnthropic(model, context, options) {
          if (requests++ !== 1) {
            return internals.streamAnthropic(model, context, options);
          }
          const carrier = context.messages.find(
            (message) => message.role === "user" && message.runtimeContextCarrier,
          );
          assert(carrier?.role === "user" && typeof carrier.content === "string");
          const changed = { ...carrier, content: `${carrier.content} rewritten` };
          return internals.streamAnthropic(
            model,
            {
              ...context,
              messages: context.messages.map((message) =>
                message === carrier ? changed : message,
              ),
            },
            options,
          );
        },
      });
    }
    const stdout = vi.spyOn(process.stdout, "write").mockReturnValue(true);
    const run = import("../../scripts/e2e/anthropic-cache-live.mts");
    if (rewritten) {
      await expect(run).rejects.toThrow(/prefix changed segment=history\[1\]/);
    } else {
      await run;
      expect(stdout.mock.calls.map(([chunk]) => String(chunk)).join("")).toContain(
        "Prompt cache regression passed (mock, 8 requests).",
      );
    }
  },
);

it("rejects a retained breakpoint on the 2026.11.34 transient carrier", async () => {
  vi.resetModules();
  process.argv = [
    process.execPath,
    "anthropic-cache-live.mts",
    "--mock",
    "--provider",
    "anthropic",
  ];
  vi.doMock(import("../../package.json"), async (importOriginal) => {
    const actual = await importOriginal();
    return { ...actual, default: { ...actual.default, version: "2026.11.34" } };
  });
  try {
    // The current transport caches the carrier. It must not pass as the legacy transport.
    await expect(import("../../scripts/e2e/anthropic-cache-live.mts")).rejects.toThrow(
      /breakpoint must end immediately before transient runtime context/,
    );
  } finally {
    vi.doUnmock("../../package.json");
  }
});

it.each([401, 429, 200, undefined])(
  "reports only the HTTP status for a failed cache probe (%s)",
  async (status) => {
    vi.resetModules();
    process.argv = [process.execPath, "anthropic-cache-live.mts", "--provider", "openrouter"];
    vi.stubEnv("OPENROUTER_API_KEY", "synthetic-private-key");
    const fetchMock = vi.fn(async () => {
      if (status === undefined) {
        throw new TypeError("synthetic-private-network-error");
      }
      return Response.json(
        { error: { code: 429, message: "synthetic-private-error-body" } },
        { status, headers: { "x-private-header": "synthetic-private-header" } },
      );
    });
    vi.stubGlobal("fetch", fetchMock);
    const stdout = vi.spyOn(process.stdout, "write").mockReturnValue(true);

    let failure: unknown;
    try {
      await import("../../scripts/e2e/anthropic-cache-live.mts");
    } catch (error) {
      failure = error;
    }

    expect(fetchMock).toHaveBeenCalledOnce();
    expect(failure).toBeInstanceOf(Error);
    const output = [String(failure), ...stdout.mock.calls.map(([chunk]) => String(chunk))].join(
      "\n",
    );
    expect(output).toContain(
      `openrouter/initial: provider request failed (error, HTTP ${status ?? "unobserved"})`,
    );
    expect(output).not.toContain("synthetic-private");
  },
);
