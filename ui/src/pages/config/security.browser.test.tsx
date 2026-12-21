import "../../styles/base.css";
import "../../styles/settings-controls.css";
import "../../styles/settings-native-controls.css";
import "../../styles/settings.css";
import "../../styles/config.css";
import { createSignal } from "solid-js";
import { expect, it, onTestFinished, vi } from "vitest";
import { mountSolid } from "../../test-helpers/mount-solid.ts";
import { flush } from "../../test-helpers/solid-settle.ts";
import { extractQuickSettingsSecurity } from "./security-model.ts";
import { Security } from "./security.tsx";

it.each([
  [390, 1],
  [350, 1.4],
])(
  "keeps tool rows and editor in place at %ipx and %sx text when config arrives",
  async (width, scale) => {
    const { page } = await import("vitest/browser");
    const { innerWidth, innerHeight } = window;
    const style = document.documentElement.style;
    const previousScale = style.getPropertyValue("--control-ui-text-scale");
    onTestFinished(() => {
      style.setProperty("--control-ui-text-scale", previousScale);
      return page.viewport(innerWidth, innerHeight);
    });
    await page.viewport(width, 844);
    style.setProperty("--control-ui-text-scale", String(scale));
    const [loaded, setLoaded] = createSignal(false);
    const view = mountSolid(() => (
      <div class="shell--settings">
        <Security
          security={extractQuickSettingsSecurity({}, { configLoaded: loaded() })}
          configLoaded={loaded()}
          configBusy={!loaded()}
          buildEditor={() => <div>Approval forwarding</div>}
        />
      </div>
    ));
    flush();
    await document.fonts.ready;
    const positions = () =>
      ["Available tools", "Browser tools", "Approvals", "Approval forwarding"].map(
        (title) => view.getByText(title).getBoundingClientRect().top,
      );
    const before = positions();
    expect(view.queryByRole("switch", { name: "Browser tools" })).toBeNull();
    setLoaded(true);
    flush();
    expect(view.getByRole("switch", { name: "Browser tools" })).toBeChecked();
    expect(positions()).toEqual(before);
  },
);

it.each([
  { profile: "", busy: false, next: "full", writes: 1 },
  { profile: "full", busy: false, next: "", writes: 1 },
  { profile: "", busy: true, next: "full", writes: 0 },
])("selects '$next' from '$profile' while busy=$busy", async ({ profile, busy, next, writes }) => {
  const { page } = await import("vitest/browser");
  const container = document.createElement("div");
  const onToolProfileChange = vi.fn();
  document.body.append(container);
  const { unmount } = mountSolid(
    () => (
      <Security
        security={{
          gatewayAuth: "token",
          gatewayAuthReported: false,
          networkAccess: { kind: "loopback" },
          execPolicy: "allowlist",
          browserEnabled: true,
          toolProfile: profile,
        }}
        configBusy={busy}
        onToolProfileChange={onToolProfileChange}
        buildEditor={() => undefined}
      />
    ),
    { container },
  );
  try {
    const select = container.querySelector<HTMLSelectElement>("select")!;
    expect(select.value).toBe(profile);
    expect(select.disabled).toBe(busy);
    expect(onToolProfileChange).not.toHaveBeenCalled();
    if (!busy) {
      await page.elementLocator(select).selectOptions(next);
    }
    flush();
    expect(onToolProfileChange).toHaveBeenCalledTimes(writes);
    if (writes) {
      expect(onToolProfileChange).toHaveBeenCalledWith(next);
    }
  } finally {
    unmount();
    container.remove();
  }
});
