import { expect, it } from "vitest";
import { createRequireRecord } from "../../../test/helpers/record.js";
import { sourceConfigSnapshot } from "../lib/config/config-snapshot.test-support.ts";
import { createSkill } from "../pages/skills/view.test-support.ts";
import {
  defaultControlUiFeatureMethods,
  installMockGateway,
  reconnectMockGateway,
} from "../test-helpers/control-ui-e2e.ts";
import { pickerValue, selectPickerValue } from "../test-helpers/select-picker-e2e.ts";
import { agentRoster as createAgentRoster } from "./agent-roster.test-support.ts";
import {
  createControlUiE2eContextOptions,
  createControlUiE2eSuite,
} from "./control-ui-e2e-suite.test-support.ts";
import { openMoreModelSettings } from "./model-providers.test-support.ts";

const suite = createControlUiE2eSuite({
  name: "Control UI agent config save",
  startServerBeforeBrowser: true,
  unavailableMessage: (executablePath) => `Playwright Chromium is unavailable at ${executablePath}`,
});

const requireRecord = createRequireRecord("record", "expected-object-value");
const agentRoster = createAgentRoster({ main: "Main agent" }, "main", "agent");
function configResponse(config: Record<string, unknown>, hash = "agent-config-hash-1") {
  return { ...sourceConfigSnapshot(config, hash), runtimeConfig: config };
}
async function saveParams(gateway: Awaited<ReturnType<typeof installMockGateway>>, after = 0) {
  return requireRecord((await gateway.waitForRequest("config.set", { after })).params);
}

