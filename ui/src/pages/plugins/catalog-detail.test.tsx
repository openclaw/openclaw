import type { JSX } from "@solidjs/web";
import { createSignal, flush } from "solid-js";
import { afterEach, expect, it, onTestFinished, vi } from "vitest";
import { captureI18nStateForTesting } from "../../i18n/lib/translate.test-support.ts";
import { i18n } from "../../i18n/lib/translate.ts";
import { domProbe } from "../../test-helpers/dom-probe.ts";
import { mountSolid, cleanupSolid } from "../../test-helpers/mount-solid.ts";
import { waitForSolid } from "../../test-helpers/solid-settle.ts";
import {
  renderPluginCatalogDetail as Detail,
  type PluginCatalogDetailProps as Props,
} from "./catalog-detail.tsx";
import {
  renderPluginCompatibilityNotices as compatibilityNotices,
  renderPluginMetadata as metadata,
  renderPluginPublisher as publisher,
} from "./overview.tsx";
import { createDiscoveryDetail, createPlugin } from "./plugins-page.test-support.ts";

afterEach(cleanupSolid);

const detailProps = (result = createDiscoveryDetail(), overrides: Partial<Props> = {}): Props => ({
  connected: true,
  result,
  backHref: "/plugins",
  onBack: vi.fn(),
  onRetry: vi.fn(),
  canInstall: true,
  installBlockedReason: null,
  onInstall: vi.fn(),
  onOpenMcpServer: vi.fn(),
  iconUrls: {},
  ...overrides,
});
function mount(result = createDiscoveryDetail(), overrides: Partial<Props> = {}) {
  return render(() => <Detail {...detailProps(result, overrides)} />);
}

it.each([false, true])(
  "keeps Ask available when installation is blocked (installed=%s)",
  (installed) => {
    const result = createDiscoveryDetail(createPlugin({ installed }));
    const onInstall = vi.fn();
    const onAskPlugin = vi.fn();
    const { query } = mount(result, { canInstall: false, onInstall, onAskPlugin });
    expect(query(".plugin-capabilities")).toBeNull();
    const actions = query(".plugin-catalog-detail__actions")!;
    const primaryButton = actions.querySelector<HTMLButtonElement>("button.primary")!;
    expect(primaryButton.textContent?.trim()).toBe(installed ? "Ask OpenClaw" : "Install");
    expect(actions.querySelectorAll("button.primary")).toHaveLength(1);
    primaryButton.click();
    expect(onInstall).not.toHaveBeenCalled();
    const ask = [...actions.querySelectorAll<HTMLButtonElement>("button")].find(
      (button) => button.textContent?.trim() === "Ask OpenClaw",
    )!;
    ask.click();
    expect(onAskPlugin).toHaveBeenCalledTimes(installed ? 2 : 1);
  },
);

it("renders complete catalog content in capability order", () => {
  const result = createDiscoveryDetail(createPlugin({ origin: "official" }));
  const imageUrl = "https://example.com/icon.png";
  result.plugin.catalog.imageUrl = imageUrl;
  result.plugin.catalog.name = "Media Studio";
  result.plugin.catalog.summary = "Create videos.";
  result.detail.contracts = {
    videoGenerationProviders: ["heygen", "heygen-alias"],
    gatewayMethodDispatch: ["internal-dispatch"],
    tools: ["render_status"],
  };
  result.detail.uiCapabilities = ["link-reader", "widget"];
  result.detail.skills = [{ name: "video-guide" }];
  result.detail.mcpServers = ["media-server"];
  result.detail.mcpServerDetails = [
    { name: "media-server", url: "https://mcp.example.com/media", auth: "oauth" },
  ];
  const onOpenMcpServer = vi.fn();
  const { query, all, container } = mount(result, {
    iconUrls: { [imageUrl]: "blob:package-icon" },
    onOpenMcpServer,
  });
  expect(query(".plugin-catalog-detail__icon .plugins-tile--white")).not.toBeNull();
  expect(query(".plugin-capabilities h2 svg, .plugin-capabilities details")).toBeNull();
  const buttons = [...all<HTMLButtonElement>(".plugin-capabilities button")];
  expect(buttons).toHaveLength(1);
  expect(buttons[0]!.textContent).toContain("Media Studio");
  expect(buttons[0]!.textContent).toContain("Create videos.");
  expect(buttons[0]!.querySelector("img")?.src).toBe("blob:package-icon");
  expect(container.textContent).not.toContain("https://mcp.example.com/media");
  buttons[0]!.click();
  expect(onOpenMcpServer).toHaveBeenCalledExactlyOnceWith(
    expect.objectContaining({ name: "media-server", url: "https://mcp.example.com/media" }),
  );
  expect([...all(".plugin-capabilities h2")].map((heading) => heading.textContent)).toEqual([
    "Capabilities",
    "Extensions",
    "Skills",
    "Tools",
    "Apps",
  ]);
  expect(container.textContent).not.toMatch(/internal-dispatch|heygen-alias/);
});

