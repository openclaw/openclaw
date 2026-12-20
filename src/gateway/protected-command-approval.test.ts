import { spawn } from "node:child_process";
import { once } from "node:events";
import { describe, expect, it, vi } from "vitest";
import { createTestApprovalFixture } from "./exec-approval-manager.test-support.js";
import { createGatewayProtectedCommandGate } from "./protected-command-approval.js";

describe("protected stdin with the Gateway approval manager", () => {
  const scenarios = [
    "pending",
    "denied",
    "expired",
    "wrong binding",
    "wrong record",
    "already consumed",
    "approved",
  ];
  it.for(scenarios)("%s", async (scenario, test) => {
    const fixture = createTestApprovalFixture(test);
    await fixture.run(async () => {
      const { manager } = fixture;
      const approved = {
        approvalId: "synthetic-approval",
        requesterId: "synthetic-requester",
        hostId: "gateway",
        executable: process.execPath,
        argv: [
          "-e",
          'process.exit(require("node:fs").readFileSync(0, "utf8") === "fixture\\n" ? 0 : 1)',
        ],
        cwd: process.cwd(),
      };
      const record = manager.create(
        {
          command: JSON.stringify([approved.executable, ...approved.argv]),
          commandArgv: [approved.executable, ...approved.argv],
          resolvedPath: approved.executable,
          cwd: approved.cwd,
          host: "gateway",
          warningText: "One synthetic credential will be delivered over stdin.",
          allowedDecisions: ["allow-once", "deny"],
        },
        60_000,
        approved.approvalId,
      );
      record.requestedByProfileId = approved.requesterId;
      await manager.register(record, 60_000);
      if (scenario !== "pending") {
        const verdict = scenario === "denied" ? "deny" : "allow-once";
        expect(
          (await manager.resolveDetailed(record.id, verdict, { kind: "device", id: "test" }))
            .outcome,
        ).toBe("resolved");
      }
      if (scenario === "already consumed") {
        expect(await manager.consumeAllowOnce(record.id, "another-consumer")).toBe(true);
      }
      let exit: Promise<unknown[]> | undefined;
      const openApprovedStdin = vi.fn((binding: typeof approved) => {
        const child = spawn(binding.executable, binding.argv, {
          cwd: binding.cwd,
          stdio: ["pipe", "ignore", "ignore"],
        });
        exit = once(child, "exit");
        return child.stdin;
      });
      const gate = createGatewayProtectedCommandGate({
        manager,
        approved: scenario === "wrong record" ? { ...approved, argv: ["--version"] } : approved,
        assertCurrent: () => test.signal.throwIfAborted(),
        openApprovedStdin: (binding) => openApprovedStdin({ ...binding, argv: [...binding.argv] }),
      });
      expect(gate).not.toBeNull();
      if (!gate) {
        throw new Error("missing test gate");
      }
      const clock =
        scenario === "expired"
          ? vi.spyOn(Date, "now").mockReturnValue(record.expiresAtMs)
          : undefined;
      try {
        const submitted =
          scenario === "wrong binding"
            ? { ...approved, requesterId: "other" }
            : scenario === "wrong record"
              ? { ...approved, argv: ["--version"] }
              : approved;
        const results = await Promise.all([
          gate.submit(submitted, Buffer.from("fixture")),
          gate.submit(submitted, Buffer.from("fixture")),
        ]);
        if (scenario === "approved") {
          expect(results).toEqual(["written", "denied"]);
          expect(openApprovedStdin).toHaveBeenCalledExactlyOnceWith(approved);
          expect(await exit).toEqual([0, null]);
        } else {
          expect(results).toEqual(["denied", "denied"]);
          expect(openApprovedStdin).not.toHaveBeenCalled();
        }
      } finally {
        clock?.mockRestore();
      }
    });
  });
});
