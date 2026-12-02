/* @vitest-environment jsdom */

import { createSignal } from "solid-js";
import { beforeEach, expect, it, vi } from "vitest";
import { i18n } from "../../i18n/index.ts";
import { mountSolid } from "../../test-helpers/mount-solid.ts";
import { flush } from "../../test-helpers/solid-settle.ts";
import { AboutView } from "./view.tsx";

type AboutProps = Parameters<typeof AboutView>[0];

const COMMIT = "0123456789abcdef0123456789abcdef01234567";
const COMMIT_AT = "2026-07-10T11:22:33.000Z";
const BUILT_AT = "2026-07-10T12:34:56.000Z";

function render(
  overrides: Partial<AboutProps> = {},
  buildInfo: Partial<AboutProps["buildInfo"]> = {},
) {
  const props: AboutProps = {
    buildInfo: {
      version: "2026.7.10",
      commit: COMMIT,
      commitAt: COMMIT_AT,
      builtAt: BUILT_AT,
      branch: "feature/build-chip",
      dirty: true,
      release: false,
      buildId: "test",
      ...buildInfo,
    },
    gateway: { version: "2026.7.9", commit: "abcdef0", builtAt: "2026-07-09T08:07:00.000Z" },
    clawdWaving: false,
    onPokeClawd: vi.fn(),
    ...overrides,
  };
  let setProps!: (props: AboutProps) => void;
  const { container } = mountSolid(() => {
    const [state, setState] = createSignal(props);
    setProps = setState;
    return <AboutView {...state()} />;
  });
  flush();
  return {
    container,
    query: container.querySelector.bind(container),
    props,
    update: setProps,
  };
}

beforeEach(() => i18n.setLocale("en"));

it("renders the identity, links, license, and Clawd's active wave", () => {
  const { container, query, props, update } = render({ clawdWaving: true });
  const identity = query(".about-identity");
  expect(identity?.querySelector(".about-identity__name")?.textContent).toBe("OpenClaw");
  expect(identity?.querySelector(".about-identity__clawd svg")).not.toBeNull();

  const clawd = identity?.querySelector<HTMLButtonElement>(".about-identity__clawd");
  expect(clawd?.getAttribute("aria-label")).toBe("Wave hello to Clawd");
  clawd?.click();
  expect(props.onPokeClawd).toHaveBeenCalledOnce();
  expect(query(".about-identity__clawd--wave")).not.toBeNull();
  update({ ...props, clawdWaving: false });
  flush();
  expect(query(".about-identity__clawd--wave")).toBeNull();

  const links = Array.from(
    container.querySelectorAll<HTMLAnchorElement>("nav a.settings-row--nav"),
  );
  expect(links.map((link) => link.getAttribute("href"))).toEqual([
    "https://community.openclaw.ai/",
    "https://docs.openclaw.ai",
    "https://docs.openclaw.ai/releases",
    "https://openclaw.ai",
    "https://github.com/openclaw/openclaw",
    "https://openclaw.ai/discord?from=openclaw-app-community",
    "https://x.com/openclaw",
  ]);
  for (const link of links) {
    expect(link.getAttribute("target")).toBe("_blank");
    expect(link.getAttribute("rel")).toContain("noopener");
    expect(link.getAttribute("rel")).toContain("noreferrer");
  }
  expect(query(".about-footer")?.textContent).toContain("MIT License");
});

function facts(container: HTMLElement, label: string) {
  const list = container.querySelector(`dl.about-build__facts[aria-label="${label}"]`);
  const rows = new Map<string, Element>();
  for (const term of Array.from(list?.querySelectorAll("dt") ?? [])) {
    rows.set(term.textContent ?? "", term.nextElementSibling!);
  }
  return { list, rows };
}

