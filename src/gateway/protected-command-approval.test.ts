import { spawn } from "node:child_process";
import { describe, expect, it, vi } from "vitest";
import { PROTECTED_COMMAND_SUBMIT_METHOD } from "../../packages/gateway-protocol/src/protected-command-input.js";
import { getProcessSupervisor } from "../process/supervisor/index.js";
import { createTestApprovalFixture } from "./exec-approval-manager.test-support.js";
import { createGatewayProtectedCommandGate } from "./protected-command-approval.js";
import { offerProtectedCommandInput } from "./protected-command-offer.js";
import { createProtectedCommandSubmissions } from "./protected-command-submission.js";
import { createDirectChatContext } from "./server-chat.agent-events.test-helpers.js";
import { createClient } from "./server-methods/approval.handlers.test-support.js";
import { createProtectedCommandInputHandler } from "./server-methods/protected-command-input.js";

describe("protected stdin with the Gateway approval manager", () => {
  const scenarios = [
    "pending",
    "denied",
    "expired",
    "wrong binding",
    "wrong record",
    "already consumed",
    "cancelled prompt",
    "revoked submitter",
    ...(process.platform === "win32" ? [] : ["approved"]),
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
          `const fs = require("node:fs");
             const value = fs.readFileSync(0, "utf8");
             process.stdout.write(value);
             process.stderr.write(value);
             process.exitCode = value === "fixture\\n" &&
               fs.fstatSync(1).isCharacterDevice() && fs.fstatSync(2).isCharacterDevice() ? 0 : 1;`,
        ],
        cwd: process.cwd(),
      };
      const { record, claim } = manager.createProtectedStdinApproval(
        {
          command: JSON.stringify([approved.executable, ...approved.argv]),
          commandArgv: [approved.executable, ...approved.argv],
          resolvedPath: approved.executable,
          cwd: approved.cwd,
          host: "gateway",
        },
        60_000,
        approved.approvalId,
      );
      record.requestedByProfileId = approved.requesterId;
      await manager.register(record, 60_000);
      if (scenario === "approved") {
        await expect(manager.resolveAutoReview(record.id)).rejects.toThrow(
          "Protected stdin requires an explicit, single-use approval.",
        );
        await expect(manager.resolve(record.id, "allow-always")).rejects.toThrow(
          "Protected stdin requires an explicit, single-use approval.",
        );
      }
      if (scenario !== "pending") {
        const verdict = scenario === "denied" ? "deny" : "allow-once";
        expect(
          (await manager.resolveDetailed(record.id, verdict, { kind: "device", id: "test" }))
            .outcome,
        ).toBe("resolved");
      }
      if (scenario === "already consumed") {
        expect(await manager.consumeAllowOnce(record.id, "prior-protected-consumer", claim)).toBe(
          true,
        );
      }
      if (scenario === "approved") {
        expect(await manager.consumeAllowOnce(record.id)).toBe(false);
        expect(
          await manager.consumeAllowOnce(
            record.id,
            "wrong-claim",
            Symbol("unrelated approval claim"),
          ),
        ).toBe(false);
      }
      const openApprovedStdin = vi.fn((binding: typeof approved) => {
        const child = spawn(binding.executable, binding.argv, {
          cwd: binding.cwd,
          stdio: ["pipe", "ignore", "ignore"],
        });
        return child.stdin;
      });
      if (scenario === "approved") {
        const ordinary = manager.create(record.request, 60_000, "ordinary-approval");
        ordinary.requestedByProfileId = approved.requesterId;
        await manager.register(ordinary, 60_000);
        expect(
          createGatewayProtectedCommandGate({
            manager,
            claim,
            approved: { ...approved, approvalId: ordinary.id },
            assertCurrent: () => test.signal.throwIfAborted(),
            openApprovedStdin: (binding) =>
              openApprovedStdin({ ...binding, argv: [...binding.argv] }),
          }),
        ).toBeNull();
      }
      const gate = createGatewayProtectedCommandGate({
        manager,
        claim,
        approved: scenario === "wrong record" ? { ...approved, argv: ["--version"] } : approved,
        assertCurrent: () => test.signal.throwIfAborted(),
        openApprovedStdin: (binding) => openApprovedStdin({ ...binding, argv: [...binding.argv] }),
      });
      expect(gate).not.toBeNull();
      if (!gate) {
        throw new Error("missing test gate");
      }
      const submissions = createProtectedCommandSubmissions();
      const binding = scenario === "wrong record" ? { ...approved, argv: ["--version"] } : approved;
      const send = vi.fn(async (_message: string) => {});
      const prompt =
        scenario === "approved"
          ? await offerProtectedCommandInput({
              manager,
              claim,
              approved,
              assertCurrent: () => test.signal.throwIfAborted(),
              cfg: { gateway: { publicOrigin: "https://gateway.example" } },
              submissions,
              send,
            })
          : submissions.issue({ gate, binding, expiresAtMs: record.expiresAtMs });
      if (!prompt) {
        throw new Error("missing protected input prompt");
      }
      if (scenario === "cancelled prompt") {
        prompt.cancel();
      }
      const spawnProtected =
        scenario === "approved" ? vi.spyOn(getProcessSupervisor(), "spawn") : undefined;
      const clock =
        scenario === "expired"
          ? vi.spyOn(Date, "now").mockReturnValue(record.expiresAtMs)
          : undefined;
      try {
        const profileId = scenario === "wrong binding" ? "other" : approved.requesterId;
        const assertCurrent = vi.fn();
        if (scenario === "revoked submitter") {
          assertCurrent
            .mockImplementationOnce(() => {})
            .mockImplementationOnce(() => {})
            .mockImplementationOnce(() => {
              throw new Error("synthetic revocation");
            });
        }
        const submitter = { profileId, assertCurrent };
        if (scenario === "approved") {
          const foreignInput = Buffer.from("fixture");
          expect(
            await submissions.submit(prompt.id, { ...submitter, profileId: "other" }, foreignInput),
          ).toBe("denied");
          expect(foreignInput.every((byte) => byte === 0)).toBe(true);
          const invalidInput = Buffer.from("fixture\n");
          expect(await submissions.submit(prompt.id, submitter, invalidInput)).toBe("invalid");
          expect(invalidInput.every((byte) => byte === 0)).toBe(true);
          expect(openApprovedStdin).not.toHaveBeenCalled();
        }
        const inputs = [Buffer.from("fixture"), Buffer.from("fixture")];
        const throughForm = async (profile: string, value: string, signal = test.signal) => {
          const respond = vi.fn();
          const handler = createProtectedCommandInputHandler(submissions);
          const client = {
            ...createClient({ connId: profile, deviceId: profile, scopes: ["operator.questions"] }),
            authenticatedUserProfile: {
              profileId: profile,
              displayName: null,
              hasAvatar: false,
              updatedAt: 0,
            },
          };
          await handler({
            req: { type: "req", id: "test", method: PROTECTED_COMMAND_SUBMIT_METHOD },
            params: { id: prompt.id, value },
            context: createDirectChatContext(),
            client,
            signal,
            respond,
            isWebchatConnect: () => true,
          });
          expect(respond).toHaveBeenCalledTimes(1);
          return respond.mock.calls[0]?.[1]?.status;
        };
        let results;
        if (scenario === "approved") {
          vi.spyOn(Date, "now").mockReturnValue(record.resolvedAtMs! + 16_000);
          expect(send).toHaveBeenCalledExactlyOnceWith(
            `Enter the one-time command value in OpenClaw: <https://gateway.example/ask/${prompt.id}>. Do not reply with the value.`,
          );
          expect(await throughForm("other", "fixture")).toBe("denied");
          expect(await throughForm(profileId, "fixture", AbortSignal.abort())).toBe("denied");
          expect(spawnProtected).not.toHaveBeenCalled();
          results = await Promise.all([
            throughForm(profileId, "fixture"),
            throughForm(profileId, "fixture"),
          ]);
        } else {
          results = await Promise.all(
            inputs.map((input) => submissions.submit(prompt.id, submitter, input)),
          );
          expect(inputs.every((input) => input.every((byte) => byte === 0))).toBe(true);
        }
        if (scenario === "approved") {
          expect(results).toEqual(["written", "denied"]);
          expect(spawnProtected).toHaveBeenCalledTimes(1);
          const run = await spawnProtected?.mock.results[0]?.value;
          expect(await run?.wait()).toMatchObject({ exitCode: 0, stdout: "", stderr: "" });
        } else {
          expect(results).toEqual(["denied", "denied"]);
          expect(openApprovedStdin).not.toHaveBeenCalled();
        }
      } finally {
        spawnProtected?.mockRestore();
        clock?.mockRestore();
        if (scenario === "approved") {
          vi.mocked(Date.now).mockRestore();
        }
        submissions.close();
      }
    });
  });
});
