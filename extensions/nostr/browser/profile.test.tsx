import type {
  ControlUiChannelSettingsContext as Context,
  ControlUiChannelSettingsSnapshot as Snapshot,
} from "openclaw/plugin-sdk/control-ui";
import { createDeferred } from "openclaw/plugin-sdk/extension-shared";
import { flush } from "solid-js";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { settingsViews } from "./index.tsx";

afterEach(() => {
  f.abort.abort();
  f.mounted.dispose();
  document.body.replaceChildren();
  vi.useRealTimers();
});
function ok(data: Record<string, unknown>) {
  return { ok: true, status: 200, data, errorMessage: "HTTP 200" };
}
async function settle() {
  flush();
  await Promise.resolve();
  await Promise.resolve();
  flush();
}
class ProfileFixture {
  abort = new AbortController();
  container = document.createElement("div");
  request = vi.fn<Context["request"]>();
  refresh = vi.fn<Context["refresh"]>().mockResolvedValue();
  formatError = vi.fn((error: unknown) => String(error));
  snapshot: Snapshot = {
    channelId: "nostr",
    status: { configured: true, running: true, profile: { name: "Alice" } },
    accounts: [],
    connected: true,
    canAdmin: true,
    connectionEpoch: 1,
    locale: "en",
    presented: true,
  };
  mounted;
  constructor() {
    const unavailable = () => {
      throw new Error("Nostr's native markup does not mount generic Settings widgets");
    };
    document.body.append(this.container);
    this.mounted = settingsViews[0]!.mount(this.container, {
      props: this.snapshot,
      signal: this.abort.signal,
      components: {
        mountSection: unavailable,
        mountRow: unavailable,
        mountStatus: unavailable,
        mountValue: unavailable,
        mountNavigation: unavailable,
        mountLobster: unavailable,
      },
      request: this.request,
      refresh: this.refresh,
      formatError: this.formatError,
      formatExternalText: (text) => text,
      formatRelativeTimestamp: () => "recently",
      mountConfig: () => () => {},
    });
    flush();
    this.click("Edit profile");
    this.field("name", "Alice Updated");
  }
  button(label: string) {
    return [...this.container.querySelectorAll("button")].find(
      (candidate) => candidate.textContent?.trim() === label,
    )!;
  }
  field(name: string, value: string) {
    const node = this.input(name);
    node.value = value;
    node.dispatchEvent(new Event("input", { bubbles: true }));
    flush();
  }
  input(name: string) {
    return this.container.querySelector<HTMLInputElement>(`#nostr-profile-${name}`)!;
  }
  values(...names: string[]) {
    return Object.fromEntries(names.map((name) => [name, this.input(name).value]));
  }
  click(label: string) {
    this.button(label).click();
    flush();
  }
  pending(action: string) {
    const result = createDeferred<Awaited<ReturnType<Context["request"]>>>();
    this.request.mockReturnValueOnce(result.promise);
    this.click(action);
    return result;
  }
  async waitForText(text: string) {
    await vi.waitFor(() => {
      flush();
      expect(this.container.textContent).toContain(text);
    });
  }
  update(patch: Partial<Snapshot>) {
    this.snapshot = { ...this.snapshot, ...patch };
    this.mounted.update(this.snapshot);
    flush();
  }
}
let f: ProfileFixture;
beforeEach(() => {
  f = new ProfileFixture();
});

it("moves focus into the editor, to a rejected field, and back to Edit profile", async () => {
  expect(document.activeElement).toBe(f.input("name"));
  f.click("Show advanced");
  f.field("website", "not a url");
  f.button("Save and publish").focus();
  const result = f.pending("Save and publish");
  result.resolve({
    ok: false,
    status: 400,
    data: { ok: false, details: ["website: Invalid URL format"] },
    errorMessage: "HTTP 400",
  });
  await settle();
  expect(f.input("website").getAttribute("aria-invalid")).toBe("true");
  expect(document.activeElement).toBe(f.input("website"));
  f.click("Cancel");
  expect(document.activeElement).toBe(f.button("Edit profile"));
});

it("loads a changed locale without replacing the edited profile input", async () => {
  const input = f.input("name");
  input.focus();
  input.setSelectionRange(2, 5);
  f.update({ locale: "sv" });
  await f.waitForText("Användarnamn");
  expect(f.input("name")).toBe(input);
  expect(input.value).toBe("Alice Updated");
  expect(document.activeElement).toBe(input);
  expect(input.selectionStart).toBe(2);
  expect(input.selectionEnd).toBe(5);
  expect(f.request).not.toHaveBeenCalled();
  f.update({ locale: "en" });
  expect(f.button("Save and publish")).toBeDefined();
});

it("prefers a valid account profile and falls back to status for malformed metadata", () => {
  f.click("Cancel");
  const account = { accountId: "default", profile: { name: "Account profile" } };
  f.update({ accounts: [account] });
  expect(f.container.textContent).toContain("Account profile");
  const malformed = { ...account, profile: { name: 42 } };
  f.update({ accounts: [malformed] });
  expect(f.container.textContent).toContain("Alice");
});

