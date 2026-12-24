/* @vitest-environment jsdom */

import { expect, it, vi } from "vitest";
import type { ModelAuthStatusResult } from "../../api/types.ts";
import { useMockCleanup } from "../../test-helpers/mock-cleanup.ts";
import { capability, loginOption } from "../../test-helpers/model-providers.ts";
import { waitForSolid } from "../../test-helpers/solid-settle.ts";
import { loginHarness } from "./model-providers-page.login.test-support.ts";
import {
  appendPage,
  createAuthStatus,
  type ModelProvidersPageTestElement,
  submitCredential,
  unmountPage,
} from "./model-providers-page.test-support.tsx";

useMockCleanup({ clearBody: true });

const question = "[data-models-how-to-start]";
const catalogProvider = (id: string) => `[data-models-catalog-provider="${id}"]`;

function startHarness() {
  vi.spyOn(window, "open").mockReturnValue(null);
  const harness = loginHarness({
    capabilities: [
      capability("example", {
        apiKeySupported: true,
        quickApiKeySetup: true,
        loginOptions: [
          loginOption("example/browser", "example", "Example sign-in", "oauth", { featured: true }),
          loginOption("example/free", "example", "Example free models", "oauth", { free: true }),
        ],
      }),
      capability("plan", {
        loginOptions: [
          loginOption("plan/browser", "plan", "Plan sign-in", "oauth", { featured: true }),
        ],
      }),
    ],
  });
  const { request } = harness;
  const originalRequest = request.getMockImplementation()!;
  let saved = false;
  request.mockImplementation(async (method, ...args) => {
    if (method === "config.get") {
      return { config: { agents: { defaults: {} } }, hash: "hash", valid: true };
    }
    const response = await originalRequest(method, ...args);
    return method === "models.authStatus" && saved
      ? {
          ...(response as ModelAuthStatusResult),
          providers: createAuthStatus([
            {
              provider: "example",
              displayName: "Example provider",
              profiles: [{ profileId: "example:default", type: "api_key", status: "ok" }],
            },
          ]).providers,
        }
      : response;
  });
  const logins = () =>
    (request.mock.calls as unknown[][])
      .filter(([method]) => method === "models.authLogin")
      .map(([, params]) => params);
  return { ...harness, logins, saveAccount: () => (saved = true) };
}

async function answerQuestion(page: ModelProvidersPageTestElement, answer: string) {
  const row = () =>
    [...page.querySelectorAll<HTMLElement>(`${question} button`)].find((button) =>
      button.textContent?.includes(answer),
    );
  await waitForSolid(() => expect(row()).toBeDefined());
  row()!.click();
  await page.updateComplete;
}

it("asks how to start before listing providers, and lets the person change the answer", async () => {
  const page = appendPage(startHarness().context);
  try {
    await waitForSolid(() => expect(page.querySelector(question)).not.toBeNull());
    expect(page.querySelector(catalogProvider("example"))).toBeNull();
    expect(page.querySelector(question)?.textContent).toContain("daily limit");

    await answerQuestion(page, "I have an API key");
    await waitForSolid(() => expect(page.querySelector(catalogProvider("example"))).not.toBeNull());
    expect(page.querySelector(catalogProvider("plan"))).toBeNull();

    page.querySelector<HTMLElement>("[data-models-start-back]")!.click();
    await waitForSolid(() => expect(page.querySelector(question)).not.toBeNull());

    await answerQuestion(page, "Yes, use my subscription");
    await waitForSolid(() => expect(page.querySelector(catalogProvider("plan"))).not.toBeNull());
  } finally {
    unmountPage(page);
  }
});

it("asks again after a saved free sign-in fails its first reply, and retries directly", async () => {
  const { context, answer, logins, saveAccount } = startHarness();
  const page = appendPage(context);
  const freeSignIn = expect.objectContaining({ authChoice: "example/free", selectModel: true });
  try {
    await answerQuestion(page, "No, start free");
    await waitForSolid(() => expect(logins()).toEqual([freeSignIn]));
    await waitForSolid(() => expect(page.querySelector(".wizard-step__form")).not.toBeNull());
    await submitCredential(page);
    saveAccount();
    answer.resolve({
      done: true,
      status: "error",
      error: "Your sign-in is saved. The model check failed.",
      activationRejection: { disposition: "rejected-before-promotion", status: "rate_limit" },
    });
    await waitForSolid(() =>
      expect(page.querySelector(".model-setup-wizard")?.textContent).toContain(
        "The model check failed.",
      ),
    );
    [...page.querySelectorAll<HTMLElement>(".model-setup-wizard button")]
      .find((button) => button.textContent?.trim() === "Close")!
      .click();
    await waitForSolid(() => expect(page.querySelector(".model-setup-wizard")).toBeNull());

    await answerQuestion(page, "No, start free");
    await waitForSolid(() => expect(logins()).toEqual([freeSignIn, freeSignIn]));
  } finally {
    unmountPage(page);
  }
});
