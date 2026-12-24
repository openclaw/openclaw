import { createSignal } from "solid-js";
import { afterEach, expect, it, onTestFinished, vi } from "vitest";
import { createDeferred } from "../../../../test/helpers/promise.js";
import {
  createGatewayStoreTestStore,
  GATEWAY_STORE_TEST_HELLO,
} from "../../app/gateway-store.test-support.ts";
import * as icons from "../../app/pwa-install-icon.ts";
import {
  bindInstallIconProfile,
  installIconSelection,
  selectPwaInstallIcon,
} from "../../app/pwa-install-selection.ts";
import { registerSettingsEnglish } from "../../i18n/locales/en-settings.ts";
import * as deviceIdentity from "../../lib/nodes/index.ts";
import { registerEnglishCatalog } from "../../lib/reactive/i18n.ts";
import * as storage from "../../local-storage.ts";
import { mountSolid } from "../../test-helpers/mount-solid.ts";
import { flush, waitForSolid } from "../../test-helpers/solid-settle.ts";
import { InstalledAppIcon } from "./view-installed-app-icon.tsx";

registerEnglishCatalog(registerSettingsEnglish);
afterEach(() => vi.restoreAllMocks());

function mockInstallDevice() {
  vi.spyOn(deviceIdentity, "loadOrCreateDeviceIdentity").mockResolvedValue({
    deviceId: "1".repeat(64),
    publicKey: "test-public",
    privateKey: "test-private",
  });
}

function setup(savedCheck?: Promise<Response>) {
  const privateIcon = "/base/pwa-icon/" + "a".repeat(64) + "/icon.png";
  const { gateway, current } = createGatewayStoreTestStore();
  const bind = () => bindInstallIconProfile(gateway, "/base", () => true);
  let stop = bind();
  const reattach = (whileAway?: () => void) => {
    stop();
    whileAway?.();
    stop = bind();
    flush();
  };
  const login = (id: string) => {
    gateway.connect();
    current().testOptions.onHello?.({
      ...GATEWAY_STORE_TEST_HELLO,
      snapshot: {
        presence: [
          {
            ts: 0,
            instanceId: current().instanceId,
            user: { id, identity: { type: "profile", id } },
          },
        ],
      },
    });
    flush();
  };
  login("installer");
  onTestFinished(() => {
    gateway.stop();
    stop();
    localStorage.clear();
  });
  const save = vi.spyOn(icons, "savePwaInstallIcon").mockImplementation(async () => {
    selectPwaInstallIcon(installIconSelection.owner!, privateIcon);
  });
  mockInstallDevice();
  const fetch = vi
    .spyOn(globalThis, "fetch")
    .mockImplementation(async () => new Response(null, { status: 204 }));
  if (savedCheck) {
    selectPwaInstallIcon(installIconSelection.owner!, privateIcon);
    fetch.mockReturnValueOnce(savedCheck);
  }
  const [picture, setPicture] = createSignal<string | null>(null);
  const view = mountSolid(() => <InstalledAppIcon agentPicture={picture()} />);
  flush();
  const button = (name: string) => view.getByRole<HTMLButtonElement>("button", { name });
  const preview = () => view.getByRole("img").getAttribute("src");
  const status = () => view.getByRole("status").textContent;
  return {
    login,
    gateway,
    view,
    privateIcon,
    save,
    fetch,
    setPicture,
    button,
    preview,
    status,
    reattach,
  };
}

it("snapshots the selected agent only after a click and restores the bundled icon on reset", async () => {
  const { view, privateIcon, save, fetch, setPicture, button, preview, status } = setup();
  const installLink = () => view.queryByRole("link", { name: "Open install page" });
  expect(installLink()).toBeNull();
  const agent = button("Use current agent picture");
  const defaults = button("Use OpenClaw default");
  expect(agent.disabled).toBe(true);
  expect(defaults.disabled).toBe(false);
  const original = preview();
  expect(original).toContain("apple-touch-icon.png");
  expect(view.container.textContent).toContain("Anyone with that link");
  setPicture("/avatars/one");
  flush();
  setPicture("/avatars/two");
  flush();
  expect(save).not.toHaveBeenCalled();
  agent.click();
  await waitForSolid(() => expect(preview()).toBe(privateIcon));
  expect(save).toHaveBeenCalledExactlyOnceWith("/avatars/two");
  expect(installLink()?.getAttribute("href")).toBe(privateIcon.replace("icon.png", "install"));
  expect(installLink()?.getAttribute("rel")).toBe("noreferrer");
  expect(status()).toBe("");
  setPicture("/avatars/three");
  flush();
  expect(preview()).toBe(privateIcon);
  expect(save).toHaveBeenCalledOnce();
  defaults.click();
  await waitForSolid(() => expect(preview()).toBe(original));
  expect(installLink()).toBeNull();
  expect(status()).toBe("");
  expect(fetch).toHaveBeenCalledExactlyOnceWith(
    "/base/pwa-icon",
    expect.objectContaining({
      method: "DELETE",
      headers: {
        "x-openclaw-install-device": "1".repeat(64),
        "x-openclaw-install-profile": "installer",
      },
    }),
  );
});