suite.define(() => {
  it("recovers failed loads and resumes autosave after retrying a rejected reconnect save", async () => {
    await suite.withPage(createControlUiE2eContextOptions(), async ({ page }) => {
      const config = { agents: { entries: { main: {} } } };
      const gateway = await installMockGateway(page, {
        assistantName: "Main agent",
        defaultAgentId: "main",
        agentModel: null,
        featureMethods: [
          ...defaultControlUiFeatureMethods,
          "agents.list",
          "config.get",
          "models.list",
        ],
        models: [
          { id: "reconnect-draft", name: "Reconnect draft", provider: "openai" },
          { id: "after-reload", name: "After reload", provider: "openai" },
        ],
        methodResponses: {
          "agents.list": agentRoster,
          "config.get": {
            __mockError: {
              code: "INTERNAL_ERROR",
              message: "Agent configuration unavailable",
              retryable: true,
            },
          },
        },
      });

      expect(
        (await page.goto(`${suite.server.baseUrl}settings/agents/main/overview`))?.status(),
      ).toBe(200);
      await gateway.waitForRequest("agents.list");
      await gateway.waitForRequest("config.get");
      const agentsPage = page.locator("openclaw-agents-page");
      const primary = agentsPage.locator("openclaw-select-picker:has(#agent-primary-model)");
      const decision = agentsPage.locator("openclaw-select-picker:has(#agent-decision-model)");
      const trigger = primary.locator(".picker-select__trigger");
      const error = agentsPage
        .getByRole("alert")
        .filter({ hasText: "Agent configuration unavailable" });
      await expect.poll(() => error.isVisible()).toBe(true);
      await expect.poll(() => trigger.getAttribute("disabled")).not.toBeNull();

      await gateway.setMethodResponse(
        "config.get",
        configResponse(config, "recovered-agent-config"),
      );
      const readsBeforeRetry = (await gateway.getRequests("config.get")).length;
      await error.getByRole("button", { name: "Retry" }).click();
      await gateway.waitForRequest("config.get", { after: readsBeforeRetry });
      await expect.poll(() => error.count()).toBe(0);
      await expect.poll(() => trigger.getAttribute("disabled")).toBeNull();

      await openMoreModelSettings(agentsPage);
      expect(await pickerValue(decision)).toBe("__openclaw_inherit_decision__");
      const indicator = page.locator("openclaw-settings-save-indicator");
      const writesBeforeReconnect = (await gateway.getRequests("config.set")).length;
      await gateway.deferNext("config.set");
      await selectPickerValue(primary, "openai/reconnect-draft");
      const interruptedParams = await saveParams(gateway, writesBeforeReconnect);
      expect(interruptedParams.baseHash).toBe("recovered-agent-config");
      expect(JSON.parse(String(interruptedParams.raw))).toEqual({
        agents: { entries: { main: { model: "openai/reconnect-draft" } } },
      });

      const readsBeforeReconnect = (await gateway.getRequests("config.get")).length;
      await gateway.deferNext("config.set");
      await reconnectMockGateway(page, gateway);
      await gateway.rejectDeferred("config.set", {
        code: "UNAVAILABLE",
        message: "Interrupted settings save",
      });
      await gateway.waitForRequest("config.get", { after: readsBeforeReconnect });
      const replay = await saveParams(gateway, writesBeforeReconnect + 1);
      expect(replay.baseHash).toBe(interruptedParams.baseHash);
      expect(replay.raw).toBe(interruptedParams.raw);
      await gateway.rejectDeferred("config.set", {
        code: "UNAVAILABLE",
        message: "Agent settings could not be saved",
      });
      await expect.poll(() => trigger.isEnabled()).toBe(true);
      await expect.poll(() => pickerValue(primary)).toBe("openai/reconnect-draft");
      await expect.poll(() => indicator.textContent()).toContain("Settings save needs attention");
      expect(await indicator.getByRole("status").textContent()).toContain(
        "Agent settings could not be saved",
      );
      expect(await indicator.getByRole("button", { name: "Retry", exact: true }).isEnabled()).toBe(
        true,
      );

      const readsBeforeSave = (await gateway.getRequests("config.get")).length;
      const writesBeforeRetry = (await gateway.getRequests("config.set")).length;
      expect(writesBeforeRetry).toBe(writesBeforeReconnect + 2);
      await gateway.deferNext("config.set");
      await indicator.getByRole("button", { name: "Retry", exact: true }).click();
      const retried = await saveParams(gateway, writesBeforeRetry);
      expect(retried.baseHash).toBe(interruptedParams.baseHash);
      expect(JSON.parse(String(retried.raw))).toEqual(JSON.parse(String(interruptedParams.raw)));
      await gateway.resolveDeferred("config.set");
      await gateway.waitForRequest("config.get", { after: readsBeforeSave });
      await expect
        .poll(() => indicator.textContent())
        .not.toContain("Settings save needs attention");

      const writesBeforeFreshEdit = (await gateway.getRequests("config.set")).length;
      await gateway.deferNext("config.set");
      await selectPickerValue(primary, "openai/after-reload");
      const params = await saveParams(gateway, writesBeforeFreshEdit);
      expect(params.baseHash).toBe("mock-config-hash-1");
      const savedConfig = {
        agents: { entries: { main: { model: "openai/after-reload" } } },
      };
      expect(JSON.parse(String(params.raw))).toEqual(savedConfig);
      expect(await gateway.getRequests("config.set")).toHaveLength(writesBeforeFreshEdit + 1);
      await gateway.resolveDeferred("config.set");
      await expect.poll(() => pickerValue(primary)).toBe("openai/after-reload");
      await openMoreModelSettings(agentsPage);
      expect(await pickerValue(decision)).toBe("__openclaw_inherit_decision__");
      await expect.poll(() => indicator.textContent()).toContain("Apply changes");
      await page.reload();
      await expect.poll(() => pickerValue(primary)).toBe("openai/after-reload");
    });
  });

  it.each([["profile allow", "read", "fs", "Files", { profile: "full" }]] as const)(
    "submits keyed entries and surfaces Gateway validation failures (%s)",
    async (_name, toolId, groupId, groupLabel, tools) => {
      await suite.withPage(createControlUiE2eContextOptions(), async ({ page }) => {
        const config = { agents: { entries: { main: { tools } } } };
        const gateway = await installMockGateway(page, {
          assistantName: "Main agent",
          defaultAgentId: "main",
          featureMethods: [
            ...defaultControlUiFeatureMethods,
            "agents.list",
            "config.get",
            "tools.catalog",
            "tools.effective",
          ],
          methodResponses: {
            "agents.list": agentRoster,
            "config.get": configResponse(config),
            "tools.catalog": {
              agentId: "main",
              profiles: [{ id: tools.profile, label: tools.profile }],
              groups: [
                {
                  id: groupId,
                  label: groupLabel,
                  source: "core",
                  tools: [
                    {
                      id: toolId,
                      label: toolId,
                      source: "core",
                      defaultProfiles: ["full"],
                    },
                  ],
                },
              ],
            },
            "tools.effective": {
              agentId: "main",
              profile: tools.profile,
              groups: [],
              notices: [],
            },
          },
        });

        const response = await page.goto(`${suite.server.baseUrl}settings/agents/main/tools`);
        expect(response?.status()).toBe(200);
        await gateway.waitForRequest("agents.list");
        await gateway.waitForRequest("config.get");
        await gateway.waitForRequest("tools.catalog");

        await page
          .locator(".agent-tools-group")
          .filter({ hasText: groupLabel })
          .locator(".agent-tools-group__summary")
          .click();
        const toggle = page.locator(`#agent-tool-${toolId}`).getByRole("switch");
        await expect.poll(() => toggle.isChecked()).toBe(true);
        await gateway.deferNext("config.set");
        await toggle.click();

        const params = await saveParams(gateway);
        const raw = requireRecord(JSON.parse(String(params.raw)));
        expect(raw).toEqual({
          agents: { entries: { main: { tools: { ...tools, deny: [toolId] } } } },
        });
        expect(params.baseHash).toBe("agent-config-hash-1");

        await gateway.rejectDeferred("config.set", {
          code: "INVALID_REQUEST",
          message: "mock validation failure",
        });
        await expect
          .poll(() => page.locator(".settings-save-status").textContent())
          .toContain("mock validation failure");
      });
    },
  );

  it("shows unset SSH access as none and saves All as the wildcard", async () => {
    await suite.withPage(createControlUiE2eContextOptions(), async ({ page }) => {
      const config = {
        agents: { entries: { main: { tools: { exec: { mode: "ask" } } } } },
        gateway: {
          nodes: { ssh: { Cedar: { host: "cedar.example", port: 22, user: "operator" } } },
        },
      };
      const gateway = await installMockGateway(page, {
        featureMethods: [...defaultControlUiFeatureMethods, "agents.list", "config.get"],
        methodResponses: { "agents.list": agentRoster, "config.get": configResponse(config) },
      });
      await page.goto(`${suite.server.baseUrl}settings/agents/main/tools`);
      const cedar = page.getByRole("switch", { name: "Cedar", exact: true });
      await expect.poll(() => cedar.isChecked()).toBe(false);
      await expect.poll(() => page.getByText("The default allows no machines.").count()).toBe(1);
      await gateway.deferNext("config.set");
      await page.getByRole("button", { name: "All saved machines", exact: true }).click();
      const { raw } = await saveParams(gateway);
      expect(JSON.parse(String(raw))).toEqual({
        ...config,
        agents: {
          entries: { main: { tools: { exec: { mode: "ask", allowMachines: ["*"] } } } },
        },
      });
      await gateway.resolveDeferred("config.set", { ok: true });
      await expect.poll(() => cedar.count()).toBe(0);
    });
  });

  it("returns an agent to the global SSH default", async () => {
    await suite.withPage(createControlUiE2eContextOptions(), async ({ page }) => {
      const config = {
        agents: {
          entries: { main: { tools: { exec: { mode: "ask", allowMachines: [] } } } },
        },
        gateway: {
          nodes: { ssh: { Cedar: { host: "cedar.example", port: 22, user: "operator" } } },
        },
        tools: { exec: { allowMachines: ["*"] } },
      };
      const gateway = await installMockGateway(page, {
        featureMethods: [...defaultControlUiFeatureMethods, "agents.list", "config.get"],
        methodResponses: { "agents.list": agentRoster, "config.get": configResponse(config) },
      });
      await page.goto(`${suite.server.baseUrl}settings/agents/main/tools`);
      await gateway.deferNext("config.set");
      await page.getByRole("button", { name: "Use default", exact: true }).click();
      const { raw } = await saveParams(gateway);
      expect(JSON.parse(String(raw))).toEqual({
        ...config,
        agents: { entries: { main: { tools: { exec: { mode: "ask" } } } } },
      });
      await gateway.resolveDeferred("config.set", { ok: true });
      await expect
        .poll(() => page.getByText("The default allows every saved machine").count())
        .toBe(1);
    });
  });

  it("keeps an empty SSH selection distinct from access to all saved machines", async () => {
    await suite.withPage(createControlUiE2eContextOptions(), async ({ page }) => {
      const machines = { Cedar: { host: "cedar.example", port: 22, user: "operator" } };
      const exec = { mode: "ask", allowMachines: ["Cedar"] };
      const config = {
        agents: { entries: { main: { tools: { exec } } } },
        gateway: { nodes: { ssh: machines } },
      };
      const gateway = await installMockGateway(page, {
        featureMethods: [...defaultControlUiFeatureMethods, "agents.list", "config.get"],
        methodResponses: { "agents.list": agentRoster, "config.get": configResponse(config) },
      });
      await page.goto(`${suite.server.baseUrl}settings/agents/main/tools`);
      await gateway.deferNext("config.set");
      await page.getByRole("switch", { name: "Cedar", exact: true }).click();
      const { raw } = await saveParams(gateway);
      expect(JSON.parse(String(raw))).toEqual({
        ...config,
        agents: { entries: { main: { tools: { exec: { mode: "ask", allowMachines: [] } } } } },
      });
      await gateway.resolveDeferred("config.set", { ok: true });
    });
  });

  it.each(["switch", "phone name"])("edits inherited skills via %s", async (target) => {
    const options = createControlUiE2eContextOptions();
    const context =
      target === "switch"
        ? options
        : { ...options, viewport: { width: 390, height: 844 }, hasTouch: true, isMobile: true };
    await suite.withPage(context, async ({ page }) => {
      const name =
        target === "phone name"
          ? "internationalcoastalsurveyobservationsandfieldworkhandoff"
          : "github";
      const config = { agents: { defaults: { skills: [name] }, entries: { main: {} } } };
      const skill = (skillName: string, blockedByAgentFilter: boolean) =>
        createSkill({
          name: skillName,
          description: `${skillName} skill`,
          source: "openclaw-managed",
          skillKey: skillName,
          blockedByAgentFilter,
        });
      const gateway = await installMockGateway(page, {
        featureMethods: [
          ...defaultControlUiFeatureMethods,
          "agents.list",
          "config.get",
          "skills.status",
        ],
        assistantName: "Main agent",
        defaultAgentId: "main",
        methodResponses: {
          "agents.list": agentRoster,
          "config.get": configResponse(config),
          "skills.status": {
            agentId: "main",
            agentSkillFilter: [name],
            workspaceDir: "/tmp/workspace",
            managedSkillsDir: "/tmp/skills",
            skills: [skill(name, false), skill("weather", true)],
          },
        },
      });

      const response = await page.goto(`${suite.server.baseUrl}settings/agents/main/skills`);
      expect(response?.status()).toBe(200);
      await gateway.waitForRequest("config.get");
      await gateway.waitForRequest("skills.status");

      await gateway.deferNext("config.set");
      const row = page.locator(".agent-skill-row", { hasText: `${name} skill` });
      const toggle = row.getByRole("switch", { name, exact: true });
      if (target === "phone name") {
        const title = row.locator(".settings-row__title");
        await title.scrollIntoViewIfNeeded();
        const [text, control] = await Promise.all([title.boundingBox(), toggle.boundingBox()]);
        if (!text || !control) {
          throw new Error("Expected the skill name and switch to be visible");
        }
        expect(control.x).toBeGreaterThanOrEqual(text.x + text.width);
        expect(control.x + control.width).toBeLessThanOrEqual(390);
        expect(Math.abs(control.y + control.height / 2 - text.y - text.height / 2)).toBeLessThan(1);
        expect(await title.getAttribute("title")).toBe(name);
        const line = await title.evaluate((element) =>
          Number.parseFloat(getComputedStyle(element).lineHeight),
        );
        expect(Math.abs(text.height - line)).toBeLessThan(1);
        expect(await title.evaluate((element) => element.scrollWidth > element.clientWidth)).toBe(
          true,
        );
        await title.tap();
      } else {
        await toggle.click();
      }

      const params = await saveParams(gateway);
      expect(JSON.parse(String(params.raw))).toEqual({
        agents: { defaults: { skills: [name] }, entries: { main: { skills: [] } } },
      });
      expect(params.baseHash).toBe("agent-config-hash-1");
      await gateway.resolveDeferred("config.set", {
        config: JSON.parse(String(params.raw)),
        hash: "agent-config-hash-2",
      });
    });
  });
});
