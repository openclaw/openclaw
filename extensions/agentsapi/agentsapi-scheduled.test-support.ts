import type { AgentHarnessAttemptParamsV2 } from "openclaw/plugin-sdk/agent-harness-runtime";
import { expect, it } from "vitest";
import { withPersistenceFixture } from "./agentsapi-persistence-fixture.test-support.js";

export function registerScheduledPreflightTests() {
  it.each([
    { trigger: "cron", toolsAllow: [] },
    { trigger: "event", toolsAllow: ["message"] },
    { trigger: "cron", toolsAllow: ["*"], pluginHarnessToolPolicyRestricted: true },
  ] satisfies Partial<AgentHarnessAttemptParamsV2>[])(
    "explains automation recovery for $trigger with cap $toolsAllow",
    async (overrides) => {
      await withPersistenceFixture(
        "scheduled-fixture",
        async ({ params, harness, create, message }) => {
          await expect(
            harness.runAttempt({ ...params, jobId: "scheduled-fixture", ...overrides }),
          ).rejects.toMatchObject({
            scope: "harness",
            userMessage: expect.stringContaining("tool restrictions for this automation"),
          });
          expect(create).not.toHaveBeenCalled();
          expect(message).not.toHaveBeenCalled();
        },
      );
    },
  );

  it("refuses a Gateway execution target before touching a native session", async () => {
    await withPersistenceFixture(
      "scheduled-fixture",
      async ({ params, harness, create, message, session, run }) => {
        await run({
          jobId: "scheduled-fixture",
          toolsAllow: ["*"],
          scheduledToolPolicy: { version: 1, mode: "trusted" },
        });
        expect(create).toHaveBeenCalledOnce();
        create.mockClear();
        message.mockClear();
        session.mockClear();
        await expect(
          harness.runAttempt({
            ...params,
            jobId: "scheduled-fixture",
            toolsAllow: ["*"],
            scheduledToolPolicy: { version: 1, mode: "trusted", execTarget: { host: "gateway" } },
          }),
        ).rejects.toMatchObject({
          scope: "harness",
          message: expect.stringContaining("commands to run on the Gateway"),
        });
        expect(session).not.toHaveBeenCalled();
        expect(create).not.toHaveBeenCalled();
        expect(message).not.toHaveBeenCalled();
      },
    );
  });
}
