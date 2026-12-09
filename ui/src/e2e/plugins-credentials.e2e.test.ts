import { asRecord } from "@openclaw/normalization-core/record-coerce";
import { expect, it } from "vitest";
import { REDACTED_SENTINEL } from "../lib/config-form-utils.ts";
import { installMockGateway, type ControlUiMockGateway } from "../test-helpers/control-ui-e2e.ts";
import { createControlUiE2eSuite } from "./control-ui-e2e-suite.test-support.ts";
import {
  configMocks,
  inspection,
  inventory,
  workboard,
} from "./plugins-settings-admin.test-support.ts";

const suite = createControlUiE2eSuite({
  name: "Control UI plugin credentials mocked Gateway E2E",
  startServerBeforeBrowser: true,
});
const credentialPath = ["plugins", "entries", "workboard", "config", "search", "apiKey"];
const originalRef = { source: "file", provider: "team", id: "/search/apiKey" };
const searchDefaults = {
  apiKey: originalRef,
  mode: "web",
  otherSecret: REDACTED_SENTINEL,
};
const configWithSearch = (overrides: Record<string, unknown> = {}) => ({
  secrets: {
    providers: {
      team: { source: "file", path: "/synthetic/team.json" },
      "team-backup": { source: "file", path: "/synthetic/backup.json" },
      vault: { source: "exec", command: "/synthetic/read-vault" },
    },
  },
  plugins: {
    entries: {
      workboard: { enabled: true, config: { search: { ...searchDefaults, ...overrides } } },
    },
  },
});
const sourceConfig = configWithSearch();
const objectSchema = (properties: Record<string, unknown>, closed = false) => ({
  type: "object",
  ...(closed ? { additionalProperties: false } : {}),
  properties,
});
const schema = ["plugins", "entries", "workboard", "config", "search"].reduceRight(
  (child, name) => objectSchema({ [name]: child }, name === "search"),
  objectSchema(
    {
      apiKey: { type: ["string", "object"] },
      mode: { type: "string" },
      otherSecret: { type: "string" },
    },
    true,
  ),
);
const referenceInspection = (ref: typeof originalRef, baseHash = "mock-config-hash-1") => ({
  baseHash,
  credential: { kind: "reference", ref, unresolved: false },
});
const prefix = "plugins.entries.workboard.config.search";
const featureMethods = [
  "config.get",
  "config.schema",
  "config.set",
  "plugins.inspect",
  "plugins.list",
  "plugins.credentials.inspect",
];

