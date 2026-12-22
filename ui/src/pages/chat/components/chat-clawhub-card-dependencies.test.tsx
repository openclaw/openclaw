/* @vitest-environment jsdom */
import { isRecord } from "@openclaw/normalization-core/record-coerce";
import { expect, it } from "vitest";
import type { ClawHubRecommendation } from "../../../../../src/shared/clawhub-recommendations.js";
import { mountSolid } from "../../../test-helpers/mount-solid.ts";
import { createSolidApplicationContextProvider } from "../../../test-helpers/solid-application-context.tsx";
import { waitForSolid } from "../../../test-helpers/solid-settle.ts";
import {
  createClient,
  createContext,
  createDiscoveryDetail,
  createGateway,
  createPlugin,
  createResult,
} from "../../plugins/plugins-page.test-support.ts";
import { ChatClawHubCard } from "./chat-clawhub-card.tsx";

const packages = [
  {
    id: "workspace-assistant",
    ref: "@example/workspace-assistant",
    version: "1.2.0",
    name: "Workspace Assistant",
  },
  { id: "storage", ref: "@example/storage", version: "1.0.0", name: "Storage" },
] as const;
const catalogId = (ref: string) => "ch_" + Buffer.from(ref).toString("base64url");

function setup(variant: "lazy" | "batch", planningError?: string) {
  const installed = new Set<string>();
  const writes: string[] = [];
  const plugin = (entry: (typeof packages)[number]) =>
    createPlugin({
      id: entry.id,
      name: entry.name,
      packageName: entry.ref,
      clawhubPackage: entry.ref,
      version: entry.version,
      installed: installed.has(entry.ref),
      enabled: installed.has(entry.ref),
      state: installed.has(entry.ref) ? "enabled" : "not-installed",
      origin: "official",
    });
  const { client } = createClient(async (method, params) => {
    if (!isRecord(params)) {
      throw new Error("Missing RPC params");
    }
    if (method === "plugins.catalog.get") {
      if (planningError) {
        throw new Error(planningError);
      }
      const entry = packages.find((candidate) => catalogId(candidate.ref) === params.id);
      if (!entry) {
        throw new Error("Unknown package identity");
      }
      const result = createDiscoveryDetail(plugin(entry));
      result.plugin.id = catalogId(entry.ref);
      result.detail.selectedRelease = { version: entry.version };
      result.detail.skills = entry.id === packages[0].id ? [{ name: "gog" }] : [];
      result.detail.dependencyPlan = {
        root: {
          id: entry.id,
          ref: entry.ref,
          version: entry.version,
          installed: installed.has(entry.ref),
          enabled: installed.has(entry.ref),
        },
        plugins:
          entry.id === packages[0].id
            ? [
                {
                  id: packages[1].id,
                  ref: packages[1].ref,
                  version: packages[1].version,
                  name: packages[1].name,
                  installed: installed.has(packages[1].ref),
                  enabled: installed.has(packages[1].ref),
                  skills: [],
                  path: [entry.id, packages[1].id],
                },
              ]
            : [],
        blockers: [],
      };
      return result;
    }
    if (method === "plugins.skills.read") {
      return {
        name: "gog",
        rootPath: "skills/gog",
        entryPath: "SKILL.md",
        files: [{ path: "SKILL.md", sizeBytes: 7, status: "ready", content: "# Skill" }],
        directories: [],
        inventoryComplete: true,
        dependencies: {
          digest: "a".repeat(64),
          binaries: [{ name: "gog", installed: installed.has("gogcli") }],
          installers: [
            {
              id: "brew",
              kind: "brew",
              label: "Install gog",
              specifier: "gogcli",
              bins: ["gog"],
              ready: true,
            },
          ],
        },
      };
    }
    if (method === "plugins.install") {
      if (typeof params.packageName !== "string") {
        throw new Error("Missing install identity");
      }
      writes.push(params.packageName);
      if (variant === "lazy") {
        throw new Error("Installation started before dependency review");
      }
      const entry = packages.find((candidate) => candidate.ref === params.packageName);
      if (!entry) {
        throw new Error("Unexpected install package");
      }
      installed.add(entry.ref);
      return { ok: true, plugin: plugin(entry), restartRequired: false };
    }
    if (method === "skills.install") {
      writes.push("gogcli");
      if (variant === "batch") {
        installed.add("gogcli");
        return { ok: true, message: "Installed" };
      }
      throw new Error("Unexpected CLI installation");
    }
    if (method === "plugins.list") {
      return createResult(packages.map(plugin));
    }
    if (method === "config.get") {
      return { config: {}, sourceConfig: {}, hash: "fixture", valid: true, issues: [] };
    }
    throw new Error("Unexpected RPC: " + method);
  });
  const harness = createGateway(client);
  const provider = createSolidApplicationContextProvider(createContext(harness.gateway));
  const recommendation: ClawHubRecommendation = {
    type: "clawhub",
    kind: "plugin",
    id: catalogId(packages[0].ref),
    name: variant === "batch" ? "Required plugins" : packages[0].name,
    official: true,
    installed: false,
    ...(variant === "lazy"
      ? { loadOn: "interaction" as const }
      : {
          installations: packages.map((entry) => ({
            packageName: entry.ref,
            version: entry.version,
          })),
        }),
  };
  const mount = () =>
    mountSolid(
      () => (
        <ChatClawHubCard
          recommendation={recommendation}
          agentId="main"
          sessionKey="agent:main:main"
        />
      ),
      { wrapper: provider.wrapper },
    );
  return { view: mount(), writes, installed, mount };
}