it("retains profile facts while refreshed snapshots update their values", () => {
  f.click("Cancel");
  f.update({
    status: {
      configured: true,
      running: true,
      publicKey: "initial-public-key",
      profile: { name: "Alice" },
    },
  });
  const fact = (label: string) =>
    [...f.container.querySelectorAll("dt")].find((node) => node.textContent === label)!;
  const name = fact("Name");
  const nameValue = name.nextElementSibling;
  const key = f.container.querySelector("code");

  f.update({
    status: {
      configured: false,
      running: false,
      publicKey: "synthetic-public-key",
      profile: { name: "Refreshed", about: "A new profile description" },
    },
  });

  expect(fact("Name")).toBe(name);
  expect(name.nextElementSibling).toBe(nameValue);
  expect(nameValue?.textContent).toBe("Refreshed");
  expect(fact("About").nextElementSibling?.textContent).toBe("A new profile description");
  expect(f.container.querySelector("code")).toBe(key);
  expect(key?.textContent).toBe("synthetic-public-key");
});

it("explains read-only profile access before opening an unsavable draft", () => {
  f.click("Cancel");
  f.update({ canAdmin: false });
  expect(f.container.textContent).toContain("You need admin access to edit this profile.");
  expect(f.container.textContent).toContain("Alice");
  expect(f.button("Edit profile").disabled).toBe(true);
  f.click("Edit profile");
  expect(f.input("name")).toBeNull();
  expect(f.request).not.toHaveBeenCalled();

  f.update({ canAdmin: true });
  expect(f.container.textContent).not.toContain("You need admin access");
  expect(f.button("Edit profile").disabled).toBe(false);
  f.click("Edit profile");
  expect(f.input("name").value).toBe("Alice");
});

it("shows setup guidance until profile editing is available", () => {
  f.click("Cancel");
  f.update({ status: { configured: false, running: false } });
  expect(f.container.textContent).toContain("Set up Nostr to add or edit a profile.");
  expect(f.container.textContent).not.toContain("Edit profile");
  expect(f.button("Edit profile")).toBeUndefined();

  f.update({ status: { configured: true, running: false } });
  expect(f.container.textContent).not.toContain("Set up Nostr");
  expect(f.container.textContent).toContain("Choose Edit profile");
  expect(f.button("Edit profile")).toBeDefined();
  expect(f.request).not.toHaveBeenCalled();
});

it.each([undefined, { website: "https://example.com" }])(
  "offers profile editing without claiming saved metadata is absent: %j",
  (profile) => {
    f.click("Cancel");
    f.update({ status: { configured: true, running: false, profile } });
    expect(f.container.textContent).not.toContain("No profile set");
    expect(f.container.textContent).toContain("Choose Edit profile");
    f.click("Edit profile");
    if (!profile) {
      f.click("Show advanced");
    }
    expect(f.input("website").value).toBe(profile?.website ?? "");
    expect(f.request).not.toHaveBeenCalled();
  },
);

it.each([true, false])("publishes the live draft with persisted=%s", async (persisted) => {
  f.request.mockResolvedValue(ok({ ok: true, persisted }));
  const input = f.input("name");
  f.field("name", "after");
  expect(f.input("name")).toBe(input);
  expect(input.value).toBe("after");
  expect(f.container.textContent).toContain("You have unsaved changes");
  f.click("Save and publish");
  await settle();
  expect(f.request).toHaveBeenCalledExactlyOnceWith(
    expect.objectContaining({
      accountId: "default",
      path: ["profile"],
      method: "PUT",
      body: expect.objectContaining({ name: "after" }),
    }),
  );
  expect(f.container.textContent).toContain(
    persisted
      ? "Profile published to relays."
      : "Couldn’t publish the profile to any relay. Your edits are still here.",
  );
  expect(f.button("Save and publish").disabled).toBe(persisted);
  expect(f.refresh.mock.calls).toEqual(persisted ? [[true]] : []);
});

it.each([
  ["saved", { name: "", displayName: "Imported display" }],
  ["live draft", { displayName: "Typed during import", website: "https://example.com" }],
  ["hidden", { name: "Imported" }],
] as const)("imports into the %s profile", async (mode, expected) => {
  const saved = mode === "saved";
  const hidden = mode === "hidden";
  const pending = f.pending("Import from relays");
  expect(f.button("Save and publish").disabled).toBe(true);
  if (mode === "live draft") {
    f.field("displayName", "Typed during import");
  }
  if (hidden) {
    f.update({ presented: false });
  }
  const profile = saved
    ? { name: null, displayName: "Imported display", extra: { value: true } }
    : { name: "Imported", website: "https://example.com" };
  pending.resolve(
    ok({ ok: true, saved, [mode === "live draft" ? "imported" : "merged"]: profile }),
  );
  if (hidden) {
    await settle();
    expect(f.input("name").value).toBe("Alice Updated");
    f.update({ presented: true });
    expect(f.input("name").value).toBe("Imported");
  }
  const notice = saved ? "Profile imported from relays." : "Profile imported.";
  await f.waitForText(hidden ? notice : `${notice} Review and publish.`);
  expect(f.values(...Object.keys(expected))).toEqual(expected);
  expect(f.refresh.mock.calls).toEqual(saved ? [[true]] : []);
});