it("keeps a committed link available only to its profile when storage is denied", async () => {
  const { login, privateIcon, setPicture, view, button, preview, status } = setup();
  const original = preview();
  const denied = vi.spyOn(storage, "getSafeLocalStorage").mockReturnValue(null);
  setPicture("/avatars/one");
  flush();
  button("Use current agent picture").click();
  await waitForSolid(() => expect(status()).toContain("after you reload"));
  const link = () => view.queryByRole("link", { name: "Open install page" });
  expect(link()?.getAttribute("href")).toBe(privateIcon.replace("icon.png", "install"));
  expect(preview()).toBe(privateIcon);
  expect(view.queryByRole("alert")).toBeNull();
  login("second-installer");
  expect(link()).toBeNull();
  expect(preview()).toBe(original);
  expect(status()).toBe("");
  login("installer");
  expect(preview()).toBe(privateIcon);
  expect(status()).toContain("after you reload");
  button("Use OpenClaw default").click();
  await waitForSolid(() => expect(preview()).toBe(original));
  expect(link()).toBeNull();
  expect(status()).toBe("");
  expect(view.queryByRole("alert")).toBeNull();
  denied.mockRestore();
  button("Use current agent picture").click();
  await waitForSolid(() => expect(preview()).toBe(privateIcon));
  expect(status()).toBe("");
  expect(localStorage.getItem(installIconSelection.owner!.storageKey)).toBe(privateIcon);
});

function openSavedPicker() {
  const check = createDeferred<Response>();
  const picker = setup(check.promise);
  const storageKey = installIconSelection.owner!.storageKey;
  const installPage = picker.privateIcon.replace("icon.png", "install");
  expect(picker.fetch).toHaveBeenCalledExactlyOnceWith(
    installPage,
    expect.objectContaining({ method: "HEAD", cache: "no-store", redirect: "error" }),
  );
  return { ...picker, check, storageKey, installPage };
}

it("drops a saved link revoked in another browser when Appearance opens", async () => {
  const { check, storageKey, view, preview, privateIcon } = openSavedPicker();
  expect(preview()).toBe(privateIcon);
  check.resolve(new Response(null, { status: 404 }));
  await waitForSolid(() => expect(preview()).toContain("apple-touch-icon.png"));
  expect(view.queryByRole("link", { name: "Open install page" })).toBeNull();
  expect(localStorage.getItem(storageKey)).toBeNull();
});

it.each([200, 503, "offline"])("keeps the saved link on check result %s", async (status) => {
  const { check, storageKey, view, preview, privateIcon, installPage } = openSavedPicker();
  if (typeof status === "number") {
    check.resolve(new Response(null, { status }));
  } else {
    check.reject(new TypeError("Offline"));
  }
  await check.promise.catch(() => undefined);
  flush();
  expect(preview()).toBe(privateIcon);
  expect(view.getByRole("link", { name: "Open install page" }).getAttribute("href")).toBe(
    installPage,
  );
  expect(localStorage.getItem(storageKey)).toBe(privateIcon);
});

it("does not clear a replacement saved while the original link is being checked", async () => {
  const { check, storageKey, preview } = openSavedPicker();
  const replacement = "/base/pwa-icon/" + "b".repeat(64) + "/icon.png";
  selectPwaInstallIcon(installIconSelection.owner!, replacement);
  check.resolve(new Response(null, { status: 404 }));
  await check.promise;
  flush();
  expect(localStorage.getItem(storageKey)).toBe(replacement);
  expect(preview()).toBe(replacement);
});

