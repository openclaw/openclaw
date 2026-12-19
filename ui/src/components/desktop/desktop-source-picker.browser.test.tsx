import { expect, it, vi } from "vitest";
import { mountSolid } from "../../test-helpers/mount-solid.ts";
import { DesktopPicker } from "./desktop-panel-view.tsx";
import "./desktop-panel.css";

it.runIf("__vitest_browser__" in globalThis).each([true, false])(
  "keeps the complete source ID beside Connect (duplicate labels: %s)",
  async (duplicateLabels) => {
    const { userEvent } = await import("vitest/browser");
    const prefix = duplicateLabels
      ? "gridlines-calibration-presentation-only-always-inert-source-"
      : "gridlinescalibrationpresentationonlyalwaysinertsource";
    const ids = [`node:${prefix}amber`, `node:${prefix}violet`] as const;
    const onConnect = vi.fn();
    const view = mountSolid(() => (
      <openclaw-desktop-panel style={{ display: "block", width: "380px" }}>
        <DesktopPicker
          automatic={false}
          environments={ids.map((id) => ({
            id,
            type: "node",
            status: "available",
            desktop: true,
            label: duplicateLabels ? "Calibration display" : undefined,
          }))}
          loading={false}
          onConnect={onConnect}
          onDisconnect={() => {}}
          onRefresh={() => {}}
        />
      </openclaw-desktop-panel>
    ));
    await document.fonts.ready;

    const rows = [...view.container.querySelectorAll(".desktop-environment")];
    expect(rows).toHaveLength(ids.length);
    for (const [index, row] of rows.entries()) {
      const identifier = row.querySelector(
        duplicateLabels
          ? ".desktop-environment__qualifier"
          : '.desktop-environment__label[data-identifier="true"]',
      )!;
      const text = identifier.querySelector("bdi")!;
      const bounds = identifier.getBoundingClientRect();
      const range = document.createRange();
      range.selectNodeContents(text);
      const lines = [...range.getClientRects()];
      expect(text.textContent).toBe(ids[index]);
      expect(lines.length).toBeGreaterThan(0);
      for (const line of lines) {
        expect(line.left).toBeGreaterThanOrEqual(bounds.left - 0.5);
        expect(line.right).toBeLessThanOrEqual(bounds.right + 0.5);
      }
    }

    await userEvent.click(
      view.getByRole("button", { name: "Connect", description: new RegExp(ids[1] + "$", "u") }),
    );
    expect(onConnect).toHaveBeenCalledExactlyOnceWith(ids[1]);
  },
);
