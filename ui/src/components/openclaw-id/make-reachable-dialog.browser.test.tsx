import "../../styles.css";
import "../modal-dialog.tsx";
import { afterEach, expect, it, onTestFinished, vi } from "vitest";
import { page, userEvent } from "vitest/browser";
import {
  formatEd25519PublicKey,
  formatIrohEndpointKey,
  generateEd25519Signer,
} from "../../../../packages/openclaw-id-protocol/src/index.ts";
import type { GatewayBrowserClient } from "../../api/gateway.ts";
import { requestResult, transactionComplete } from "../../lib/chat/control-ui-database.runtime.ts";
import { startOpenClawIdFeatureLifetime } from "../../lib/openclaw-id/feature-lifetime.ts";
import type { OpenClawIdPublication } from "../../lib/openclaw-id/types.ts";
import "../../lib/toast-host.tsx";
import { showMakeReachableDialog } from "./make-reachable-dialog.tsx";

let endFeature = () => {};
let clawId: string;
let storedDevice = false;

afterEach(async () => {
  endFeature();
  vi.restoreAllMocks();
  if (storedDevice) {
    const db = await requestResult(indexedDB.open("openclaw-id", 1));
    try {
      const transaction = db.transaction("owner-devices", "readwrite");
      transaction.objectStore("owner-devices").delete(clawId);
      await transactionComplete(transaction);
    } finally {
      db.close();
    }
  }
});

