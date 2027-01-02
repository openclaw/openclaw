import { expect, it, vi } from "vitest";
import {
  agentTurnCronParams,
  createCronJob,
  setCronValidationTestRegistry,
  telegramSlackConfig,
} from "../gateway/server-methods/cron.validation.test-support.js";
import { resetPluginRuntimeStateForTest } from "../plugins/runtime.js";
import { createTemplateCronGateway } from "./cron-gateway.js";

it.each([true, false])(
  "validates captured template failure conversations (captured=%s)",
  async (captured) => {
    setCronValidationTestRegistry();
    const sourceConversation = {
      sessionKey: "agent:main:conversation",
      sessionId: "creating-session",
    };
    const cron = {
      add: vi.fn().mockResolvedValue(createCronJob()),
      getDefaultAgentId: () => "main",
      readJob: vi.fn(),
      updateWithPrecondition: vi.fn(),
      remove: vi.fn(),
      writeScratch: vi.fn(),
    };
    const gateway = createTemplateCronGateway(
      cron,
      telegramSlackConfig,
      () => {},
      async () => (captured ? { sourceConversation } : {}),
    );
    try {
      const added = gateway.add(
        agentTurnCronParams({
          delivery: { mode: "none", failureDestination: { mode: "announce" } },
        }),
        undefined,
      );
      if (captured) {
        await expect(added).resolves.toMatchObject({ id: "cron-1" });
        expect(cron.add).toHaveBeenCalledWith(
          expect.not.objectContaining({ sourceConversation: expect.anything() }),
          expect.objectContaining({ sourceConversation }),
        );
      } else {
        await expect(added).rejects.toThrow("delivery.failureDestination.channel");
        expect(cron.add).not.toHaveBeenCalled();
      }
    } finally {
      resetPluginRuntimeStateForTest();
    }
  },
);

it.each([true, false])(
  "releases the creator's access after scheduling (saved=%s)",
  async (saved) => {
    const release = vi.fn();
    const add = vi.fn(async () => {
      expect(release).not.toHaveBeenCalled();
      if (!saved) {
        throw new Error("not saved");
      }
      return { id: "job" };
    });
    const gateway = createTemplateCronGateway(
      { add, getDefaultAgentId: () => "main" } as never,
      () => ({}),
      () => {},
      async () => ({ release }),
    );
    const added = gateway.add(
      {
        name: "Weekly review",
        declarationKey: "template:watcher:weekly",
        enabled: true,
        schedule: { kind: "every", everyMs: 3_600_000 },
        sessionTarget: "isolated",
        wakeMode: "now",
        payload: { kind: "agentTurn", message: "Review the week." },
        delivery: { mode: "none" },
      },
      undefined,
    );
    await (saved
      ? expect(added).resolves.toEqual({ id: "job" })
      : expect(added).rejects.toThrow("not saved"));
    expect(add).toHaveBeenCalledOnce();
    expect(release).toHaveBeenCalledOnce();
  },
);
