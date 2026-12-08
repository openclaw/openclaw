import { createHmac } from "node:crypto";
import { writeFileSync } from "node:fs";
import { readFile, writeFile } from "node:fs/promises";
import path from "node:path";
import type { Locator, Page } from "playwright";
import { expect, it } from "vitest";
import { waitForControlUiDocument } from "../../../src/commands/control-ui-handoff.ts";
import { createDeferred } from "../../../test/helpers/promise.ts";
import { waitForControlUiGatewayReady } from "../test-helpers/control-ui-e2e-readiness.ts";
import {
  createModelChatUpstream,
  createModelGatewayFixture,
} from "./model-gateway.test-support.ts";

const requests: { hasAuth: boolean; accepted?: boolean }[] = [];
let expectedApiKey = "hf_synthetic_setup_proof_only";
const fixture = createModelGatewayFixture({
  name: "Saved secrets during provider setup",
  instanceName: "saved-secret-setup",
  createUpstream: () =>
    createModelChatUpstream("openai/gpt-oss-120b", requests, () => expectedApiKey),
  env: (base) => {
    const transport = path.join(suite.artifactDir, "provider-transport.mjs");
    writeFileSync(
      transport,
      `const originalFetch = globalThis.fetch;
      globalThis.fetch = (input, init) => {
        const url = new URL(typeof input === "string" || input instanceof URL ? input : input.url);
        if (["router.huggingface.co", "huggingface.co"].includes(url.hostname)) {
          const { dispatcher, ...options } = init ?? {};
          return originalFetch(new Request(${JSON.stringify(base)} + url.pathname + url.search, input instanceof Request ? input : undefined), options);
        }
        if (["127.0.0.1", "localhost"].includes(url.hostname)) return originalFetch(input, init);
        throw new Error("Unexpected external request in saved-secret proof");
      };
      globalThis.fetch.mock = {};
    `,
    );
    return {
      NODE_OPTIONS: `${process.env.NODE_OPTIONS ?? ""} --import=${transport}`,
      HF_TOKEN: undefined,
      HUGGINGFACE_HUB_TOKEN: undefined,
      TWILIO_AUTH_TOKEN: undefined,
      TWILIO_ACCOUNT_SID: undefined,
      TWILIO_PHONE_NUMBER: undefined,
      TWILIO_SMS_FROM: undefined,
      TWILIO_MESSAGING_SERVICE_SID: undefined,
      OPENCLAW_SKIP_CHANNELS: undefined,
      OPENCLAW_SKIP_PROVIDERS: undefined,
    };
  },
  config: (base) => ({
    gateway: { controlUi: { enabled: true, root: path.resolve("dist/control-ui") } },
    agents: { entries: { main: {} } },
    channels: { sms: { enabled: true } },
    secrets: {
      defaults: { store: "team-store" },
      providers: { "team-store": { source: "store" } },
    },
    plugins: {
      allow: ["huggingface", "sms"],
      entries: { huggingface: { enabled: true }, sms: { enabled: true } },
    },
    models: { providers: { huggingface: { baseUrl: base + "/v1", api: "openai-completions" } } },
  }),
});
const { suite } = fixture;
function button(root: Page | Locator, name: string | RegExp) {
  return root.getByRole("button", { name, exact: true });
}

async function interceptGateway(
  page: Page,
  methods: string[],
  failure: (method: string) => string | undefined | Promise<string | undefined>,
) {
  const writes: { method: string; params: unknown }[] = [];
  await page.routeWebSocket(
    (url) => url.host === new URL(suite.server.baseUrl).host,
    (socket) => {
      const server = socket.connectToServer();
      socket.onMessage(async (message) => {
        const frame = JSON.parse(message.toString());
        if (methods.includes(frame.method)) {
          writes.push({ method: frame.method, params: frame.params });
        }
        const error = await failure(frame.method);
        if (error) {
          socket.send(
            JSON.stringify({
              type: "res",
              id: frame.id,
              ok: false,
              error: { code: "UNAVAILABLE", message: error },
            }),
          );
        } else {
          server.send(message);
        }
      });
    },
  );
  return writes;
}

async function storeToken(name: string, value: string) {
  const valueFile = path.join(suite.artifactDir, "synthetic-token.txt");
  await writeFile(valueFile, value);
  const saved = await fixture.instance.cli([
    "secrets",
    "store",
    "set",
    name,
    "--kind",
    "secret",
    "--value-file",
    valueFile,
  ]);
  expect(saved.code, saved.stderr).toBe(0);
}

async function openSms(page: Page) {
  await page
    .locator("button.channels-item, button.channels-item__detail")
    .filter({ has: page.locator('.settings-row__title:text-is("SMS")') })
    .click();
  const form = page.locator("#channel-config-sms");
  await form.waitFor();
  return form.locator(".cfg-map").first();
}

