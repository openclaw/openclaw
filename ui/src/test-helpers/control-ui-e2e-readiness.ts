import { availableParallelism } from "node:os";
import type { Locator, Page } from "playwright";
import type { MockGatewayWindow } from "./control-ui-e2e-contract.ts";

const loadedWaitTimeoutMs = 30_000;

export let controlUiE2eWaitTimeoutMs =
  process.env.CI === "true" || process.env.GITHUB_ACTIONS === "true" || availableParallelism() <= 4
    ? loadedWaitTimeoutMs
    : 10_000;

export function extendControlUiE2eWaitTimeoutForSourceServer(): void {
  controlUiE2eWaitTimeoutMs = loadedWaitTimeoutMs;
}

export async function waitForControlUiInitialRoster(
  page: Page,
  timeout = controlUiE2eWaitTimeoutMs,
): Promise<void> {
  try {
    await page
      .waitForFunction(
        () => {
          if (document.readyState === "loading") {
            return false;
          }
          if (!document.querySelector("openclaw-app")) {
            return true;
          }
          const readiness = window.openclawControlUi?.snapshot();
          const offline =
            (window as MockGatewayWindow).openclawControlUiE2eGateway?.online === false;
          return readiness?.ready || (offline && readiness?.booted === true);
        },
        undefined,
        { timeout },
      )
      .then((ready) => ready.dispose());
  } catch (cause) {
    throw new Error(
      "Control UI initial roster did not finish loading and rendering. For intentional pre-roster scenarios, set awaitInitialRoster: false in installMockGateway.",
      { cause },
    );
  }
}

export function installControlUiRosterNavigationWait(page: Page): void {
  const goto = page.goto.bind(page);
  const reload = page.reload.bind(page);
  const afterRoster = async (navigation: ReturnType<Page["goto"]>) => {
    const response = await navigation;
    await waitForControlUiInitialRoster(page);
    return response;
  };
  page.goto = async (...args) => afterRoster(goto(...args));
  page.reload = async (...args) => afterRoster(reload(...args));
}

export async function waitForControlUiGatewayReady(page: Page, timeout?: number): Promise<void> {
  await page.waitForFunction(
    () => window.openclawControlUi?.snapshot().gatewayPhase === "connected",
    undefined,
    { timeout },
  );
}

export async function waitForControlUiGatewayReconnecting(page: Page): Promise<void> {
  await Promise.all([
    page.waitForFunction(
      () => window.openclawControlUi?.snapshot().gatewayPhase === "reconnecting",
      undefined,
      { timeout: controlUiE2eWaitTimeoutMs },
    ),
    page
      .getByRole("button", { name: /Reconnecting/ })
      .or(page.locator(".gateway-status__label:visible", { hasText: "Reconnecting" }))
      .first()
      .waitFor({ state: "visible", timeout: controlUiE2eWaitTimeoutMs }),
  ]);
}

export async function waitForControlUiTerminalReady(page: Page): Promise<void> {
  await page.waitForFunction(
    () => window.openclawControlUi?.snapshot().terminalActivationReady === true,
  );
}

export async function waitForConfirmModal(
  page: Page,
  modal: Locator = page.locator("openclaw-modal-dialog").last(),
): Promise<Locator> {
  const dialog = modal.locator("dialog[open]");
  await dialog.waitFor({ state: "visible", timeout: controlUiE2eWaitTimeoutMs });
  const element = await dialog.elementHandle();
  try {
    await page
      .waitForFunction(
        (target) => target !== null && getComputedStyle(target).opacity === "1",
        element,
        { timeout: controlUiE2eWaitTimeoutMs },
      )
      .then((settled) => settled.dispose());
  } finally {
    await element?.dispose();
  }
  return modal;
}

export async function answerConfirmModal(page: Page, title: string | RegExp, button: string) {
  const has = page.getByRole("dialog", { name: title, exact: true });
  const modals = page.locator("openclaw-modal-dialog").filter({ has });
  const modal = await waitForConfirmModal(page, modals);
  await modal.getByRole("button", { name: button, exact: true }).click();
}