it("retains the setup anchor and gates controls through publication", async () => {
  const toastHost = document.body.appendChild(document.createElement("openclaw-toast-host"));
  onTestFinished(() => toastHost.remove());
  endFeature = startOpenClawIdFeatureLifetime();
  clawId = crypto.randomUUID();
  storedDevice = false;
  const key = await generateEd25519Signer();
  const commit = Promise.withResolvers<{ publication: OpenClawIdPublication }>();
  const request = vi.fn(async (_method: string, params: { action?: string; name?: string }) => {
    if (params.action === "check_name") {
      return { name: params.name, hostname: "studio-test.claws.test", available: true };
    }
    if (params.action === "prepare") {
      return {
        claw_id: clawId,
        hostname: "studio-test.claws.test",
        k_srv: formatIrohEndpointKey(key.publicKey),
        k_gw: formatEd25519PublicKey(key.publicKey),
        binding_seq: 1,
        root_epoch: 1,
      };
    }
    if (params.action === "commit") {
      storedDevice = true;
      return commit.promise;
    }
    return { status: { state: "on", tunnel: { state: "running", relayOnline: true } } };
  });
  const done = showMakeReachableDialog({
    client: { request } as unknown as GatewayBrowserClient,
    loaderDomain: "claws.test",
  });
  const dialog = await vi.waitFor(() => {
    const element = document.querySelector<HTMLDialogElement>("dialog[open]");
    expect(element).not.toBeNull();
    return element!;
  });
  await vi.waitFor(() =>
    expect(
      dialog
        .getAnimations()
        .some((animation) => animation.pending || animation.playState === "running"),
    ).toBe(false),
  );
  const body = dialog.querySelector<HTMLElement>(".oc-dialog__body")!;
  const title = dialog.querySelector("h2")!;
  const top = title.getBoundingClientRect().top;
  const close = dialog.querySelector<HTMLButtonElement>(".oc-dialog__close")!;
  const closeWidth = close.getBoundingClientRect().width;
  await userEvent.fill(page.getByRole("textbox", { name: "Link code", exact: true }), "test-code");
  await userEvent.fill(page.getByRole("textbox", { name: "Claw name", exact: true }), "studio");
  await userEvent.tab();
  await expect.element(page.getByText(/Available:.*studio-test/)).toBeVisible();

  await userEvent.click(page.getByRole("button", { name: "Continue", exact: true }));
  await expect.element(page.getByRole("checkbox")).toBeVisible();
  expect(title.getBoundingClientRect().top).toBe(top);
  vi.spyOn(window, "open").mockReturnValue(null);
  await userEvent.click(page.getByRole("button", { name: "Print or save as PDF", exact: true }));
  const alert = page.getByRole("alert");
  const exportFailure =
    "Couldn’t save the recovery kit that way. Choose another option, such as Download as text file.";
  await expect.element(alert.getByText(exportFailure, { exact: true })).toBeVisible();
  expect(body.textContent).not.toContain(exportFailure);
  expect(title.getBoundingClientRect().top).toBe(top);
  const saved = page.getByRole("checkbox");
  await expect.element(saved).not.toBeChecked();
  const { innerWidth, innerHeight } = window;
  await page.viewport(1280, 360);
  const footer = body.querySelector("openclaw-modal-actions")!;
  const box = (element: Element) => element.getBoundingClientRect();
  body.scrollTop += box(saved.element()).top - box(footer).top - 10;
  const covered = box(saved.element());
  expect(covered.top).toBeGreaterThan(box(footer).top);
  expect(covered.right).toBeLessThan(box(footer.querySelector("button")!).left);
  expect(document.elementFromPoint(covered.left + 5, covered.top + 5)).toBe(footer);
  await page.viewport(innerWidth, innerHeight);
  await userEvent.click(alert.getByRole("button", { name: "Dismiss", exact: true }));
  await expect.element(alert).not.toBeInTheDocument();
  await userEvent.click(saved);
  await userEvent.click(page.getByRole("button", { name: "Continue", exact: true }));
  await vi.waitFor(() =>
    expect(request.mock.calls.some(([, params]) => params.action === "commit")).toBe(true),
  );
  expect(dialog.querySelector(".oc-dialog__close")).toBe(close);
  expect(close.disabled).toBe(true);
  expect(close.getBoundingClientRect().width).toBe(closeWidth);
  await vi.waitFor(() => expect(getComputedStyle(close).opacity).toBe("0"));
  expect(getComputedStyle(close).pointerEvents).toBe("none");

  const detail = `HTTP 503. ${"Discovery is temporarily unavailable. ".repeat(5)}`;
  commit.resolve({
    publication: { state: "failed", code: "unavailable", message: detail, retryable: true },
  });
  const warning = page.getByRole("button", { name: /This claw will keep trying/ });
  await expect.element(warning).toBeVisible();
  await expect.element(page.getByRole("tooltip", { includeHidden: true })).not.toBeVisible();
  await userEvent.hover(warning);
  await expect.element(page.getByRole("tooltip", { includeHidden: true })).toBeVisible();
  await userEvent.hover(page.getByRole("tooltip", { includeHidden: true }));
  await expect.element(page.getByText(detail, { exact: true })).toBeVisible();
  await userEvent.click(warning);
  await userEvent.hover(page.getByRole("button", { name: "Close", exact: true }).last());
  await expect.element(page.getByRole("tooltip", { includeHidden: true })).toBeVisible();
  await userEvent.click(warning);
  await expect.element(page.getByRole("tooltip", { includeHidden: true })).not.toBeVisible();
  await userEvent.tab();
  await userEvent.tab({ shift: true });
  await expect.element(page.getByRole("tooltip", { includeHidden: true })).toBeVisible();
  await userEvent.tab();
  await expect.element(page.getByText(detail, { exact: true })).toHaveFocus();
  await userEvent.hover(page.getByRole("button", { name: "Close", exact: true }).last());
  await userEvent.tab();
  await expect.element(page.getByRole("tooltip", { includeHidden: true })).not.toBeVisible();
  await userEvent.tab({ shift: true });
  await expect.element(warning).toHaveFocus();
  await userEvent.tab();
  await expect.element(page.getByText(detail, { exact: true })).toHaveFocus();
  await userEvent.keyboard("{Escape}");
  await expect.element(page.getByRole("tooltip", { includeHidden: true })).not.toBeVisible();
  await expect.element(page.getByRole("dialog", { name: "Turn on remote access" })).toBeVisible();
  expect(title.getBoundingClientRect().top).toBe(top);
  const finish = page.getByRole("button", { name: "Close", exact: true }).last();
  await userEvent.click(finish);
  expect(await done).toBe(true);
});
