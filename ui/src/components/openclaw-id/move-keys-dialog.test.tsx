/* @vitest-environment jsdom */
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import type { GatewayBrowserClient } from "../../api/gateway.ts";
import { startOpenClawIdFeatureLifetime } from "../../lib/openclaw-id/feature-lifetime.ts";
import type { RebindCommitResult } from "../../lib/openclaw-id/rebind.ts";
import * as toast from "../../lib/toast.ts";
import { cleanupSolid } from "../../test-helpers/mount-solid.ts";
import { showMoveKeysDialog } from "./move-keys-dialog.tsx";

const invalidRecoveryCode = "NOT A RECOVERY CODE";
const unavailableLookupPlaceholder = "DISPLAY PLACEHOLDER, NOT A RECOVERY CODE";
const lowSequencePlaceholder = "SECOND DISPLAY PLACEHOLDER, NOT A RECOVERY CODE";
const missingLinkPlaceholder = "MISSING LINK FIXTURE, NOT A RECOVERY CODE";
const retryNotice = "OpenClaw couldn’t verify the keys for this Claw. Select Check to try again.";

// Kit signing is covered by rebind.test.ts; hold commit settlement to exercise dismissal.
const commit = vi.hoisted(() => ({
  reject: (_error: Error) => {},
  release: (_result: RebindCommitResult) => {},
  calls: [] as string[],
}));
vi.mock("../../lib/openclaw-id/rebind.ts", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../lib/openclaw-id/rebind.ts")>()),
  prepareRebind: async ({ kitText }: { kitText: string }) => {
    if (kitText === invalidRecoveryCode) {
      return { ok: false, code: "bad_kit" };
    }
    if (kitText === unavailableLookupPlaceholder) {
      return { ok: false, code: "published_unavailable" };
    }
    if (kitText === lowSequencePlaceholder) {
      return { ok: false, code: "binding_seq_too_low" };
    }
    if (kitText === missingLinkPlaceholder) {
      throw Object.assign(new Error("this claw is not linked"), {
        details: { code: "not_linked" },
      });
    }
    return {
      ok: true,
      plan: {
        hostname: "studio.example.test",
        code: "c",
        binding: {},
        root: "ROOT",
        bindingSeq: { from: 1, to: 2 },
        endpoint: { from: "A", to: "B" },
        gateway: { from: "C", to: "D" },
      },
    };
  },
  commitRebind: () =>
    new Promise<RebindCommitResult>((resolve, reject) => {
      commit.reject = reject;
      commit.calls.push("commit");
      commit.release = resolve;
    }),
  cancelRebind: async () => commit.calls.push("cancel"),
}));

const signedIn = { sub: "s", email: null, name: null, exp: 4_102_444_800, idToken: "t" };
let endFeature = () => {};
beforeEach(() => {
  commit.calls.length = 0;
  localStorage.clear();
  localStorage.setItem("openclaw.openclawId.account", JSON.stringify(signedIn));
  window.dispatchEvent(new StorageEvent("storage", { key: "openclaw.openclawId.account" }));
  endFeature = startOpenClawIdFeatureLifetime();
});
afterEach(() => {
  endFeature();
  cleanupSolid();
  vi.restoreAllMocks();
});

async function click(label: string) {
  await vi.waitFor(() => {
    const button = [...document.querySelectorAll("button")].find(
      (candidate) => candidate.textContent?.trim() === label && !candidate.disabled,
    );
    expect(button).toBeDefined();
    button!.click();
  });
}

it.each([
  {
    reason: "an unreadable recovery code",
    placeholder: invalidRecoveryCode,
    notice:
      "OpenClaw couldn’t read that recovery code. Paste the full code from your recovery kit and select Check.",
  },
  {
    reason: "an unavailable published-key lookup",
    placeholder: unavailableLookupPlaceholder,
    notice: retryNotice,
  },
  {
    reason: "a binding sequence refusal",
    placeholder: lowSequencePlaceholder,
    notice: retryNotice,
  },
  {
    reason: "a missing link",
    placeholder: missingLinkPlaceholder,
    notice: "OpenClaw couldn’t find a remote-access link for this Claw.",
    diagnostic: "this claw is not linked",
  },
])("explains $reason without advancing to confirmation", async (fixture) => {
  const { placeholder, notice, diagnostic } = fixture;
  const result = showMoveKeysDialog({
    client: {} as GatewayBrowserClient,
    signedIn,
    hostname: "studio.example.test",
  });
  await vi.waitFor(() => expect(document.querySelector("input[type=password]")).not.toBeNull());
  const input = document.querySelector<HTMLInputElement>("input[type=password]")!;
  input.value = placeholder;
  input.dispatchEvent(new Event("input", { bubbles: true }));
  await click("Check");
  await vi.waitFor(() => {
    const alert = document.querySelector('[role="alert"]');
    if (diagnostic) {
      expect(alert?.firstElementChild?.textContent).toBe(notice);
      expect(alert?.querySelector("details")?.open).toBe(false);
      expect(alert?.querySelector("details > div")?.textContent).toBe(diagnostic);
    } else {
      expect(alert?.textContent).toBe(notice);
    }
  });
  expect(input.disabled).toBe(false);
  expect(input.value).toBe(placeholder);
  expect(document.body.textContent).not.toContain("Confirm the new keys");
  await click("Cancel");
  expect(await result).toBe(false);
  expect(commit.calls).toEqual([]);
});

