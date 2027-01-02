import { expect, it, onTestFinished, vi } from "vitest";
import { renderConfigView } from "./config-view.test-support.tsx";

it("renders the external-link preference off by default and applies a personal change", () => {
  const onAppearanceChange = vi.fn();
  const { container } = renderConfigView({
    activeSection: "__appearance__",
    includeSections: ["__appearance__"],
    onAppearanceChange,
  });
  document.body.append(container);
  onTestFinished(() => container.remove());
  const row = Array.from(container.querySelectorAll<HTMLElement>(".settings-row")).find(
    (candidate) =>
      candidate.querySelector(".settings-row__title")?.textContent?.trim() ===
      "Open links outside OpenClaw",
  );
  const toggle = row?.querySelector<HTMLInputElement>(".settings-toggle__input");
  expect(toggle?.checked).toBe(false);
  const choices = container.querySelectorAll<HTMLInputElement>(
    '[aria-label="Open GitHub links in"] input',
  );
  expect(choices[0]?.checked).toBe(true);
  choices[0]?.click();
  expect(onAppearanceChange).toHaveBeenLastCalledWith({ openGitHubLinksExternally: false });
  choices[1]?.click();
  expect(onAppearanceChange).toHaveBeenLastCalledWith({ openGitHubLinksExternally: true });
  row?.click();
  expect(onAppearanceChange).toHaveBeenCalledWith({ openLinksExternally: true });
});
