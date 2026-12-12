import { expectDefined } from "@openclaw/normalization-core";
import { afterEach, describe, expect, it } from "vitest";
import "./base.css";
import "./layout.css";
import "./config.css";
import "./settings.css";

const hasBrowserLayout = !navigator.userAgent.toLowerCase().includes("jsdom");
let host: HTMLDivElement | undefined;

afterEach(() => {
  host?.remove();
  host = undefined;
});

function mountSettingsPage(width: number, wide: boolean) {
  host = document.createElement("div");
  host.className = "shell shell--settings";
  host.innerHTML = `
    <main class="content content--settings-page${wide ? " content--settings-wide" : ""}"
      style="box-sizing: border-box; width: ${width}px; padding: 0">
      <section class="content-header content-header--settings"><h1>Title</h1></section>
      <div class="config-lead">Tabs</div>
      <div class="settings-page${wide ? " settings-page--wide" : ""}">Body</div>
    </main>`;
  document.body.append(host);
  const rect = (selector: string) =>
    expectDefined(host?.querySelector<HTMLElement>(selector), selector).getBoundingClientRect();
  const body = rect(".settings-page");
  const geometry = {
    titleLeft: rect("h1").left,
    leadLeft: rect(".config-lead").left,
    bodyLeft: body.left,
    bodyWidth: body.width,
  };
  host.remove();
  return geometry;
}

describe.skipIf(!hasBrowserLayout)("Settings page width", () => {
  it.each([1600, 1000, 600])("gives narrow and wide pages one column at %ipx", (width) => {
    const narrow = mountSettingsPage(width, false);
    const wide = mountSettingsPage(width, true);

    expect(wide).toEqual(narrow);
    expect(narrow.leadLeft).toBe(narrow.bodyLeft);
  });

  it("caps every settings page at 960px", () => {
    expect(mountSettingsPage(2400, false).bodyWidth).toBe(960);
    expect(mountSettingsPage(2400, true).bodyWidth).toBe(960);
  });
});