it("falls back to the server icon rather than publisher artwork if the package icon fails", () => {
  const result = createDiscoveryDetail();
  const imageUrl = "https://example.com/icon.png";
  const authorUrl = "https://example.com/author.png";
  result.plugin.catalog.imageUrl = imageUrl;
  result.detail.author = { handle: "acme", official: true, imageUrl: authorUrl };
  result.detail.mcpServers = ["media-server"];
  const { query } = mount(result, {
    iconUrls: { [imageUrl]: "blob:package", [authorUrl]: "blob:author" },
  });
  const icon = query(".plugin-capabilities button .plugin-capability__icon")!;
  icon.querySelector("img")!.dispatchEvent(new Event("error"));
  flush();
  expect(icon.querySelector("img")).toBeNull();
  expect(icon.querySelector("svg")).not.toBeNull();
});

it("keeps catalog app IDs separate from publisher artwork and same-named skills", () => {
  const result = createDiscoveryDetail();
  result.plugin.catalog.name = "Example.com";
  result.detail.packageName = "@acme/example";
  const imageUrl = "https://example.com/publisher.png";
  result.detail.author = { handle: "acme", official: true, imageUrl };
  result.detail.skills = [{ name: "example-finance", description: "Look up market prices." }];
  result.detail.mcpServers = ["example", "example-finance", "exampleother-search"];
  const onOpenMcpServer = vi.fn();
  const { all } = mount(result, { iconUrls: { [imageUrl]: "blob:publisher" }, onOpenMcpServer });
  const rows = [...all<HTMLButtonElement>(".plugin-capabilities button")];
  expect(rows.map((row) => row.textContent)).toEqual(result.detail.mcpServers);
  expect(rows[1]!.querySelector("img")).toBeNull();
  rows[1]!.click();
  expect(onOpenMcpServer).toHaveBeenCalledExactlyOnceWith({ name: "example-finance" });
});

it("retains catalog controls when the same accepted plugin is enriched", async () => {
  let refresh = () => {};
  const initialResult = createDiscoveryDetail(createPlugin({ installed: false }));
  const onInstall = vi.fn();
  const view = mountSolid(() => {
    const [result, setResult] = createSignal(initialResult);
    refresh = () => {
      setResult({
        ...initialResult,
        detail: { ...initialResult.detail, readme: "Updated content" },
      });
    };
    return <Detail {...detailProps(result(), { onInstall })} />;
  });
  await waitForSolid(() => expect(view.container.querySelector("button.primary")).not.toBeNull());
  const button = view.container.querySelector<HTMLButtonElement>("button.primary")!;
  refresh();
  flush();
  expect(view.container.querySelector(".plugin-catalog-detail--loading")).toBeNull();
  expect(view.container.querySelector("button.primary")).toBe(button);
  button.click();
  expect(onInstall).toHaveBeenCalledOnce();
});
const views = new WeakMap<Element, { unmount: () => void }>();
function render(content: () => JSX.Element, container = document.createElement("div")) {
  views.get(container)?.unmount();
  const view = mountSolid(content, { container });
  views.set(container, view);
  flush();
  return { container, ...domProbe(container) };
}
const notice = {
  code: "deprecated-sdk-api" as const,
  severity: "info" as const,
  message: "Uses older OpenClaw APIs. Migration date: Dec 31, 2026. Check for a plugin update.",
  removalDate: "2026-12-31",
  migrationGuideUrl: "https://docs.openclaw.ai/plugins/sdk-migration",
  apis: [],
};
function renderNotice(overrides: Partial<typeof notice> = {}) {
  return render(() => compatibilityNotices([{ ...notice, ...overrides }]));
}