it("renders validation details and clears a field error on editing", async () => {
  f.request.mockResolvedValue({
    ok: false,
    status: 400,
    data: { ok: false, details: ["name: Name is too long"] },
    errorMessage: "Invalid profile",
  });
  f.click("Save and publish");
  await settle();
  expect(f.container.querySelector('[role="alert"]')?.textContent).toBe(
    "Couldn’t save the profile. Check the profile fields.",
  );
  expect(f.container.textContent).not.toContain("Invalid profile");
  expect(f.container.textContent).toContain("Name is too long");
  expect(f.input("name").getAttribute("aria-invalid")).toBe("true");
  f.field("name", "Short");
  expect(f.container.textContent).not.toContain("Name is too long");
  expect(f.refresh).not.toHaveBeenCalled();
});

it.each([
  ["Save and publish", 429, "Too many profile updates. Wait a minute before you try again."],
  ["Save and publish", 500, "Couldn’t save the profile."],
  ["Import from relays", 200, "Couldn’t import the profile from the relays."],
] as const)(
  "keeps %s failure %i readable without exposing request details",
  async (action, status, notice) => {
    f.request.mockResolvedValue({
      ok: status === 200,
      status,
      data: { ok: false, error: "private failure detail" },
      errorMessage: "private failure detail",
    });
    f.click(action);
    await f.waitForText(notice);
    expect(f.container.querySelector('[role="alert"]')?.textContent).toBe(notice);
    expect(f.container.textContent).not.toContain("private failure detail");
    expect(f.input("name").value).toBe("Alice Updated");
    expect(f.button(action).disabled).toBe(false);
  },
);

it("preserves the host's actionable transport error and the unsaved draft", async () => {
  const notice = "Check that the proxy forwards the Gateway authorization header.";
  f.request.mockRejectedValueOnce(new Error("transport rejected"));
  f.formatError.mockReturnValue(notice);
  f.click("Save and publish");
  await f.waitForText(notice);
  expect(f.request).toHaveBeenCalledTimes(1);
  expect(f.input("name").value).toBe("Alice Updated");
  expect(f.button("Save and publish").disabled).toBe(false);
  expect(f.refresh).not.toHaveBeenCalled();
});

it.each([
  ["Save and publish", "Couldn’t confirm whether OpenClaw saved the profile.", undefined],
  ["Save and publish", "Couldn’t confirm whether OpenClaw saved the profile.", 2_000],
  ["Import from relays", "Couldn’t confirm whether OpenClaw imported the profile.", 60_000],
] as const)("times out and recovers %s with budget %s", async (action, notice, ms) => {
  vi.useFakeTimers();
  if (ms !== undefined) {
    const account = { accountId: "default", profileRequestTimeoutMs: ms };
    f.update({ accounts: [account] });
  }
  const pending = f.pending(action);
  const { signal } = f.request.mock.calls[0]![0];
  signal.addEventListener("abort", () => pending.reject(signal.reason), { once: true });
  await vi.advanceTimersByTimeAsync((ms ?? 30_000) - 1);
  expect(f.container.textContent).not.toContain(notice);
  expect(signal.aborted).toBe(false);
  await vi.advanceTimersByTimeAsync(1);
  await settle();
  expect(signal.aborted).toBe(true);
  expect(f.button(action).disabled).toBe(false);
  expect(f.container.textContent).toContain(notice);
  expect(f.refresh).not.toHaveBeenCalled();
});

it.each(["disconnect", "replacement form", "abort"])("drops imports after %s", async (reason) => {
  const pending = f.pending("Import from relays");
  if (reason === "disconnect") {
    f.update({ connected: false, connectionEpoch: 2 });
    expect(f.button("Save and publish").disabled).toBe(true);
    expect(f.button("Import from relays").disabled).toBe(true);
  } else if (reason === "replacement form") {
    f.click("Cancel");
    f.click("Edit profile");
    f.field("name", "Fresh draft");
  } else {
    f.abort.abort();
  }
  expect(f.request.mock.calls[0]![0].signal.aborted).toBe(true);
  pending.resolve(ok({ ok: true, saved: true, merged: { name: "Stale import" } }));
  await settle();
  expect(f.container.textContent).not.toMatch(/Profile imported|Last error/);
  expect([f.refresh.mock.calls, f.formatError.mock.calls]).toEqual([[], []]);
  if (reason === "disconnect") {
    expect(f.input("name").value).toBe("Alice Updated");
    f.update({ connected: true, connectionEpoch: 3 });
    expect(f.button("Import from relays").disabled).toBe(false);
  } else if (reason === "replacement form") {
    expect(f.input("name").value).toBe("Fresh draft");
  }
});

it("keeps a late failure out of an aborted view", async () => {
  const pending = f.pending("Save and publish");
  f.abort.abort();
  pending.reject(new Error("late failure"));
  await settle();
  expect(f.container.querySelector('[role="alert"]')).toBeNull();
  expect(f.refresh).not.toHaveBeenCalled();
});