it.each(["away", "checking"])("adopts another tab’s receipt written while %s", async (when) => {
  const { privateIcon, fetch, reattach, preview, status } = setup();
  const owner = installIconSelection.owner!;
  const replacement = "/base/pwa-icon/" + "b".repeat(64) + "/icon.png";
  const denied = vi.spyOn(storage, "getSafeLocalStorage").mockReturnValue(null);
  selectPwaInstallIcon(owner, privateIcon);
  denied.mockRestore();
  const write = () => localStorage.setItem(owner.storageKey, replacement);
  const check = createDeferred<Response>();
  fetch.mockReturnValueOnce(check.promise);
  reattach(when === "away" ? write : undefined);
  const checked = when === "away" ? replacement : privateIcon;
  expect(fetch).toHaveBeenCalledExactlyOnceWith(
    checked.replace("icon.png", "install"),
    expect.objectContaining({ method: "HEAD" }),
  );
  if (when === "checking") {
    write();
  }
  check.resolve(new Response(null, { status: when === "checking" ? 404 : 200 }));
  await check.promise;
  flush();
  expect(localStorage.getItem(owner.storageKey)).toBe(replacement);
  expect(preview()).toBe(replacement);
  expect(status()).toBe("");
});

it("prefers a replacement over a revoked stored link even when storage rejects changes", async () => {
  const { check, storageKey, privateIcon, preview, view, button, status, reattach } =
    openSavedPicker();
  const replacement = "/base/pwa-icon/" + "b".repeat(64) + "/icon.png";
  const deny = () => {
    throw new Error("Storage denied");
  };
  vi.spyOn(localStorage, "setItem").mockImplementation(deny);
  const remove = vi.spyOn(localStorage, "removeItem").mockImplementation(deny);
  selectPwaInstallIcon(installIconSelection.owner!, replacement);
  check.resolve(new Response(null, { status: 404 }));
  await check.promise;
  flush();
  expect(localStorage.getItem(storageKey)).toBe(privateIcon);
  reattach();
  expect(preview()).toBe(replacement);
  expect(view.getByRole("link", { name: "Open install page" }).getAttribute("href")).toBe(
    replacement.replace("icon.png", "install"),
  );
  expect(status()).toContain("after you reload");
  vi.spyOn(window, "confirm").mockReturnValue(true);
  button("Revoke all icon links for this profile").click();
  await waitForSolid(() => expect(status()).toContain("revoked"));
  expect(preview()).toContain("apple-touch-icon.png");
  expect(view.queryByRole("link", { name: "Open install page" })).toBeNull();
  expect(view.queryByRole("alert")).toBeNull();
  remove.mockRestore();
  selectPwaInstallIcon(installIconSelection.owner!, null);
});

it("ignores an old check after closing and reopening Appearance", async () => {
  const { check, storageKey, view, fetch, privateIcon } = openSavedPicker();
  view.unmount();
  expect(fetch.mock.calls[0]![1]?.signal?.aborted).toBe(true);
  const reopened = mountSolid(() => <InstalledAppIcon />);
  flush();
  expect(fetch).toHaveBeenCalledTimes(2);
  check.resolve(new Response(null, { status: 404 }));
  await check.promise;
  flush();
  expect(localStorage.getItem(storageKey)).toBe(privateIcon);
  expect(reopened.getByRole("img").getAttribute("src")).toBe(privateIcon);
});

it("retires the saved link check on profile change and rechecks on return", async () => {
  const { check, storageKey, login, fetch, privateIcon, preview } = openSavedPicker();
  login("second-installer");
  expect(fetch.mock.calls[0]![1]?.signal?.aborted).toBe(true);
  check.resolve(new Response(null, { status: 404 }));
  await check.promise;
  expect(localStorage.getItem(storageKey)).toBe(privateIcon);
  fetch.mockResolvedValueOnce(new Response(null, { status: 404 }));
  login("installer");
  await waitForSolid(() => expect(localStorage.getItem(storageKey)).toBeNull());
  expect(preview()).toContain("apple-touch-icon.png");
});

it("requires confirmation to revoke all profile links even without a local icon", async () => {
  const { button, fetch, status, gateway } = setup();
  const confirm = vi.spyOn(window, "confirm").mockReturnValueOnce(false).mockReturnValueOnce(true);
  const revoke = button("Revoke all icon links for this profile");
  revoke.click();
  flush();
  expect(confirm).toHaveBeenCalledWith(expect.stringContaining("all devices"));
  expect(fetch).not.toHaveBeenCalled();
  revoke.click();
  await waitForSolid(() => expect(status()).toBe("All icon links for this profile revoked."));
  expect(fetch).toHaveBeenCalledExactlyOnceWith(
    "/base/pwa-icon",
    expect.objectContaining({
      method: "DELETE",
      headers: {
        "x-openclaw-install-device": "1".repeat(64),
        "x-openclaw-install-profile": "installer",
        "x-openclaw-install-reset": "profile",
      },
    }),
  );
  gateway.stop();
  flush();
  expect(revoke.disabled).toBe(true);
});