it("localizes a mounted compatibility notice from its structured removal date", async () => {
  onTestFinished(captureI18nStateForTesting());
  const translate = i18n.t.bind(i18n);
  const translation = vi.spyOn(i18n, "t").mockImplementation((key, params) => {
    if (i18n.getLocale() === "de") {
      if (key === "pluginsPage.compatibilityDeprecatedDated") {
        return `Verwendet ältere OpenClaw-APIs. Migrationsdatum: ${params?.date}.`;
      }
      if (key === "pluginsPage.compatibilityDetails") {
        return "Mehr erfahren";
      }
    }
    return translate(key, params);
  });
  onTestFinished(() => translation.mockRestore());
  await i18n.setLocale("en");
  const { container } = renderNotice({ message: "Server-only English fallback" });
  expect(container.textContent).toBe(
    "Uses older OpenClaw APIs. Migration date: Dec 31, 2026. Check for a plugin update. Details",
  );
  await i18n.setLocale("de");
  flush();
  expect(container.textContent).toBe(
    "Verwendet ältere OpenClaw-APIs. Migrationsdatum: 31. Dez. 2026. Mehr erfahren",
  );
});

it("uses catalog copy when a compatibility notice has no removal date", () => {
  const { container } = renderNotice({
    message: "Server-only English fallback",
    removalDate: undefined,
  });
  expect(container.textContent).toBe(
    "Uses older OpenClaw APIs. It keeps working for now; check for a plugin update. Details",
  );
});

it("normalizes shorthand repositories and keeps documentation separate", () => {
  const result = createDiscoveryDetail();
  const repository = "https://github.com/Acme/plugin";
  const documentation = `${repository}/blob/main/docs/setup.md`;
  result.detail.repositoryUrl = "Acme/plugin";
  result.detail.documentationUrl = documentation;
  const { container, all, query, attr, text } = render(() => metadata(result));
  expect(attr(".plugin-metadata__repository", "href")).toBe(repository);
  expect(text(".plugin-metadata__repository")).toContain("Acme/plugin");
  const links = [...all(".plugin-metadata__link-value a")];
  expect(links.map((link) => link.getAttribute("href"))).toEqual([repository, documentation]);
  expect(links.every((link) => link.getAttribute("rel") === "noopener noreferrer")).toBe(true);
  expect(container.textContent).not.toContain("View on ClawHub");
  expect(query(`a[href="${documentation}"]`)).not.toBeNull();
});

it("omits absent publishers and only badges authoritative publisher status", () => {
  const result = createDiscoveryDetail();
  result.plugin.catalog.official = true;
  result.detail.author = { handle: "acme", displayName: "Acme" };
  const { container, query, text } = render(() => publisher(undefined));
  expect(container.children).toHaveLength(0);
  render(() => publisher(undefined, "Local publisher"), container);
  expect(text("strong")).toBe("Local publisher");
  render(() => publisher(result), container);
  expect(query('a[href="https://clawhub.ai/acme"]')).not.toBeNull();
  expect(query('[aria-label="Official"]')).toBeNull();
  result.detail.author.official = true;
  render(() => publisher(result), container);
  expect(query('[aria-label="Official"]')).not.toBeNull();
});

it.each([
  ["clean", 3],
  ["review", 2],
  ["malicious", 1],
  ["unknown", 0],
] as const)("shows %s audit with %i bars and the exact ClawHub link", (verdict, count) => {
  const url = "https://clawhub.ai/acme/plugins/demo/security-audit?version=1.0";
  const result = createDiscoveryDetail();
  result.detail.security = { status: verdict, verdict, auditUrl: url };
  const { all, attr } = render(() => metadata(result));
  expect(all(".is-filled")).toHaveLength(count);
  expect(attr("a", "href")).toBe(url);
});

it.each(["clean", "review", "custom-status"])(
  "localizes known audit badges but preserves %s protocol values",
  (status) => {
    const translate = vi.spyOn(i18n, "t").mockReturnValue("localized audit label");
    onTestFinished(() => translate.mockRestore());
    const result = createDiscoveryDetail();
    result.detail.security = { status, verdict: status, auditUrl: "https://example.com/audit" };
    const { query } = render(() => metadata(result));
    expect(query(".plugin-catalog-detail__security-verdict")?.textContent).toBe(
      status === "custom-status" ? status : "localized audit label",
    );
    if (status !== "custom-status") {
      expect(translate).toHaveBeenCalledWith(
        status === "clean" ? "pluginsPage.auditClean" : "pluginsPage.auditReview",
        undefined,
      );
    }
  },
);
