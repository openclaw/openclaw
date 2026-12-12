import fs from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { createAgentRegistry } from "acpx/agent-registry";
import { expect, it } from "vitest";
import type { AcpTurnApprovals } from "./permission-approval.js";
import {
  fixtureSession,
  runPrompt,
  withProcessRuntime,
  type RuntimeHandle,
} from "./runtime-process.test-support.js";
import type { AcpxRuntime } from "./runtime.js";

const peer = fileURLToPath(
  new URL("../../../test/fixtures/acp/approval-effect-agent.mjs", import.meta.url),
);
const approve = async () => ({ outcome: "allow_once" as const });
type AcpRuntimeApprovalRequest = Parameters<AcpTurnApprovals["request"]>[0];
type AcpRuntimeApprovalOutcome = Awaited<ReturnType<AcpTurnApprovals["request"]>>;

it("isolates native delegated writes from classic ACP policy without retaining turn approval", () =>
  withProcessRuntime(
    "acpx-native-permissions",
    async ({ state, runtime }) => {
      const nativeCwd = state.path("native");
      const classicCwd = state.path("classic");
      await Promise.all([nativeCwd, classicCwd].map((dir) => fs.mkdir(dir)));
      const nativeTarget = {
        ...fixtureSession("native"),
        agentId: "main",
        cwd: nativeCwd,
        bridgeSession: { agentId: "main", sessionKey: "native-chat", native: true },
      };
      const prompt = async (handle: RuntimeHandle, requestId: string, approved = false) => {
        const turn = await runPrompt(runtime, {
          handle,
          text: requestId,
          mode: "prompt",
          requestId,
          ...(approved ? { onPermissionRequest: approve } : {}),
        });
        return turn.result.status;
      };
      const effectPath = (cwd: string) => path.join(cwd, "native-effect.txt");
      const expectEffect = async () =>
        expect(await fs.readFile(effectPath(nativeCwd), "utf8")).toBe("approved native effect");
      const expectNoEffect = async (cwd: string) =>
        expect(fs.readFile(effectPath(cwd))).rejects.toMatchObject({ code: "ENOENT" });
      let native = await runtime.ensureSession(nativeTarget);
      const classic = await runtime.ensureSession({
        ...fixtureSession("classic"),
        agentId: "main",
        cwd: classicCwd,
      });
      const results = await Promise.all([
        prompt(native, "native-allowed", true),
        prompt(classic, "classic-allowed"),
      ]);
      expect(results).toEqual(["completed", "failed"]);
      await expectEffect();
      await expectNoEffect(classicCwd);

      await expect(
        runtime.ensureSession({ ...nativeTarget, bridgeSession: undefined }),
      ).rejects.toThrow("tool ownership changed");

      for (const transition of ["retained", "reconnected", "reset"]) {
        if (transition === "reconnected") {
          await runtime.close({ handle: native, reason: "reconnect native client" });
          native = await runtime.ensureSession(nativeTarget);
        } else if (transition === "reset") {
          await runtime.prepareFreshSession({ handle: native });
          native = await runtime.ensureSession(nativeTarget);
        }
        await fs.unlink(effectPath(nativeCwd));
        await expect(prompt(native, `native-unowned-${transition}`)).resolves.toBe("completed");
        await expectNoEffect(nativeCwd);
        await expect(prompt(native, `native-reapproved-${transition}`, true)).resolves.toBe(
          "completed",
        );
        await expectEffect();
      }
    },
    {
      script: peer,
      permissionMode: "approve-reads",
      nonInteractivePermissions: "fail",
      onPermissionRequest: approve,
    },
  ));

it("routes classic ACP permission requests through the turn host without widening the grant", () =>
  withProcessRuntime(
    "acpx-classic-approvals",
    async ({ state, runtime, directory, create }) => {
      const cwd = state.path("classic");
      await fs.mkdir(cwd);
      const effectPath = path.join(cwd, "native-effect.txt");
      const requests: AcpRuntimeApprovalRequest[] = [];
      const prompt = async (
        target: AcpxRuntime,
        requestId: string,
        outcome: AcpRuntimeApprovalOutcome,
      ) => {
        const handle = await target.ensureSession({
          ...fixtureSession(requestId),
          agentId: "main",
          cwd,
        });
        const turn = await runPrompt(target, {
          handle,
          text: requestId,
          mode: "prompt",
          requestId,
          host: {
            approvals: {
              request: async (request) => {
                requests.push(request);
                return outcome;
              },
            },
          },
        });
        const answer = JSON.parse(
          await fs.readFile(path.join(directory, "permission-result.json"), "utf8"),
        );
        return { status: turn.result.status, answer: answer.outcome };
      };
      const expectNoEffect = () =>
        expect(fs.readFile(effectPath)).rejects.toMatchObject({ code: "ENOENT" });

      await expect(prompt(runtime, "denied", { decision: "deny" })).resolves.toEqual({
        status: "completed",
        answer: { outcome: "selected", optionId: "deny" },
      });
      await expectNoEffect();
      await expect(
        prompt(runtime, "no-route", { decision: null, reason: "no-route" }),
      ).resolves.toMatchObject({ status: "failed" });
      await expectNoEffect();

      const rejectAlwaysOnly = create({
        agentRegistry: createAgentRegistry({
          overrides: {
            fixture: [process.execPath, peer, directory, "--agent-writes", "--reject-always-only"],
          },
        }),
      });
      await expect(
        prompt(rejectAlwaysOnly, "deny-without-reject-once", { decision: "deny" }),
      ).resolves.toEqual({ status: "completed", answer: { outcome: "cancelled" } });
      await expectNoEffect();

      const warnedRead = create({
        agentRegistry: createAgentRegistry({
          overrides: {
            fixture: [process.execPath, peer, directory, "--agent-writes", "--warned-read"],
          },
        }),
      });
      await expect(prompt(warnedRead, "warned-read", { decision: "deny" })).resolves.toEqual({
        status: "completed",
        answer: { outcome: "selected", optionId: "deny" },
      });
      await expectNoEffect();
      expect(requests.pop()).toMatchObject({
        toolName: "read",
        warning: "Reads outside the workspace",
      });

      await expect(prompt(runtime, "allowed", { decision: "allow" })).resolves.toEqual({
        status: "completed",
        answer: { outcome: "selected", optionId: "allow" },
      });
      expect(await fs.readFile(effectPath, "utf8")).toBe("approved native effect");
      expect(requests).toEqual(
        Array.from({ length: 4 }, () =>
          expect.objectContaining({
            title: "ACP agent permission request",
            description: "Write the approved native effect",
            toolName: "edit",
            toolCallId: "native-write",
            canAllow: true,
          }),
        ),
      );
    },
    {
      script: peer,
      args: ["--agent-writes"],
      permissionMode: "approve-reads",
      nonInteractivePermissions: "fail",
    },
  ));