it("opens the file chooser without uploading and preserves the icon if the chosen upload fails", async () => {
  const { view, save, privateIcon, button, preview } = setup();
  const original = preview();
  const input = view.container.querySelector<HTMLInputElement>('input[type="file"]')!;
  const choose = vi.spyOn(input, "click").mockImplementation(() => {});
  button("Upload custom picture…").click();
  expect(choose).toHaveBeenCalledOnce();
  input.dispatchEvent(new Event("change", { bubbles: true }));
  expect(save).not.toHaveBeenCalled();
  const file = new File(["synthetic"], "portrait.png", { type: "image/png" });
  Object.defineProperty(input, "files", { configurable: true, value: [file] });
  button("Upload custom picture…").click();
  save.mockRejectedValueOnce(new Error("Upload failed"));
  input.dispatchEvent(new Event("change", { bubbles: true }));
  await waitForSolid(() => expect(view.getByRole("alert").textContent).toContain("Upload failed"));
  expect(preview()).toBe(original);
  button("Upload custom picture…").click();
  input.dispatchEvent(new Event("change", { bubbles: true }));
  await waitForSolid(() => expect(preview()).toBe(privateIcon));
  expect(save).toHaveBeenCalledTimes(2);
  expect(save).toHaveBeenLastCalledWith(file);
  expect(view.queryByRole("alert")).toBeNull();
});

it("restores each signed-in profile’s selection and clears the preview between admissions", async () => {
  const { gateway, login, privateIcon, setPicture, button, preview, status } = setup();
  const original = preview();
  setPicture("/avatars/one");
  flush();
  button("Use current agent picture").click();
  await waitForSolid(() => expect(preview()).toBe(privateIcon));
  gateway.stop();
  flush();
  expect(preview()).toBe(original);
  expect(button("Use OpenClaw default").disabled).toBe(true);
  login("second-installer");
  expect(preview()).toBe(original);
  expect(status()).toBe("");
  login("installer");
  expect(preview()).toBe(privateIcon);
  button("Use OpenClaw default").click();
  await waitForSolid(() => expect(preview()).toBe(original));
});

it.each([
  [403, { type: "forbidden", message: "missing scope: operator.write" }, "needs write access"],
  [429, "icon_store_busy", "Wait a moment"],
  [507, "icon_store_full", "ask your Gateway administrator"],
] as const)(
  "offers a recovery action after HTTP %i and lets the owner retry",
  async (status, error, action) => {
    const { fetch, view, button, status: readStatus } = setup();
    fetch.mockResolvedValueOnce(Response.json({ error }, { status }));
    button("Use OpenClaw default").click();
    await waitForSolid(() => expect(view.getByRole("alert").textContent).toContain(action));
    button("Use OpenClaw default").click();
    await waitForSolid(() => {
      expect(view.queryByRole("alert")).toBeNull();
      expect(readStatus()).toBe("");
    });
    expect(fetch).toHaveBeenCalledTimes(2);
  },
);

it("keeps a file choice bound to the admission that opened the picker", () => {
  const { login, view, save, button } = setup();
  const input = view.container.querySelector<HTMLInputElement>('input[type="file"]')!;
  vi.spyOn(input, "click").mockImplementation(() => {});
  button("Upload custom picture…").click();
  login("second-installer");
  Object.defineProperty(input, "files", {
    value: [new File(["synthetic"], "picture.png", { type: "image/png" })],
  });
  input.dispatchEvent(new Event("change", { bubbles: true }));
  flush();
  expect(save).not.toHaveBeenCalled();
});

it("cancels the previous profile’s pending reset without acknowledging it in the next profile", async () => {
  const { login, fetch, button, status } = setup();
  const pending = createDeferred<Response>();
  fetch.mockReturnValueOnce(pending.promise);
  button("Use OpenClaw default").click();
  await waitForSolid(() => expect(fetch).toHaveBeenCalledOnce());
  login("second-installer");
  const request = fetch.mock.calls[0]![1];
  expect(request?.signal?.aborted).toBe(true);
  pending.resolve(new Response(null, { status: 204 }));
  await waitForSolid(() => expect(button("Use OpenClaw default").disabled).toBe(false));
  expect(status()).toBe("");
});
