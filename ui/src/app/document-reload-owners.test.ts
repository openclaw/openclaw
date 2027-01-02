import { afterEach, expect, it, vi } from "vitest";
import { CONTROL_UI_TERMINAL_ENABLED_ATTRIBUTE } from "../../../src/gateway/control-ui-bootstrap-contract.js";

afterEach(() => {
  document.documentElement.removeAttribute(CONTROL_UI_TERMINAL_ENABLED_ATTRIBUTE);
  vi.unstubAllGlobals();
  vi.resetModules();
});

it("retains unsaved starts when a terminal policy change would reload the document", async () => {
  vi.resetModules();
  const reload = vi.fn();
  vi.stubGlobal("window", {
    location: { origin: "http://localhost", reload },
    dispatchEvent: window.dispatchEvent.bind(window),
  });
  const { registerControlUiReloadGuard } = await import("./document-reload-guard.ts");
  const release = registerControlUiReloadGuard(() => false, vi.fn());
  try {
    document.documentElement.setAttribute(CONTROL_UI_TERMINAL_ENABLED_ATTRIBUTE, "false");
    vi.stubGlobal(
      "fetch",
      vi.fn(async () => Response.json({ terminalEnabled: true })),
    );
    const { createApplicationConfigCapability } = await import("./config.ts");
    const config = createApplicationConfigCapability({ resourceBasePath: "" });
    const attempt = async () => {
      const result = await config.refresh();
      expect(result).toMatchObject({ terminalEnabled: true });
      expect(config.current.terminalEnabled).toBe(false);
      return result;
    };
    await attempt();
    expect(reload).not.toHaveBeenCalled();
    release();
    await attempt();
    expect(reload).toHaveBeenCalledOnce();
  } finally {
    release();
  }
});
it.each(["routine", "required-update", "refused-handshake"] as const)(
  "protects each unsaved editor until the next %s reload attempt",
  async (reason) => {
    const { guardControlUiEdits, canReloadControlUiDocument } =
      await import("./document-reload-guard.ts");
    const first = vi.fn();
    const second = vi.fn();
    let unsaved = true;
    const cancel = guardControlUiEdits(() => true, first);
    const save = guardControlUiEdits(() => unsaved, second);
    const mayLeave = () => window.dispatchEvent(new Event("beforeunload", { cancelable: true }));
    try {
      expect(canReloadControlUiDocument(true, reason)).toBe(false);
      expect(first).toHaveBeenCalledOnce();
      expect(second).not.toHaveBeenCalled();
      expect(mayLeave()).toBe(false);
      cancel();
      expect(canReloadControlUiDocument(true, reason)).toBe(false);
      expect(second).toHaveBeenCalledOnce();
      expect(mayLeave()).toBe(false);
      unsaved = false;
      expect(canReloadControlUiDocument(true, reason)).toBe(true);
      expect(mayLeave()).toBe(true);
    } finally {
      cancel();
      save();
    }
    unsaved = true;
    expect(mayLeave()).toBe(true);
    expect(canReloadControlUiDocument(true, reason)).toBe(true);
  },
);

it("announces a held update once and allows the same update after the edit", async () => {
  const { guardControlUiEdits } = await import("./document-reload-guard.ts");
  const { scheduleStaleChunkReload } = await import("./stale-chunk-reload.ts");
  const reload = vi.fn();
  let dirty = true;
  const message = vi.fn();
  const release = guardControlUiEdits(() => dirty, message, true);
  vi.stubGlobal(
    "fetch",
    vi.fn(async () => new Response(null, { status: 200 })),
  );
  try {
    const attempt = () =>
      scheduleStaleChunkReload({
        reason: "required-update",
        reloadOnce: true,
        buildId: "update-with-edits",
        storage: { getItem: () => null, setItem: vi.fn() },
        reload,
      });
    expect(await attempt()).toBe(false);
    expect(await attempt()).toBe(false);
    expect(message).toHaveBeenCalledOnce();
    expect(reload).not.toHaveBeenCalled();
    dirty = false;
    expect(await attempt()).toBe(true);
    expect(reload).toHaveBeenCalledOnce();
  } finally {
    release();
  }
});

it("keeps both drafts reachable when a chat file was edited before an automation", async () => {
  const { guardControlUiEdits, canReloadControlUiDocument } =
    await import("./document-reload-guard.ts");
  const file = vi.fn();
  const automation = vi.fn();
  const closeFile = guardControlUiEdits(() => true, file);
  const closeForm = guardControlUiEdits(() => true, automation, true);
  try {
    expect(canReloadControlUiDocument(false, "required-update")).toBe(false);
    expect(canReloadControlUiDocument(false, "required-update")).toBe(false);
    expect(automation).toHaveBeenCalledOnce();
    expect(file).not.toHaveBeenCalled();
    expect(canReloadControlUiDocument(true)).toBe(false);
    expect(file).toHaveBeenCalledOnce();
    expect(canReloadControlUiDocument(true)).toBe(false);
    expect(automation).toHaveBeenCalledTimes(2);
  } finally {
    closeFile();
    closeForm();
  }
});