suite.define(() => {
  it.each([
    { width: 390, scenario: "rejected" },
    { width: 1174, scenario: "rejected-then-timeout" },
    { width: 1174, scenario: "cancel-after-unconfirmed" },
    { width: 1174, scenario: "cancel-recovery-error" },
    { width: 1174, scenario: "save-recovery-error" },
    { width: 1174, scenario: "save-recovery-not-restored" },
    { width: 1174, scenario: "deferred" },
    { width: 1174, scenario: "queued-rejected" },
    { width: 1174, scenario: "queued-deferred" },
    { width: 1174, scenario: "read-only" },
    { width: 390, scenario: "missing" },
  ])(
    "edits the advertised nested credential at $width ($scenario)",
    async ({ width, scenario }) => {
      const readOnly = scenario === "read-only";
      const missing = scenario === "missing";
      const queued = scenario.startsWith("queued-");
      const deferred = scenario.endsWith("deferred");
      await suite.withPage(
        { colorScheme: "dark", viewport: { width, height: 900 } },
        async ({ page }) => {
          const initial = structuredClone(sourceConfig);
          if (missing) {
            Reflect.deleteProperty(initial.plugins.entries.workboard.config.search, "apiKey");
          }
          const gateway = await installMockGateway(page, {
            featureMethods,
            operatorScopes: readOnly ? ["operator.read"] : ["operator.read", "operator.admin"],
            methodResponses: {
              "plugins.list": { ...inventory, plugins: [workboard] },
              "plugins.inspect": {
                ...inspection,
                catalog: undefined,
                credentials: [
                  {
                    path: credentialPath,
                    label: "Search API key",
                    envVars: ["SEARCH_API_KEY"],
                    signupUrl: "https://provider.example/signup",
                    placeholder: "demo-key",
                  },
                ],
              },
              "plugins.credentials.inspect": missing
                ? { baseHash: configMocks["config.get"].hash, credential: { kind: "missing" } }
                : referenceInspection(originalRef, configMocks["config.get"].hash),
              "config.get": {
                ...configMocks["config.get"],
                config: initial,
                raw: JSON.stringify(initial),
              },
              "config.schema": {
                ...configMocks["config.schema"],
                schema,
                uiHints: {
                  [`${prefix}.apiKey`]: { label: "Search API key", sensitive: true },
                  [`${prefix}.otherSecret`]: { label: "Other secret", sensitive: true },
                  [`${prefix}.mode`]: { label: "Search mode" },
                },
              },
            },
          });
          await page.goto(`${suite.server.baseUrl}settings/plugins/workboard?view=settings`);
          if (readOnly) {
            // A read-scope config.get carries no plugin config, so no credential form of defaults.
            await page
              .getByText("These settings require Gateway admin access. Ask an admin for help.")
              .waitFor();
            expect(await page.locator("openclaw-plugin-settings-editor").count()).toBe(0);
            expect(await gateway.getRequests("plugins.credentials.inspect")).toHaveLength(0);
            expect(await gateway.getRequests("config.set")).toHaveLength(0);
            return;
          }
          await page.locator("openclaw-plugin-settings-editor").waitFor();
          if (missing) {
            const input = page.getByLabel("Search API key", { exact: true });
            await input.waitFor();
            expect(await input.inputValue()).toBe("");
            expect(await input.getAttribute("type")).toBe("password");
            await input.focus();
            await page
              .locator("openclaw-plugin-settings-editor")
              .getByLabel("Search settings", { exact: true })
              .click();
            expect(await gateway.getRequests("config.set")).toHaveLength(0);
            const reveal = page.getByRole("button", {
              name: "Show API key: Search API key",
              exact: true,
            });
            await expect
              .poll(async () => (await gateway.getRequests("plugins.credentials.inspect")).length)
              .toBe(1);
            expect(
              (await gateway.getRequests("plugins.credentials.inspect"))[0]?.params,
            ).not.toHaveProperty("reveal");
            expect(await reveal.isDisabled()).toBe(true);
            expect(await input.getAttribute("placeholder")).toBe("demo-key");
            await input.fill("synthetic-new-key");
            await gateway.deferNext("config.set");
            await input.press("Enter");
            const request = await gateway.waitForRequest("config.set");
            expect(JSON.parse(String(asRecord(request.params).raw))).toEqual(
              configWithSearch({ apiKey: "synthetic-new-key" }),
            );
            await expect.poll(() => input.isDisabled()).toBe(true);
            await gateway.setMethodResponse("plugins.credentials.inspect", {
              baseHash: "mock-config-hash-1",
              credential: { kind: "literal" },
            });
            await gateway.resolveDeferred("config.set");
            await expect.poll(() => input.inputValue()).toBe("");
            expect(await gateway.getRequests("config.set")).toHaveLength(1);
            await page.reload();
            await input.waitFor();
            expect(await input.inputValue()).toBe("");
            expect(await input.getAttribute("type")).toBe("password");
            return;
          }
          const reference = page.getByRole("button", {
            name: "Edit reference: Search API key",
            exact: true,
          });
          await reference.waitFor();
          const other = page.locator('input[aria-label$="Other secret"]');
          expect(await other.getAttribute("type")).toBe("password");
          expect(await other.inputValue()).toBe("");
          expect(await page.locator('input[aria-label$="Search mode"]').inputValue()).toBe("web");
          expect(await reference.count()).toBe(1);
          expect(await page.locator("body").textContent()).not.toContain(REDACTED_SENTINEL);
          await expect.poll(() => reference.isEnabled()).toBe(true);
          await reference.click();
          await page
            .getByRole("dialog", { name: "Secret reference: Search API key", exact: true })
            .waitFor();
          const dialog = page.locator("openclaw-modal-dialog");
          const cancel = dialog.getByRole("button", { name: "Cancel", exact: true });
          const save = dialog.getByRole("button", { name: "Save", exact: true });
          const alert = dialog.locator('.callout[role="alert"]');
          const toast = dialog.locator('.app-toast--error[data-active="true"]');
          const identifier = dialog.getByLabel("Identifier", { exact: true });
          const retryUnconfirmed = async (writesBeforeRetry: number, expectedConfig: unknown) => {
            await identifier.fill("/search/corrected");
            await gateway.deferNext("config.set");
            await save.click();
            const retry = await gateway.waitForRequest("config.set", { after: writesBeforeRetry });
            expect(JSON.parse(String(asRecord(retry.params).raw))).toEqual(expectedConfig);
            await gateway.rejectDeferred("config.set", {
              code: "UNAVAILABLE",
              message: "Fixture config.set timed out before acknowledgment",
            });
            await expect.poll(() => cancel.isEnabled()).toBe(true);
            expect(await save.isEnabled()).toBe(true);
            expect(await identifier.inputValue()).toBe("/search/corrected");
            await expect
              .poll(() => toast.allTextContents())
              .toEqual([expect.stringContaining("OpenClaw couldn’t confirm the save")]);
            expect(await gateway.getRequests("config.set")).toHaveLength(writesBeforeRetry + 1);
          };
          if (scenario === "rejected-then-timeout") {
            await identifier.fill("/search/rejected");
            await gateway.deferNext("config.set");
            await save.click();
            const first = await gateway.waitForRequest("config.set");
            expect(JSON.parse(String(asRecord(first.params).raw))).toEqual(
              configWithSearch({ apiKey: { ...originalRef, id: "/search/rejected" } }),
            );
            await gateway.rejectDeferred("config.set", {
              code: "INVALID_REQUEST",
              message: "Fixture write rejected",
            });
            await expect
              .poll(() => alert.evaluateAll((nodes) => nodes[0]?.textContent ?? ""))
              .toContain("The Gateway rejected the save");
            expect(await identifier.inputValue()).toBe("/search/rejected");
            expect(await toast.count()).toBe(0);

            await retryUnconfirmed(
              1,
              configWithSearch({ apiKey: { ...originalRef, id: "/search/corrected" } }),
            );
            return;
          }
          expect(await dialog.getByLabel("Source", { exact: true }).inputValue()).toBe("file");
          const provider = dialog.getByRole("button", { name: /^Provider:/ });
          expect(await provider.textContent()).toContain("team");
          await provider.click();
          const backup = page.getByRole("option", { name: "team-backup", exact: true });
          await backup.waitFor();
          expect(await page.getByRole("option", { name: "vault", exact: true }).count()).toBe(0);
          await backup.click();
          expect(await gateway.getRequests("config.set")).toHaveLength(0);
          expect(await identifier.inputValue()).toBe("/search/apiKey");
          await identifier.fill("/search/updated");
          await gateway.deferNext("config.set");
          await save.click();
          const request = await gateway.waitForRequest("config.set");
          expect(await dialog.isVisible()).toBe(true);
          const changedRef = { ...originalRef, provider: "team-backup", id: "/search/updated" };
          expect(JSON.parse(String(asRecord(request.params).raw))).toEqual(
            configWithSearch({ apiKey: changedRef }),
          );
          await gateway.setMethodResponse(
            "plugins.credentials.inspect",
            referenceInspection(changedRef),
          );
          await gateway.resolveDeferred("config.set");
          await dialog.waitFor({ state: "hidden" });
          expect(await gateway.getRequests("config.set")).toHaveLength(1);
          await page.reload();
          await reference.waitFor();
          await expect.poll(() => reference.isEnabled()).toBe(true);
          if (queued) {
            const beforeSibling = (await gateway.getRequests("config.set")).length;
            await gateway.deferNext("config.set");
            const mode = page.locator('input[aria-label$="Search mode"]');
            await mode.fill("llm-context");
            await mode.press("Tab");
            const sibling = await gateway.waitForRequest("config.set", { after: beforeSibling });
            expect(JSON.parse(String(asRecord(sibling.params).raw))).toEqual(
              configWithSearch({ apiKey: changedRef, mode: "llm-context" }),
            );
          }
          await reference.click();
          expect(await identifier.inputValue()).toBe("/search/updated");
          expect(await provider.textContent()).toContain("team-backup");
          await identifier.fill("/search/failed");
          const writesBeforeFailure = (await gateway.getRequests("config.set")).length;
          await gateway.deferNext("config.set");
          await save.click();
          if (queued) {
            await expect.poll(() => cancel.isDisabled()).toBe(true);
            const writes = await gateway.getRequests("config.set");
            expect(writes).toHaveLength(writesBeforeFailure);
            const siblingConfig = configWithSearch({ apiKey: changedRef, mode: "llm-context" });
            const siblingHash = "workboard-sibling-saved";
            await gateway.setMethodResponse("config.get", {
              ...configMocks["config.get"],
              config: siblingConfig,
              hash: siblingHash,
              raw: JSON.stringify(siblingConfig),
            });
            await gateway.setMethodResponse(
              "plugins.credentials.inspect",
              referenceInspection(changedRef, siblingHash),
            );
            await gateway.resolveDeferred("config.set", {
              config: siblingConfig,
              hash: siblingHash,
            });
          }
          const uncertainWrite = await gateway.waitForRequest("config.set", {
            after: writesBeforeFailure,
          });
          const notRestored = scenario === "save-recovery-not-restored";
          const recoveryReason = notRestored
            ? "OpenClaw couldn’t restore the previous settings."
            : "OpenClaw couldn’t confirm that it restored the previous settings.";
          const awaitRecovery = async () => {
            const recovery = page.locator(".settings-save-indicator__reason");
            await expect.poll(() => recovery.textContent()).toContain(recoveryReason);
            await save.waitFor();
          };
          const verifyRecoveryExit = async () => {
            expect(await identifier.inputValue()).toBe("/search/failed");
            expect(await toast.count()).toBe(0);
            await expect
              .poll(() => alert.evaluateAll((nodes) => nodes[0]?.textContent ?? ""))
              .toContain("Settings recovery is required");
            expect(await alert.textContent()).not.toContain("/synthetic/openclaw.json");
            expect(await save.isEnabled()).toBe(false);
            const close = dialog.locator("openclaw-modal-actions").getByRole("button", {
              name: "Close",
              exact: true,
            });
            await close.click();
            await dialog.waitFor({ state: "hidden" });
            const sharedRecovery = page.locator(".settings-save-indicator--failure");
            expect(
              await sharedRecovery.locator(".settings-save-indicator__reason").textContent(),
            ).toContain(recoveryReason);
            expect(
              await sharedRecovery.getByRole("button", { name: "Discard changes" }).isEnabled(),
            ).toBe(true);
            expect(
              await sharedRecovery.getByRole("button", { name: "Retry", exact: true }).count(),
            ).toBe(0);
            await reference.click();
            expect(await identifier.inputValue()).toBe("/search/failed");
            await close.click();
            expect(await gateway.getRequests("config.set")).toHaveLength(writesBeforeFailure + 1);
          };
          const writeError = {
            code: "UNAVAILABLE",
            message: "Fixture recovery pending",
            details: {
              publication: "partial",
              rollbackStatus: notRestored ? "not-restored" : "unknown",
              configPath: "/synthetic/openclaw.json",
            },
          };
          if (scenario.startsWith("save-recovery-")) {
            await gateway.rejectDeferred("config.set", writeError);
            await awaitRecovery();
            await verifyRecoveryExit();
            return;
          }
          if (queued) {
            expect(JSON.parse(String(asRecord(uncertainWrite.params).raw))).toEqual(
              configWithSearch({
                apiKey: { ...changedRef, id: "/search/failed" },
                mode: "llm-context",
              }),
            );
          }
          if (deferred) {
            const raw = String(asRecord(uncertainWrite.params).raw);
            const config = JSON.parse(raw);
            const hash = "deferred-credential-write";
            await gateway.setMethodResponse("config.get", {
              ...configMocks["config.get"],
              config,
              raw,
              hash,
            });
            await gateway.setMethodResponse(
              "plugins.credentials.inspect",
              referenceInspection({ ...changedRef, id: "/search/failed" }, hash),
            );
            await gateway.rejectDeferred("config.set", {
              code: "UNAVAILABLE",
              message: "Fixture config saved with deferred application",
              details: { persistedConfig: { config, hash }, application: { status: "deferred" } },
            });
            await expect
              .poll(() => alert.evaluateAll((nodes) => nodes[0]?.textContent ?? ""))
              .toContain("The reference was saved");
            expect(await dialog.isVisible()).toBe(true);
            expect(await identifier.inputValue()).toBe("/search/failed");
            expect(await toast.count()).toBe(0);
            expect(await gateway.getRequests("config.set")).toHaveLength(writesBeforeFailure + 1);
            return;
          }
          await gateway.rejectDeferred("config.set", {
            code: width === 390 || queued ? "INVALID_REQUEST" : "UNAVAILABLE",
            message: "Fixture write rejected",
          });
          if (width === 390 || queued) {
            await expect
              .poll(() => alert.evaluateAll((nodes) => nodes[0]?.textContent ?? ""))
              .toContain("The Gateway rejected the save");
            expect(await toast.count()).toBe(0);
          } else {
            await expect.poll(() => toast.count()).toBe(1);
            expect(await toast.textContent()).toContain("OpenClaw couldn’t confirm the save");
            expect(await toast.getByRole("button", { name: "Show details" }).count()).toBe(0);
            expect(await alert.count()).toBe(0);
            await toast.getByRole("button", { name: "Dismiss", exact: true }).click();
          }
          expect(await identifier.inputValue()).toBe("/search/failed");
          expect(await cancel.isEnabled()).toBe(true);
          if (queued) {
            expect(await dialog.isVisible()).toBe(true);
            expect(await gateway.getRequests("config.set")).toHaveLength(writesBeforeFailure + 1);
            const reinspect = dialog.getByRole("button", { name: "Retry", exact: true });
            await expect
              .poll(async () => (await save.isEnabled()) || (await reinspect.isVisible()))
              .toBe(true);
            if (await reinspect.isVisible()) {
              await reinspect.click();
            }
            await retryUnconfirmed(
              writesBeforeFailure + 1,
              configWithSearch({
                apiKey: { ...changedRef, id: "/search/corrected" },
                mode: "llm-context",
              }),
            );
            return;
          }
          if (width === 1174) {
            // Arm the failure and click in one task so a poll cannot consume Cancel's deferral.
            const deferCancelRead = async () => {
              const reads = await cancel.evaluate((button: HTMLButtonElement) => {
                const mock = (
                  window as Window & { openclawControlUiE2eGateway?: ControlUiMockGateway }
                ).openclawControlUiE2eGateway;
                if (!mock) {
                  throw new Error("Mock Gateway is not installed");
                }
                const before = mock.deferNext("config.get");
                button.click();
                return before;
              });
              await gateway.waitForRequest("config.get", { after: reads });
            };
            await deferCancelRead();
            await gateway.rejectDeferred("config.get", {
              code: "UNAVAILABLE",
              message: "Fixture config read unavailable",
            });
            await expect
              .poll(() => alert.textContent())
              .toContain("OpenClaw couldn’t reload the configuration");
            expect(await toast.count()).toBe(0);
            expect(await dialog.isVisible()).toBe(true);
            expect(await identifier.inputValue()).toBe("/search/failed");
            await cancel.click();
            await expect
              .poll(() => toast.textContent())
              .toContain("The last save could not be confirmed");
            expect(await toast.getByRole("button", { name: "Show details" }).count()).toBe(0);
            expect(await alert.count()).toBe(0);
            expect(await dialog.isVisible()).toBe(true);
            expect(await identifier.inputValue()).toBe("/search/failed");
            expect(await gateway.getRequests("config.set")).toHaveLength(writesBeforeFailure + 1);
            await toast.getByRole("button", { name: "Dismiss", exact: true }).click();

            if (scenario === "cancel-recovery-error") {
              await deferCancelRead();
              await gateway.resolveDeferred("config.get", {
                ...configMocks["config.get"],
                exists: true,
                valid: false,
                writeError,
              });
              await awaitRecovery();
              await verifyRecoveryExit();
              return;
            }

            const confirmedRaw = String(asRecord(uncertainWrite.params).raw);
            await gateway.setMethodResponse("config.get", {
              ...configMocks["config.get"],
              config: JSON.parse(confirmedRaw),
              raw: confirmedRaw,
              hash: "confirmed-credential-write",
            });
            await gateway.setMethodResponse(
              "plugins.credentials.inspect",
              referenceInspection(
                { ...changedRef, id: "/search/failed" },
                "confirmed-credential-write",
              ),
            );
          }
          await cancel.click();
          await dialog.waitFor({ state: "hidden" });
          const writesBeforeSibling = (await gateway.getRequests("config.set")).length;
          const mode = page.locator('input[aria-label$="Search mode"]');
          await mode.fill("llm-context");
          await mode.press("Tab");
          const siblingWrite = await gateway.waitForRequest("config.set", {
            after: writesBeforeSibling,
          });
          expect(JSON.parse(String(asRecord(siblingWrite.params).raw))).toEqual(
            configWithSearch({
              apiKey: width === 1174 ? { ...changedRef, id: "/search/failed" } : changedRef,
              mode: "llm-context",
            }),
          );
        },
      );
    },
  );
});
