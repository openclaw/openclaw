/* @vitest-environment jsdom */

import { expect, it, vi } from "vitest";
import { useMockCleanup } from "../../test-helpers/mock-cleanup.ts";
import { capability, loginOption } from "../../test-helpers/model-providers.ts";
import { waitForSolid } from "../../test-helpers/solid-settle.ts";
import { loginHarness } from "./model-providers-page.login.test-support.ts";
import {
  appendPage,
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
        loginOptions: [loginOption("plan/browser", "plan", "Plan sign-in", "oauth")],
      }),
    ],
  });
  const { request } = harness;
  const originalRequest = request.getMockImplementation()!;
  request.mockImplementation(async (method, ...args) =>
    method === "config.get"
      ? { config: { agents: { defaults: {} } }, hash: "hash", valid: true }
      : originalRequest(method, ...args),
  );
  return harness;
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

it("keeps the question after a free sign-in is saved but its model did not reply", async () => {
  const { context, request, answer } = startHarness();
  const page = appendPage(context);
  try {
    await answerQuestion(page, "No, start free");
    await waitForSolid(() =>
      expect(request.mock.calls as unknown[][]).toContainEqual(
        expect.arrayContaining([
          "models.authLogin",
          expect.objectContaining({ authChoice: "example/free", selectModel: true }),
        ]),
      ),
    );
    await submitCredential(page);
    answer.resolve({
      done: true,
      status: "error",
      error: "Your sign-in is saved. The model check failed.",
      activationRejection: { disposition: "rejected-before-promotion", status: "rate_limit" },
    });
    await waitForSolid(() => expect(page.textContent).toContain("The model check failed."));
    expect(page.querySelector(question)).not.toBeNull();
  } finally {
    unmountPage(page);
  }
});