async function openHuggingFace(page: Page) {
  await page.locator("[data-models-catalog-search]").fill("Hugging Face");
  await button(page, "Connect: Hugging Face").click();
  const keyChoice = button(page, /^Hugging Face API key/);
  if (await keyChoice.count()) {
    await keyChoice.click();
  }
  const dialog = page.locator("[data-models-key-dialog]");
  await dialog.waitFor();
  return dialog;
}
suite.define(() => {
  it("selects a protected Hugging Face reference only on Save and verifies a model reply", async () => {
    await storeToken("HUGGINGFACE_HUB_TOKEN", expectedApiKey);
    const readiness = await waitForControlUiDocument({
      url: suite.server.baseUrl,
      timeoutMs: 90_000,
    });
    expect(readiness.ready, JSON.stringify(readiness)).toBe(true);
    await suite.withPage(
      { locale: "en-US", serviceWorkers: "block", viewport: { width: 1280, height: 900 } },
      async ({ page }) => {
        let metadataFault = true;
        const metadataGate = createDeferred();
        const writes = await interceptGateway(
          page,
          ["models.authSetApiKey", "secrets.store.set"],
          async (method) => {
            if (method === "secrets.store.references" && metadataFault) {
              await metadataGate.promise;
              return "Could not list saved secret references.";
            }
            return undefined;
          },
        );
        await page.goto(await fixture.open("settings/secrets"));
        await waitForControlUiGatewayReady(page);
        for (const name of ["HF_TOKEN", "CUSTOM_HF_TOKEN"]) {
          await page
            .locator("openclaw-secrets-page")
            .getByRole("button", { name: "Add", exact: true })
            .click();
          const addSecret = page.locator('openclaw-modal-dialog[label="Add secret"]');
          await addSecret.getByLabel("Name", { exact: true }).fill(name);
          await addSecret.getByLabel("Value", { exact: true }).fill(expectedApiKey);
          await addSecret.getByLabel("Name", { exact: true }).press("Enter");
          await page.getByRole("listitem", { name, exact: true }).waitFor();
        }
        expect(writes).toEqual(
          ["HF_TOKEN", "CUSTOM_HF_TOKEN"].map((name) => ({
            method: "secrets.store.set",
            params: expect.objectContaining({ name, kind: "secret" }),
          })),
        );
        writes.length = 0;
        await page.goto(new URL("settings/model-providers", suite.server.baseUrl).href);
        await waitForControlUiGatewayReady(page);
        let dialog = await openHuggingFace(page);
        const picker = button(dialog, "Choose a saved secret");
        expect(await picker.count()).toBe(1);
        await picker.click();
        const popup = page.getByRole("dialog", { name: "Choose a saved secret", exact: true });
        await popup.getByRole("status").waitFor();

        metadataGate.resolve();
        await popup
          .getByText("Could not list saved secret references.", { exact: false })
          .waitFor();

        metadataFault = false;
        await button(popup, "Retry").click();
        await button(popup, "HF_TOKEN Exact match").waitFor();
        await dialog
          .getByRole("checkbox", {
            name: "Save to shared Secrets and use its reference",
            exact: true,
          })
          .waitFor();
        const names = await popup.locator(".credential-field__entry code").allTextContents();
        expect(names.slice(0, 2)).toEqual(["HF_TOKEN", "HUGGINGFACE_HUB_TOKEN"]);
        expect(names).toContain("CUSTOM_HF_TOKEN");
        expect(writes).toEqual([]);

        for (const width of [400, 820]) {
          await page.setViewportSize({ width, height: 900 });
        }
        await page.setViewportSize({ width: 1280, height: 900 });
        await popup.getByLabel("Find a saved secret by name").fill("NO_MATCH");
        await popup.getByText("No matching saved secrets. Enter a new token instead.").waitFor();

        await popup.getByLabel("Find a saved secret by name").fill("");
        await page.keyboard.press("Escape");
        expect(writes).toEqual([]);
        await picker.click();
        await popup.getByLabel("Find a saved secret by name").fill("CUSTOM_HF");
        await button(popup, "CUSTOM_HF_TOKEN").click();
        expect(await dialog.locator(".credential-field__reference").textContent()).toContain(
          "CUSTOM_HF_TOKEN",
        );
        expect(await dialog.locator('input[type="password"]').count()).toBe(0);
        await button(dialog, "Cancel").click();
        expect(writes).toEqual([]);
        dialog = await openHuggingFace(page);
        await button(dialog, "Choose a saved secret").click();
        const selected = button(page, "HF_TOKEN Exact match");
        for (
          let tabs = 0;
          tabs < 8 && !(await selected.evaluate((element) => element === document.activeElement));
          tabs++
        ) {
          await page.keyboard.press("Tab");
        }
        expect(await selected.evaluate((element) => element === document.activeElement)).toBe(true);
        await page.keyboard.press("Enter");
        expect(writes).toEqual([]);

        await button(dialog, "Choose a saved secret").click();
        await button(page, "Enter a new token").click();
        const saveShared = dialog.getByRole("checkbox", {
          name: "Save to shared Secrets and use its reference",
          exact: true,
        });
        expect(await saveShared.isChecked()).toBe(false);
        await dialog.getByLabel("API key", { exact: true }).fill("hf_synthetic_rejected");
        await button(dialog, "Save provider").click();
        await dialog
          .getByText(/The provider didn.t accept this key\. Enter a different one\./)
          .waitFor();
        expect(writes.map((entry) => entry.method)).toEqual(["models.authSetApiKey"]);
        expect(writes[0]?.params).toMatchObject({ apiKey: "hf_synthetic_rejected" });
        await saveShared.check();
        await dialog
          .getByText(
            "This name already exists. Use that entry or choose a different name; it will not be replaced.",
          )
          .waitFor();

        await dialog.getByLabel("Secret name", { exact: true }).fill("");
        expect(await saveShared.isChecked()).toBe(true);
        expect(await dialog.getByLabel("API key", { exact: true }).inputValue()).toBe(
          "hf_synthetic_rejected",
        );
        await dialog.getByLabel("Secret name", { exact: true }).fill("BROKEN_HF_TOKEN");

        await button(dialog, "Save provider").click();
        await dialog.getByText(/Saved BROKEN_HF_TOKEN in this Gateway’s shared Secrets/).waitFor();
        expect(await button(dialog, /^Start a new chat with /).count()).toBe(0);
        expect(await dialog.locator(".credential-field__reference").textContent()).toContain(
          "BROKEN_HF_TOKEN",
        );

        await button(dialog, "Choose a saved secret").click();
        await button(page, "HF_TOKEN Exact match").click();
        await button(dialog, "Save provider").click();
        await button(dialog, /^Start a new chat with /).waitFor({ timeout: 30_000 });
        expect(writes.map((entry) => entry.method)).toEqual([
          "models.authSetApiKey",
          "secrets.store.set",
          "models.authSetApiKey",
          "models.authSetApiKey",
        ]);
        expect(writes[1]?.params).toEqual({
          name: "BROKEN_HF_TOKEN",
          value: "hf_synthetic_rejected",
          kind: "secret",
          ifAbsent: true,
        });
        expect(writes[2]?.params).toMatchObject({
          apiKey: { source: "store", provider: "team-store", id: "BROKEN_HF_TOKEN" },
        });
        expect(writes[3]?.params).toEqual({
          provider: "huggingface",
          agentId: "main",
          apiKey: { source: "store", provider: "team-store", id: "HF_TOKEN" },
        });
        expect(requests.length).toBeGreaterThan(0);
        expect(requests.every((request) => request.hasAuth)).toBe(true);
        expect(await readFile(fixture.instance.configPath, "utf8")).not.toContain(
          "hf_synthetic_setup_proof_only",
        );

        expectedApiKey = "hf_synthetic_rotated_setup_token";
        await storeToken("HF_TOKEN", expectedApiKey);
        await button(dialog, /^Start a new chat with /).click();
        await page.getByRole("textbox", { name: "Chat composer", exact: true }).fill("Hello");
        await button(page, "Send message").click();
        await page
          .locator(".chat-group.assistant .chat-bubble")
          .getByText("pong", { exact: true })
          .first()
          .waitFor({ timeout: 30_000 });
        expect(requests.filter((request) => request.accepted).length).toBeGreaterThanOrEqual(2);
      },
    );
  }, 120_000);
  it("saves a new SMS account token once and reuses its reference for a second account", async () => {
    await suite.withPage(
      { locale: "en-US", serviceWorkers: "block", viewport: { width: 1280, height: 900 } },
      async ({ page }) => {
        let rejectPatch = true;
        const writes = await interceptGateway(
          page,
          ["config.patch", "secrets.store.set"],
          (method) => {
            if (method === "config.patch" && rejectPatch) {
              rejectPatch = false;
              return "Synthetic settings-write interruption";
            }
            return undefined;
          },
        );
        await page.goto(await fixture.open("settings/channels"));
        await waitForControlUiGatewayReady(page);
        const accounts = await openSms(page);
        const token = "synthetic_twilio_proof_only";
        for (const index of [1, 2]) {
          await button(accounts, "Add").first().click();
          for (const [label, value] of [
            [/account sid/i, "AC" + "0".repeat(32)],
            [/from number/i, index === 1 ? "+15005550006" : "+15005550007"],
            [/public webhook url/i, `https://sms-proof.invalid/sms-proof/${index}`],
            [/webhook path/i, `/sms-proof/${index}`],
          ] as const) {
            await accounts.getByLabel(label).last().fill(value);
          }
          const enabled = accounts.getByRole("switch", { name: "Enabled", exact: true }).last();
          await enabled.check();
          if (index === 1) {
            await accounts
              .getByLabel(/Twilio auth token/i)
              .last()
              .fill(token);
            const optIn = accounts
              .getByRole("checkbox", {
                name: "Save to shared Secrets and use its reference",
                exact: true,
              })
              .last();
            expect(await optIn.isChecked()).toBe(false);
            await optIn.check();
            expect(await accounts.getByLabel("Secret name", { exact: true }).inputValue()).toBe(
              "TWILIO_AUTH_TOKEN",
            );
            expect(writes).toEqual([]);
            const key = accounts.getByLabel("Key: custom-1", { exact: true });
            await key.fill("proof-first");
            await key.press("Tab");
            expect(await optIn.isChecked()).toBe(true);

            await page.locator('button[form="channel-config-sms"][type="submit"]').click();
            const feedback = page.locator(".channels-detail__feedback");
            await feedback
              .getByText(/Saved TWILIO_AUTH_TOKEN in this Gateway’s shared Secrets/)
              .waitFor();
            await feedback.getByText(/Synthetic settings-write interruption/).waitFor();
            const rejected = JSON.parse(await readFile(fixture.instance.configPath, "utf8"));
            expect(rejected.channels.sms.accounts?.["proof-first"]).toBeUndefined();
          } else {
            await button(accounts, "Choose a saved secret").last().click();
            const popup = page.getByRole("dialog", { name: "Choose a saved secret", exact: true });
            await button(popup, "TWILIO_AUTH_TOKEN Exact match").waitFor();

            await button(popup, "TWILIO_AUTH_TOKEN Exact match").click();
            expect(
              await accounts.locator(".credential-field__reference").last().textContent(),
            ).toContain("TWILIO_AUTH_TOKEN");
          }
          await page.locator('button[form="channel-config-sms"][type="submit"]').click();
          await expect
            .poll(
              async () => {
                const config = JSON.parse(await readFile(fixture.instance.configPath, "utf8"));
                return config.channels.sms.accounts?.[index === 1 ? "proof-first" : "custom-1"]
                  ?.authToken;
              },
              { timeout: 15_000 },
            )
            .toEqual({ source: "store", provider: "team-store", id: "TWILIO_AUTH_TOKEN" });
          await page
            .locator('button[form="channel-config-sms"][type="submit"]')
            .waitFor({ state: "detached" });
        }
        expect(writes.filter((entry) => entry.method === "secrets.store.set")).toEqual([
          {
            method: "secrets.store.set",
            params: { name: "TWILIO_AUTH_TOKEN", value: token, kind: "secret", ifAbsent: true },
          },
        ]);
        expect(await readFile(fixture.instance.configPath, "utf8")).not.toContain(token);
        const selected = accounts.locator(".credential-field__reference").last();
        await expect.poll(() => selected.textContent()).toContain("TWILIO_AUTH_TOKEN");
        await page.reload();
        await waitForControlUiGatewayReady(page);
        await openSms(page);
        await expect.poll(() => selected.textContent()).toContain("TWILIO_AUTH_TOKEN");

        for (const index of [1, 2]) {
          const callbackForm = new URLSearchParams({
            AccountSid: "AC" + "0".repeat(32),
            MessageSid: "SM" + String(index).repeat(32),
            MessageStatus: "delivered",
          });
          callbackForm.sort();
          const expectedSignature = createHmac("sha1", token)
            .update(
              `https://sms-proof.invalid/sms-proof/${index}` +
                [...callbackForm].map(([key, value]) => key + value).join(""),
            )
            .digest("base64");
          const url = new URL(`sms-proof/${index}`, suite.server.baseUrl);
          const post = (signature: string) =>
            fetch(url, {
              method: "POST",
              headers: {
                "content-type": "application/x-www-form-urlencoded",
                "x-twilio-signature": signature,
              },
              body: callbackForm.toString(),
            });
          await expect
            .poll(
              async () => {
                const response = await post("invalid-fixture-signature");
                await response.arrayBuffer();
                return response.status;
              },
              { timeout: 15_000 },
            )
            .toBe(403);
          const accepted = await post(expectedSignature);
          expect(accepted.status).toBe(200);
          expect(await accepted.text()).toContain("Response");
        }
      },
    );
  }, 120_000);
});
