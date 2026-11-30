import { expect, it, onTestFinished } from "vitest";
import { page } from "vitest/browser";
import "../../styles.css";
import "../../styles/settings.css";
import "../../styles/select-picker.css";
import { registerSettingsEnglish } from "../../i18n/locales/en-settings.ts";
import { registerEnglishCatalog } from "../../lib/reactive/i18n.ts";
import { mountSolid } from "../../test-helpers/mount-solid.ts";
import { NotificationAgentsRow } from "./notification-agents.tsx";
registerEnglishCatalog(registerSettingsEnglish);

it("keeps matching chooser rows compact with their ID endings visible (seed 0x842960c)", async () => {
  let state = 0x842960c;
  const next = () => (state = (Math.imul(state, 1664525) + 1013904223) >>> 0);
  for (const width of [390, 430]) {
    await page.viewport(width, 900);
    const duties = [
      "spectrograph calibration and instrument maintenance",
      "regional weather monitoring and observation scheduling",
      "optical alignment and atmospheric data quality review",
    ];
    const region = ["northern-hemisphere", "southern-hemisphere", "western-observatory"];
    const name = `Observatory ${duties[next() % duties.length]} release reviewer`;
    const prefix = `${region[next() % region.length]}-spectrograph-production-calibration-review`;
    const agents = ["amber", "violet"].map((ending) => ({ id: `${prefix}-${ending}`, name }));
    const view = mountSolid(() => (
      <NotificationAgentsRow
        setting="notifications.account.agents"
        agentIds={[agents[0]!.id]}
        agentCatalog={{
          agentsList: { defaultId: "main", mainKey: "main", scope: "per-sender", agents },
          agentsLoading: false,
          agentsError: null,
        }}
        onChange={() => {}}
      />
    ));
    try {
      await page.getByRole("button", { name: "Choose notification agents" }).click();
      const dialog = page.getByRole("dialog", { name: "Choose notification agents" });
      for (const { id } of agents) {
        const checkbox = dialog.getByRole("checkbox", { name: `${name} ${id}`, exact: true });
        await expect.element(checkbox).toBeVisible();
        const row = checkbox.element().closest("label")!;
        const label = page.elementLocator(row);
        const nameLabel = label.getByText(name, { exact: true }).element();
        const idText = label.getByText(id, { exact: true }).element();
        const range = document.createRange();
        const lines = (text: Element) => {
          range.selectNodeContents(text.firstChild!);
          return new Set(Array.from(range.getClientRects(), (rect) => rect.top)).size;
        };
        const clue = `${width}px ${id}`;
        expect.soft(lines(nameLabel), `${clue}: display name lines`).toBe(1);
        expect.soft(lines(idText), `${clue}: ID lines`).toBe(1);
        const clip = idText.closest("small")!.getBoundingClientRect();
        expect
          .soft(range.getBoundingClientRect().width, `${clue}: ID needs truncation`)
          .toBeGreaterThan(clip.width);
        range.setStart(range.startContainer, id.lastIndexOf("-") + 1);
        const suffix = range.getBoundingClientRect();
        expect.soft(suffix.width, `${clue}: suffix width`).toBeGreaterThan(0);
        expect.soft(suffix.left, `${clue}: suffix left`).toBeGreaterThanOrEqual(clip.left - 1);
        expect.soft(suffix.right, `${clue}: suffix right`).toBeLessThanOrEqual(clip.right + 1);
      }
    } finally {
      view.unmount();
    }
  }
});

it.each([390, 1440])(
  "keeps the inherited agent identity readable inside its notification control at %i pixels",
  async (width) => {
    await page.viewport(width, 900);
    const agent = "northern-hemisphere-spectrograph-production-amber";
    const name = "Observatory calibration and release reviewer";
    const view = mountSolid(() => (
      <div class="settings-group" style={{ width: width === 390 ? "364px" : "726px" }}>
        <NotificationAgentsRow
          setting="notifications.device.agents"
          inherit
          agentIds={undefined}
          inheritedAgentIds={[agent]}
          agentCatalog={{
            agentsList: {
              defaultId: "main",
              mainKey: "main",
              scope: "per-sender",
              agents: [
                { id: agent, name },
                { id: "violet", name },
              ],
            },
            agentsLoading: false,
            agentsError: null,
          }}
          onChange={() => {}}
        />
      </div>
    ));
    onTestFinished(() => view.unmount());
    const button = view.getByRole("button", { name: "Choose notification agents" }),
      label = button.querySelector("span")!,
      control = button.closest(".settings-row__control")!;
    expect(label.textContent).toBe(`Account default: ${name}`);
    expect(button.getAttribute("aria-description")).toContain(agent);
    const bounds = button.getBoundingClientRect(),
      available = control.getBoundingClientRect();
    expect(bounds.width).toBeGreaterThan(0);
    expect(bounds.left).toBeGreaterThanOrEqual(available.left - 0.5);
    expect(bounds.right).toBeLessThanOrEqual(available.right + 0.5);
    expect(
      Math.abs(
        label.getBoundingClientRect().height -
          Number.parseFloat(getComputedStyle(label).lineHeight),
      ),
    ).toBeLessThan(1);
    expect(getComputedStyle(label).textOverflow).toBe("ellipsis");
    const icon = button.querySelector("svg")!;
    expect(icon.getBoundingClientRect().right).toBeLessThanOrEqual(bounds.right);
  },
);
