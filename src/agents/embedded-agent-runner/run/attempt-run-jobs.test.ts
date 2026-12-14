import { afterEach, expect, it } from "vitest";
import { addSession, appendOutput, markExited } from "../../bash-process-registry.js";
import { createProcessSessionFixture } from "../../bash-process-registry.test-helpers.js";
import { resetProcessRegistryForTests } from "../../bash-process-registry.test-support.js";
import { resolveLiveToolResultMaxChars } from "../../tool-result-limits.js";
import { deliverRunJobResults } from "./attempt-run-jobs.js";

const scopeKey = "agent:main:noisy-jobs";

afterEach(() => resetProcessRegistryForTests());

it("fits every finished job into one tool-result budget and keeps each tail and exit status", async () => {
  for (const index of [1, 2, 3, 4]) {
    const job = createProcessSessionFixture({
      id: `noisy-${index}`,
      backgrounded: true,
      maxOutputChars: 40_000,
      pendingMaxOutputChars: 40_000,
    });
    Object.assign(job, { scopeKey, runWaitsForExit: true });
    addSession(job);
    appendOutput(job, "stdout", `${"x".repeat(29_000)}\nLAST_LINE_${index}\n`);
    markExited(job, index, null, "failed");
  }
  const sent: string[] = [];
  const contextWindowTokens = 128_000;
  await expect(
    deliverRunJobResults({
      scopeKey,
      signal: new AbortController().signal,
      watchdogAttempt: undefined,
      contextWindowTokens,
      send: async ({ content }) => {
        sent.push(content);
      },
    }),
  ).resolves.toBe(true);
  const [content] = sent;
  expect(content.length).toBeLessThanOrEqual(
    resolveLiveToolResultMaxChars({ contextWindowTokens }) + 200,
  );
  for (const index of [1, 2, 3, 4]) {
    expect(content).toContain(`LAST_LINE_${index}`);
    expect(content).toContain(`process log noisy-${index} has the rest`);
    expect(content).toMatch(
      new RegExp(`noisy-${index}[\\s\\S]*?Process exited with code ${index}\\.`),
    );
  }
});