it("shows Control UI and Gateway build identity with the shared settings facts", async () => {
  const { container } = render();
  const rows = Array.from(container.querySelectorAll(".about-build"));
  expect(rows.map((row) => row.querySelector(".settings-row__title")?.textContent)).toEqual([
    "Web app",
    "Gateway",
  ]);
  const ui = facts(container, "Web app build details");
  const gateway = facts(container, "Gateway");
  expect([...ui.rows.keys()]).toEqual(["Version", "Commit", "Branch", "Built"]);
  expect([...gateway.rows.keys()]).toEqual(["Version", "Commit", "Built"]);
  expect(ui.rows.get("Version")?.textContent).toBe("2026.7.10");
  expect(ui.rows.get("Commit")?.querySelector("code")).toMatchObject({
    textContent: COMMIT.slice(0, 7),
    title: COMMIT,
    dir: "ltr",
  });
  expect(ui.rows.get("Branch")?.textContent).toBe("feature/build-chip*");
  expect(gateway.rows.get("Version")?.textContent).toBe("2026.7.9");
  expect(gateway.rows.get("Commit")?.querySelector("code")?.textContent).toBe("abcdef0");
  for (const row of rows) {
    expect(
      row.querySelector(".settings-row__control button.chat-copy-btn")?.getAttribute("aria-label"),
    ).toBe("Copy version and commit");
    expect(row.querySelector(".chat-copy-btn__icon-failed")).not.toBeNull();
  }
  const time = ui.rows.get("Built")?.querySelector("time");
  expect(time).toMatchObject({ dateTime: BUILT_AT, title: BUILT_AT, dir: "auto" });
  for (const locale of ["en", "de", "en"] as const) {
    await i18n.setLocale(locale);
    flush();
    const stamp = new Intl.DateTimeFormat(locale, {
      year: "numeric",
      month: "short",
      day: "numeric",
      hour: "2-digit",
      minute: "2-digit",
      timeZone: "UTC",
      timeZoneName: "short",
    });
    expect(time?.textContent).toBe(stamp.format(new Date(BUILT_AT)));
    expect(container.querySelector(".about-build time")).toBe(time);
    expect(time?.isConnected).toBe(true);
  }
});

it("copies version and full commit, falling back to whichever exists", async () => {
  const writeText = vi.fn(async () => {});
  vi.stubGlobal("navigator", { clipboard: { writeText } });
  const { container, props, update } = render();
  const copy = async (index: number, label: string) => {
    writeText.mockClear();
    const rows = container.querySelectorAll(".about-build");
    expect(rows[index]?.querySelector(".chat-copy-btn")?.getAttribute("aria-label")).toBe(label);
    rows[index]?.querySelector<HTMLButtonElement>(".chat-copy-btn")?.click();
    await vi.waitFor(() => expect(writeText).toHaveBeenCalledOnce());
    return writeText.mock.calls[0]?.at(0);
  };
  expect(await copy(0, "Copy version and commit")).toBe(`2026.7.10 (${COMMIT})`);
  update({ ...props, gateway: { version: "2026.7.9", commit: null, builtAt: null } });
  flush();
  expect(await copy(1, "Copy version")).toBe("2026.7.9");
  update({ ...props, gateway: { version: null, commit: "abcdef0", builtAt: null } });
  flush();
  expect(await copy(1, "Copy commit")).toBe("abcdef0");
  vi.unstubAllGlobals();
});

it("omits unknown facts and marks a disconnected Gateway unavailable", () => {
  const { container } = render(
    { gateway: { version: null, commit: null, builtAt: null } },
    { commit: null, builtAt: null, branch: null },
  );
  const ui = facts(container, "Web app build details");
  const gateway = facts(container, "Gateway");
  expect([...ui.rows.keys()]).toEqual(["Version"]);
  expect(ui.rows.get("Version")?.textContent).toBe("2026.7.10");
  expect([...gateway.rows.keys()]).toEqual(["Version"]);
  expect(gateway.rows.get("Version")?.textContent).toBe("Unavailable");
  const rows = container.querySelectorAll(".about-build");
  expect(rows[0]?.querySelector(".chat-copy-btn")).not.toBeNull();
  expect(rows[1]?.querySelector(".chat-copy-btn")).toBeNull();
});