it("shows newly discovered dependencies for consent instead of auto-installing from a lazy card", async () => {
  const { view, writes } = setup("lazy");
  await waitForSolid(() =>
    expect(view.queryByRole("button", { name: "Install", exact: true })).not.toBeNull(),
  );
  view.getByRole("button", { name: "Install", exact: true }).click();
  await waitForSolid(() => expect(view.queryByText("gogcli", { exact: true })).not.toBeNull());
  expect(writes).toEqual([]);
  expect(view.getByRole("button", { name: "Install 3 items", exact: true })).toHaveProperty(
    "disabled",
    false,
  );
});

it("renders one batch card and requests each selected package only once", async () => {
  const { view, writes } = setup("batch");
  await waitForSolid(() =>
    expect(view.queryByRole("button", { name: "Install 3 items", exact: true })).not.toBeNull(),
  );
  expect(
    view.getAllByRole("region", { name: "Install Required plugins?", exact: true }),
  ).toHaveLength(1);
  expect(writes).toEqual([]);
  view.getByRole("button", { name: "Install 3 items", exact: true }).click();
  await waitForSolid(() => expect(writes).toEqual([packages[1].ref, "gogcli", packages[0].ref]));
  await waitForSolid(() =>
    expect(view.getByRole("button", { name: "Installed", exact: true })).toHaveProperty(
      "disabled",
      true,
    ),
  );
});

it("rechecks completed requirements after a plugin is removed without reconnecting", async () => {
  const { view, writes, installed, mount } = setup("batch");
  await waitForSolid(() =>
    expect(view.queryByRole("button", { name: "Install 3 items", exact: true })).not.toBeNull(),
  );
  view.getByRole("button", { name: "Install 3 items", exact: true }).click();
  await waitForSolid(() =>
    expect(view.queryByRole("button", { name: "Installed", exact: true })).not.toBeNull(),
  );
  view.unmount();
  installed.delete(packages[1].ref);
  const reopened = mount();
  await waitForSolid(() =>
    expect(reopened.queryByRole("button", { name: "Install 1 item", exact: true })).not.toBeNull(),
  );
  reopened.getByRole("button", { name: "Install 1 item", exact: true }).click();
  await waitForSolid(() =>
    expect(writes).toEqual([packages[1].ref, "gogcli", packages[0].ref, packages[1].ref]),
  );
});

it("shows the actual planning error instead of an error accessor", async () => {
  const { view, writes } = setup("batch", "Registry metadata is unavailable. Try again.");
  await waitForSolid(() =>
    expect(
      view.queryByText("Registry metadata is unavailable. Try again.", { exact: true }),
    ).not.toBeNull(),
  );
  expect(writes).toEqual([]);
});