it.each(["success", "follow-up-failed", "retired-follow-up-failed"])(
  "stays open through commit and reports %s without inviting another move",
  async (outcome) => {
    const notice = vi.spyOn(toast, "showToast").mockReturnValue(true);
    const result = showMoveKeysDialog({
      client: {} as GatewayBrowserClient,
      signedIn: { sub: "s", email: null, name: null, exp: 4_102_444_800, idToken: "t" },
      hostname: "studio.example.test",
    });
    await vi.waitFor(() => expect(document.querySelector("input[type=password]")).not.toBeNull());
    const input = document.querySelector<HTMLInputElement>("input[type=password]")!;
    input.value = "OCK1-synthetic";
    input.dispatchEvent(new Event("input", { bubbles: true }));
    await click("Check");
    await click("Move to new keys");
    await vi.waitFor(() => expect(commit.calls).toEqual(["commit"]));
    // Escape or the backdrop while the commit runs: refused, nothing cancelled.
    const dismissal = new Event("modal-cancel", { cancelable: true });
    document.querySelector("openclaw-modal-dialog")!.dispatchEvent(dismissal);
    expect(dismissal.defaultPrevented).toBe(true);
    if (outcome === "retired-follow-up-failed") {
      endFeature();
    }
    commit.release(
      outcome === "success"
        ? { ok: true, moved: true, bindingSeq: 2 }
        : {
            ok: true,
            moved: true,
            bindingSeq: 2,
            published: null,
            followUpError: "tunnel restart failed",
            nextStep: "openclaw id status",
          },
    );
    expect(await result).toBe(true);
    expect(commit.calls).toEqual(["commit"]);
    expect(notice).toHaveBeenCalledExactlyOnceWith(
      outcome === "success"
        ? { severity: "success", message: "This claw now uses new keys." }
        : {
            severity: "warning",
            message: "This claw now uses new keys.",
            description:
              "OpenClaw couldn’t restart remote access with the new keys. Run openclaw id status on the computer running OpenClaw. Don’t move to new keys again.",
          },
    );
  },
);

it("discards the confirmation on another tab's account replacement", async () => {
  const result = showMoveKeysDialog({
    client: {} as GatewayBrowserClient,
    signedIn,
    hostname: "studio.example.test",
  });
  await vi.waitFor(() => expect(document.querySelector("input[type=password]")).not.toBeNull());
  const input = document.querySelector<HTMLInputElement>("input[type=password]")!;
  input.value = "OCK1-synthetic";
  input.dispatchEvent(new Event("input", { bubbles: true }));
  await click("Check");
  await vi.waitFor(() => expect(document.body.textContent).toContain("ROOT"));
  localStorage.setItem(
    "openclaw.openclawId.account",
    JSON.stringify({ ...signedIn, sub: "other", idToken: "other" }),
  );
  window.dispatchEvent(new StorageEvent("storage", { key: "openclaw.openclawId.account" }));
  expect(await result).toBe(false);
  expect(input.value).toBe("");
  expect(document.querySelector("openclaw-modal-dialog")).toBeNull();
  expect(commit.calls).toEqual([]);
});

it("settles a dispatched commit after Labs is turned off", async () => {
  const notice = vi.spyOn(toast, "showToast").mockReturnValue(true);
  const result = showMoveKeysDialog({
    client: {} as GatewayBrowserClient,
    signedIn,
    hostname: "studio.example.test",
  });
  await vi.waitFor(() => expect(document.querySelector("input[type=password]")).not.toBeNull());
  const input = document.querySelector<HTMLInputElement>("input[type=password]")!;
  input.value = "OCK1-synthetic";
  input.dispatchEvent(new Event("input", { bubbles: true }));
  await click("Check");
  await click("Move to new keys");
  await vi.waitFor(() => expect(commit.calls).toEqual(["commit"]));
  let settled = false;
  void result.then(() => {
    settled = true;
  });
  endFeature();
  await Promise.resolve();
  expect(settled).toBe(false);
  commit.reject(new Error("stopped before commit"));
  expect(await result).toBe(false);
  expect(notice).toHaveBeenCalledWith(expect.objectContaining({ severity: "error" }));
});
