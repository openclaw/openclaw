import { createServer } from "node:http";
import path from "node:path";
import { performance } from "node:perf_hooks";
import { afterEach, expect, it, vi } from "vitest";
import { useAutoCleanupTempDirTracker } from "../../test/helpers/temp-dir.js";
import { withLoopbackTestServer } from "../commands/loopback-server.test-support.js";
import { drainGlobalSingletonLifecycleState } from "../shared/global-singleton.js";
import { executeGitCommandBytes, gitNullConfigPath } from "./git-exec.js";
import { traceStarts } from "./git-worker-lifecycle.test-support.js";

const tempDirs = useAutoCleanupTempDirTracker(afterEach);

afterEach(async () => {
  vi.restoreAllMocks();
  await drainGlobalSingletonLifecycleState();
});

it.each(["deadline", "cancellation"] as const)(
  "does not launch another real Git process after retry admission exhausts the %s",
  async (ending) => {
    const root = tempDirs.make("openclaw-git-retry-admission-");
    const trace = path.join(root, "git-trace.jsonl");
    const abort = new AbortController();
    const now = performance.now.bind(performance);
    let elapsed = 0;
    let starts = 0;
    let requests = 0;
    // Keep the real clock moving for process cleanup; advance only the retry
    // deadline after the first Git process has settled and admission resumes.
    vi.spyOn(performance, "now").mockImplementation(() => now() + elapsed);
    await withLoopbackTestServer(
      createServer((_request, response) => {
        requests++;
        response.writeHead(500);
        response.end("temporary fixture failure");
      }),
      async (port) => {
        const result = await executeGitCommandBytes(
          root,
          ["ls-remote", `http://127.0.0.1:${port}/repo.git`],
          {
            timeoutMs: 60_000,
            signal: abort.signal,
            env: {
              GIT_CONFIG_NOSYSTEM: "1",
              GIT_CONFIG_GLOBAL: gitNullConfigPath(),
              GIT_TERMINAL_PROMPT: "0",
              GIT_TRACE2_EVENT: trace,
              LC_ALL: "C",
              http_proxy: "",
              https_proxy: "",
              HTTP_PROXY: "",
              HTTPS_PROXY: "",
              ALL_PROXY: "",
              all_proxy: "",
            },
            startRun: async <T>(start: () => T): Promise<Awaited<T>> => {
              if (++starts === 2) {
                // Reading the real trace also makes this an asynchronous starter.
                expect(await traceStarts(trace, "ls-remote")).toHaveLength(1);
                if (ending === "deadline") {
                  elapsed = 60_001;
                } else {
                  abort.abort();
                }
              }
              return await start();
            },
          },
        );
        expect(starts).toBe(2);
        expect(requests).toBeGreaterThan(0);
        expect(await traceStarts(trace, "ls-remote")).toHaveLength(1);
        expect(result.stderr.toString()).toContain("500");
        if (ending === "cancellation") {
          expect(result).toMatchObject({ code: null, termination: "signal" });
        } else {
          expect(result.termination).toBe("exit");
          expect(result.code).not.toBe(0);
        }
      },
    );
  },
);
