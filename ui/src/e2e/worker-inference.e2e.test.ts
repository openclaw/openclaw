import { expect, it } from "vitest";
import type { GatewayAgentRow } from "../api/types.ts";
import { nativeRuntime } from "../test-helpers/chat-model.ts";
import { modelSessionList } from "./chat-runtime-fixtures.test-support.ts";
import { tooltipTitleText } from "./control-ui-e2e-suite.test-support.ts";
import {
  controlUiSessionPath,
  createNewSessionPageE2eSuite,
  installMockGateway,
  LOCAL_GIT_WORKSPACE_RESPONSES,
  pollDisabled,
  waitForCommittedChatRoute,
} from "./new-session-page.test-support.ts";

const suite = createNewSessionPageE2eSuite();

suite.define(() => {
  it.each([false, true])(
    "refuses a worker-inference profile, then creates and follows up once the operator repairs it (required policy: %s)",
    (required) =>
      suite.withPage({ locale: "en-US", serviceWorkers: "block" }, async ({ page }) => {
        const sessionKey = "agent:main:worker-inference";
        const runtime = nativeRuntime("openclaw", "remote-exec") satisfies NonNullable<
          GatewayAgentRow["agentRuntime"]
        >;
        const refusal =
          "This cloud device runs models on the worker, which OpenClaw sessions no longer support. Ask an operator to switch it to Gateway inference, or choose another destination if one is available.";
        const workerProfile = {
          id: "studio-device",
          providerId: "device",
          executionModes: ["remote-exec"],
          inference: "worker",
        };
        const profile = {
          id: "studio-device",
          providerId: "device",
          executionModes: ["remote-exec"],
        };
        const placement = {
          state: "active",
          generation: 1,
          createdAtMs: 1,
          updatedAtMs: 1,
          stateChangedAtMs: 1,
          providerId: "device",
          profileId: "studio-device",
          environmentId: "worker:studio-device",
          activeOwnerEpoch: 1,
          workerBundleHash: "a".repeat(64),
          workspaceBaseManifestRef: "base-manifest",
          remoteWorkspaceDir: "/worker/workspace",
        };
        const gateway = await installMockGateway(page, {
          agentModel: "openai/gpt-4.1-mini",
          featureMethods: [
            "agent.wait",
            "chat.metadata",
            "chat.startup",
            "chat.send",
            "environments.list",
            "sessions.create",
            "sessions.describe",
            "sessions.reclaim",
            ...(required ? [] : ["sessions.dispatch"]),
          ],
          operatorScopes: required
            ? ["operator.read", "operator.write"]
            : ["operator.admin", "operator.read", "operator.write"],
          models: [
            {
              id: "gpt-4.1-mini",
              name: "GPT-4.1 mini",
              provider: "openai",
              available: true,
              agentRuntime: runtime,
            },
          ],
          workspace: "/workspace",
          workspaceGit: true,
          historyMessages: [],
          deferredMethods: [required ? "sessions.describe" : "sessions.dispatch"],
          methodResponses: {
            ...LOCAL_GIT_WORKSPACE_RESPONSES,
            "agents.list": {
              ...LOCAL_GIT_WORKSPACE_RESPONSES["agents.list"],
              agents: [
                {
                  id: "main",
                  name: "Assistant",
                  model: { primary: "openai/gpt-4.1-mini" },
                  agentRuntime: runtime,
                  workspace: "/workspace",
                  workspaceGit: true,
                },
              ],
              sessionPlacement: required ? { requiredProfile: workerProfile } : {},
            },
            "environments.list": {
              ...(required ? { requiredProfile: "studio-device" } : {}),
              environments: [],
              profiles: [workerProfile],
            },
            "sessions.create": { key: sessionKey, entry: { sessionId: "worker-session" } },
            "sessions.list": modelSessionList(
              {
                key: sessionKey,
                kind: "direct",
                updatedAt: 1,
                displayName: "Worker inference",
                model: "gpt-4.1-mini",
                modelProvider: "openai",
                agentRuntime: runtime,
                placement,
              },
              { model: "gpt-4.1-mini", modelProvider: "openai", contextTokens: 128000 },
            ),
            "sessions.describe": {
              session: { key: sessionKey, sessionId: "worker-session", placement },
            },
            "sessions.dispatch": { sessionId: "worker-session", placement },
            "chat.send": { runId: "worker-initial", status: "started" },
          },
        });
        const where = page.locator("#new-session-where-trigger");
        const transcript = page.locator(".chat-thread-inner");
        const start = page.getByRole("button", { name: "Start session", exact: true });
        const cloudOption = page.locator('[data-value="cloud:studio-device"]');
        await page.goto(suite.server.baseUrl + "new");
        if (required) {
          await page.getByText("Cloud device", { exact: true }).waitFor();
          await page.locator(".new-session-page__message").fill("Inspect the worker workspace");
          await pollDisabled(start).toBe(true);
        } else {
          await gateway.waitForRequest("environments.list");
          await where.click();
          await cloudOption.waitFor();
          await pollDisabled(cloudOption).toBe(true);
          await expect.poll(() => tooltipTitleText(cloudOption)).toContain(refusal);
          await page.keyboard.press("Escape");
        }
        expect(await gateway.getRequests("sessions.create")).toHaveLength(0);

        await gateway.setMethodResponse("environments.list", {
          ...(required ? { requiredProfile: "studio-device" } : {}),
          environments: [],
          profiles: [profile],
        });
        await gateway.setMethodResponse("agents.list", {
          ...LOCAL_GIT_WORKSPACE_RESPONSES["agents.list"],
          agents: [
            {
              id: "main",
              name: "Assistant",
              model: { primary: "openai/gpt-4.1-mini" },
              agentRuntime: runtime,
              workspace: "/workspace",
              workspaceGit: true,
            },
          ],
          sessionPlacement: required ? { requiredProfile: profile } : {},
        });
        await page.reload();
        if (required) {
          await expect
            .poll(() => page.locator("[data-required-placement]").textContent())
            .toContain("Device");
          expect(await where.count()).toBe(0);
          expect(await page.locator("#new-session-project-trigger").count()).toBe(0);
        } else {
          await gateway.waitForRequest("environments.list");
          await where.click();
          await cloudOption.click();
          await expect.poll(() => where.getAttribute("data-cloud-profile")).toBe("studio-device");
          await page.keyboard.press("Escape");
        }
        await page.locator(".new-session-page__message").fill("Inspect the worker workspace");
        await expect.poll(() => start.isEnabled()).toBe(true);
        await start.click();
        const create = await gateway.waitForRequest("sessions.create");
        expect(create.params).toMatchObject({
          agentId: "main",
          message: "",
          worktree: true,
          worktreeSource: "empty",
        });
        expect(create.params).not.toHaveProperty("model");
        expect(create.params).not.toHaveProperty("agentRuntime");
        if (required) {
          await gateway.waitForRequest("sessions.describe");
          expect(await gateway.getRequests("sessions.dispatch")).toHaveLength(0);
          expect(await gateway.getRequests("chat.send")).toHaveLength(0);
          await gateway.resolveDeferred("sessions.describe");
        } else {
          const dispatch = await gateway.waitForRequest("sessions.dispatch");
          expect(dispatch.params).toEqual({
            key: sessionKey,
            agentId: "main",
            profileId: "studio-device",
          });
        }
        expect((await gateway.waitForRequest("chat.send")).params).toMatchObject({
          sessionKey,
          sessionId: "worker-session",
          expectedLeafEntryId: null,
          message: "Inspect the worker workspace",
        });
        if (!required) {
          await gateway.resolveDeferred("sessions.dispatch");
        }
        await page.waitForURL((url) => url.pathname === controlUiSessionPath(sessionKey));
        await waitForCommittedChatRoute(page);
        await gateway.waitForRequest("sessions.messages.subscribe");
        await transcript.waitFor();
        await gateway.emitChatFinal({
          runId: "worker-initial",
          text: "Worker workspace inspected.",
          sessionKey,
        });
        await transcript.getByText("Worker workspace inspected.", { exact: true }).waitFor();
        await page
          .locator(".agent-chat__composer-combobox textarea")
          .fill("Now check the examples");
        await page.getByRole("button", { name: "Send message", exact: true }).click();
        const followUp = await gateway.waitForRequest("chat.send", { after: 1 });
        expect(followUp.params).toMatchObject({
          sessionKey,
          message: "Now check the examples",
          deliver: false,
        });
        const methods = (await gateway.getRequests()).map(({ method }) => method);
        expect(
          methods.filter((method) =>
            ["sessions.create", "sessions.dispatch", "chat.send"].includes(method),
          ),
        ).toEqual([
          "sessions.create",
          ...(required ? [] : ["sessions.dispatch"]),
          "chat.send",
          "chat.send",
        ]);
      }),
  );
});
