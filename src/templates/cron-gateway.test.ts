import { expect, it, vi } from "vitest";
import { createTemplateCronGateway } from "./cron-gateway.js";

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
