import { afterEach, describe, expect, it, vi } from "vitest";
import { threadStartResult } from "./codex-app-server.test-fixtures.js";
import { createClientHarness } from "./test-support.js";
import {
  createThreadRequestAppServerOptions,
  createThreadRequestAttemptParams,
} from "./thread-lifecycle.test-fixtures.js";
import {
  assertAdoptedCodexThreadResumeAllowed,
  assertReviewedThread,
  fingerprintCodexThreadPolicy,
  refreshCodexThreadPolicy,
} from "./thread-policy.js";
import { buildThreadResumeParams, buildThreadStartParams } from "./thread-requests.js";

describe("native thread policy refresh", () => {
  it.each([
    {
      policy: "shared runtime policy",
      refreshable: "Current skills and persona",
      managedCollaboration: false,
    },
    { policy: "", refreshable: undefined, managedCollaboration: false },
    {
      policy: "shared runtime policy",
      refreshable: undefined,
      nativeBase: true,
      managedCollaboration: false,
    },
    { policy: "current managed policy", refreshable: undefined, managedCollaboration: true },
  ])(
    "delimits the complete native carrier on creation and refresh ($policy)",
    async ({ policy, refreshable, managedCollaboration, ...scenario }) => {
      const params = createThreadRequestAttemptParams({ provider: "openai" });
      const options = {
        appServer: createThreadRequestAppServerOptions(),
        preserveNativeCollaboration: !managedCollaboration,
        developerInstructions: policy,
        refreshableInstructions: refreshable,
        config:
          "nativeBase" in scenario ? { instructions: "Independent operator policy" } : undefined,
      };
      const start = await buildThreadStartParams(params, {
        ...options,
        cwd: "/repo",
        dynamicTools: [],
      });
      const resume = await buildThreadResumeParams(params, { ...options, threadId: "root" });
      const expected = `<thread_policy>\n${[policy, refreshable].filter(Boolean).join("\n\n")}\n</thread_policy>`;
      if ("nativeBase" in scenario) {
        expect(start.baseInstructions).toBeUndefined();
        expect(start.developerInstructions).toMatch(/^<thread_policy>\nYou are/);
        expect(start.developerInstructions).not.toContain("Independent operator policy");
        expect(start.developerInstructions?.match(/<thread_policy>/g)).toHaveLength(1);
        expect(start.developerInstructions).toMatch(/shared runtime policy\n<\/thread_policy>$/);
      } else if (managedCollaboration) {
        expect(start.developerInstructions).toMatch(
          /^<thread_policy>\ncurrent managed policy\n\n<collaboration_mode>\n/,
        );
        expect(start.developerInstructions).toMatch(/<\/collaboration_mode>\n<\/thread_policy>$/);
      } else {
        expect(start.developerInstructions).toBe(expected);
      }
      expect(resume.developerInstructions).toBe(start.developerInstructions);
      const h = createClientHarness();
      try {
        const update = refreshCodexThreadPolicy({
          client: h.client,
          threadId: "root",
          developerInstructions: resume.developerInstructions,
          managedCollaboration,
          timeoutMs: 1_000,
          assertCurrent: () => {},
        });
        const request = JSON.parse(await h.waitForWrite(0));
        h.send({ id: request.id, result: {} });
        await update;
        expect(request.method).toBe("thread/inject_items");
        const text = request.params.items[0].content[0].text;
        expect(text).toContain("legacy unframed OpenClaw generic policy");
        expect(text).toContain("Omitted rules are withdrawn; an empty block withdraws that policy");
        expect(text).toContain(
          "Independent native, project and current-request instructions retain authority",
        );
        expect(text).toContain("Preserve history and unfinished user requests");
        expect(text.endsWith(resume.developerInstructions)).toBe(true);
        expect(text.includes("All earlier collaboration-mode instructions are withdrawn")).toBe(
          managedCollaboration,
        );
      } finally {
        await h.client.closeAndWait();
      }
    },
  );
});

describe("adopted thread restart wait", () => {
  afterEach(() => {
    vi.useRealTimers();
  });

  it("refuses a restart input when the earlier turn is still active after the wait", async () => {
    vi.useFakeTimers({ toFake: ["Date", "setTimeout", "clearTimeout"] });
    const h = createClientHarness();
    const params = createThreadRequestAttemptParams({ provider: "openai" });
    params.inputProvenance = { kind: "internal_system", sourceTool: "restart" };
    const spans: string[] = [];
    const activeThread = {
      thread: { ...threadStartResult("root", "/repo").thread, status: { type: "active" } },
    };
    try {
      const waiting = assertAdoptedCodexThreadResumeAllowed(
        { client: h.client, params },
        "root",
        {
          lifecycleTiming: {
            measure: async (label, run) => {
              spans.push(label);
              return await run();
            },
          },
          throwIfAborted: () => {},
        },
        () => {},
      );
      void waiting.catch(() => {});
      const first = JSON.parse(await h.waitForWrite(0));
      expect(first.method).toBe("thread/read");
      h.send({ id: first.id, result: activeThread });
      await new Promise<void>((resolve) => {
        setImmediate(resolve);
      });
      await vi.advanceTimersByTimeAsync(1_000);
      const second = JSON.parse(await h.waitForWrite(1));
      expect(second.method).toBe("thread/read");
      vi.setSystemTime(Date.now() + 120_000);
      h.send({ id: second.id, result: activeThread });
      await expect(waiting).rejects.toMatchObject({
        name: "CodexAdoptedThreadActiveError",
        message: expect.stringContaining("still active after the restart wait"),
        userMessage: expect.stringContaining("That work is still running"),
      });
      expect(h.writes).toHaveLength(2);
      // The whole wait is one lifecycle stage, not one per read.
      expect(spans).toEqual(["thread-read-adoption-status"]);
    } finally {
      await h.client.closeAndWait();
    }
  });
});

describe("provider review thread", () => {
  const acknowledgment = (nativeThreadId: string) =>
    ({ read: () => ({ phase: "pending", review: { nativeThreadId } }) }) as never;

  it("continues only on the reviewed native thread", () => {
    const binding = { threadId: "reviewed-thread" };
    expect(assertReviewedThread(acknowledgment("reviewed-thread"), binding)).toBe(binding);
    expect(assertReviewedThread(undefined, binding)).toBe(binding);
    // A replaced or missing binding cannot reach the reviewed turn; only a fresh lifecycle can.
    for (const replaced of [{ threadId: "replacement-thread" }, undefined]) {
      expect(() => assertReviewedThread(acknowledgment("reviewed-thread"), replaced)).toThrow(
        "This chat's Codex thread isn't the one the provider reviewed. Reset the chat (Reset chat in the review dialog, or /reset in a chat channel).",
      );
    }
  });
});

describe("fingerprintCodexThreadPolicy", () => {
  it("treats a withdrawn policy or a collaboration change as a new policy", () => {
    const held = fingerprintCodexThreadPolicy({
      developerInstructions: "policy A",
      managedCollaboration: true,
    });
    expect(
      fingerprintCodexThreadPolicy({
        developerInstructions: "policy A",
        managedCollaboration: true,
      }),
    ).toBe(held);
    for (const changed of [
      { developerInstructions: "", managedCollaboration: true },
      { developerInstructions: undefined, managedCollaboration: true },
      { developerInstructions: "policy B", managedCollaboration: true },
      { developerInstructions: "policy A", managedCollaboration: false },
    ]) {
      expect(fingerprintCodexThreadPolicy(changed)).not.toBe(held);
    }
  });
});
