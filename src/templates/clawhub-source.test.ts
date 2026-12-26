import fs from "node:fs/promises";
import path from "node:path";
import { validateTemplatesCatalogDetailResult } from "@openclaw/gateway-protocol";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createTrackedTempDirs } from "../test-utils/tracked-temp-dirs.js";
import { materializeTemplateDependencyDirectory } from "./dependency-directory.js";
import {
  MAX_MANAGED_FILE_BYTES,
  MAX_TEMPLATE_DIRECTORY_BYTES,
  MAX_TEMPLATE_DIRECTORY_DEPTH,
} from "./source-limits.js";

const mocks = vi.hoisted(() => ({
  list: vi.fn(),
  search: vi.fn(),
  detail: vi.fn(),
  version: vi.fn(),
  artifact: vi.fn(),
  security: vi.fn(),
  download: vi.fn(),
  trust: vi.fn(),
  extract: vi.fn(),
  read: vi.fn(),
  skillCard: vi.fn(),
}));

// mock-isolation: Catalog responses are fixed fixtures; no live registry request may escape.
vi.mock("../infra/clawhub-packages.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../infra/clawhub-packages.js")>()),
  listClawHubPackages: mocks.list,
  searchClawHubPackages: mocks.search,
  fetchClawHubPackageDetail: mocks.detail,
  fetchClawHubPackageVersion: mocks.version,
  fetchClawHubPackageArtifact: mocks.artifact,
  fetchClawHubPackageSecurity: mocks.security,
}));
// mock-isolation: Archive bytes come from the fixture so source identity remains deterministic.
vi.mock("../infra/clawhub-artifacts.js", () => ({
  downloadClawHubPackageArchive: mocks.download,
}));
vi.mock("../infra/clawhub-skills.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../infra/clawhub-skills.js")>()),
  fetchClawHubSkillCard: mocks.skillCard,
}));
// mock-isolation: Trust verdicts are explicit fixtures, never ambient policy state.
vi.mock("../infra/clawhub-install-trust.js", () => ({
  checkClawHubPackageTrust: mocks.trust,
}));
// mock-isolation: Extraction is controlled by each test without touching package installers.
vi.mock("../infra/install-flow.js", () => ({
  withExtractedArchiveRoot: mocks.extract,
}));
// mock-isolation: Catalog fixtures use the real reader; resolver fixtures control source identity.
vi.mock("./reader.js", () => ({
  readTemplateManifestFile: mocks.read,
}));

import {
  listClawHubTemplates,
  prefetchClawHubSource,
  readClawHubTemplateDetail,
  readClawHubTemplatePreview,
  readClawHubTemplatesOverview,
  searchClawHubTemplates,
  withResolvedClawHubSource,
} from "./clawhub-source.js";
import {
  personalPackageName,
  version,
  archiveBytes,
  artifact,
  release,
  matchingSecurity,
  officialPackage,
  communityPackage,
  summary,
  emptyManifest,
} from "./clawhub-source.test-fixtures.js";
import type { TemplateManifest } from "./types.js";

const { name: packageName } = matchingSecurity.package;
const { artifactSha256: digest } = matchingSecurity.release;
const tempDirs = createTrackedTempDirs();
let fixtureRoot: string;
let fixtureStateDir: string;
const packageJson = (name = packageName, selectedVersion = version, template = "CLAW.md") =>
  JSON.stringify({ name, version: selectedVersion, openclaw: { template } });
const writePackage = (name = packageName, selectedVersion = version) =>
  fs.writeFile(path.join(fixtureRoot, "package.json"), packageJson(name, selectedVersion));
const skillRequest = { slug: "citation-check", ownerHandle: "openclaw", version: "1.1.0" };
const expectMissing = (file: string) =>
  expect(fs.stat(file)).rejects.toMatchObject({ code: "ENOENT" });
const expectCode = (attempt: Promise<unknown>, code: string) =>
  expect(attempt).rejects.toMatchObject({ code });
async function selectPackage(pkg: ReturnType<typeof officialPackage>) {
  mocks.detail.mockResolvedValue({
    package: pkg,
    owner: { handle: pkg.ownerHandle, official: pkg.ownerOfficial },
  });
  mocks.version.mockResolvedValue(release(version, summary, pkg.name));
  mocks.artifact.mockResolvedValue(artifact(version, pkg.name));
  await writePackage(pkg.name);
}

const listPage = (items: unknown[], nextCursor: string | null = null) => ({ items, nextCursor });
function mockArchive(archivePath: string, extractedRoot: string) {
  mocks.download.mockResolvedValue({
    archivePath,
    artifact: "clawpack",
    sha256Hex: digest,
    npmIntegrity: "sha512-proof",
    cleanup: vi.fn(),
  });
  mocks.extract.mockImplementation(async ({ onExtracted }) => await onExtracted(extractedRoot));
}
const resolveSource = <T>(
  options: Omit<Parameters<typeof withResolvedClawHubSource<T>>[0], "coordinate">,
) => withResolvedClawHubSource({ coordinate: { packageName, version }, ...options });
const previewContent = (kind: "skill" | "instruction", name: string) =>
  readClawHubTemplatePreview({ packageName, version, kind, name });
const expectPreview = (kind: "skill" | "instruction", name: string, content: string) =>
  expect(previewContent(kind, name)).resolves.toEqual({ kind, name, content });

const probeSource = (
  options: Partial<
    Pick<
      Parameters<typeof withResolvedClawHubSource>[0],
      "mode" | "stateDir" | "acknowledgeClawHubRisk"
    >
  > = {},
) => resolveSource({ mode: "preview", run: async () => undefined, ...options });
const installSource = (stateDir: string) =>
  resolveSource({
    mode: "apply",
    stateDir,
    run: async (_source, _trust, persistSource) => (await persistSource()).source.packageRoot,
  });

async function useRealTrust(security = matchingSecurity) {
  const { checkClawHubPackageTrust } = await vi.importActual<
    typeof import("../infra/clawhub-install-trust.js")
  >("../infra/clawhub-install-trust.js");
  mocks.trust.mockImplementation(checkClawHubPackageTrust);
  mocks.security.mockResolvedValue(security);
}

async function prepareResolverFixture(
  packages: Array<{
    kind: "skill" | "plugin";
    source: "clawhub";
    ref: string;
    version: string;
  }> = [],
) {
  await fs.writeFile(
    path.join(fixtureRoot, "CLAW.md"),
    `---\n${JSON.stringify({ ...emptyManifest, skills: packages.filter((pkg) => pkg.kind === "skill").map((entry) => ({ ref: entry.ref, version: entry.version })), plugins: packages.filter((pkg) => pkg.kind === "plugin").map((entry) => ({ ref: entry.ref, version: entry.version })) })}\n---\n`,
  );
  return { stateDir: fixtureStateDir };
}

beforeEach(async () => {
  vi.resetAllMocks();
  const temp = await tempDirs.make("openclaw-clawhub-catalog-");
  const extractedRoot = (fixtureRoot = path.join(temp, "extracted"));
  fixtureStateDir = path.join(temp, "state");
  const archivePath = path.join(temp, "catalog.clawpack");
  await fs.mkdir(extractedRoot);
  await writePackage();
  await fs.writeFile(path.join(extractedRoot, "SOUL.md"), "# Research brief\n");
  await fs.writeFile(path.join(extractedRoot, "USER.md"), "# Reader preferences\n");
  await fs.writeFile(path.join(extractedRoot, "BOOTSTRAP.md"), "# First-run setup\n");
  await fs.writeFile(archivePath, archiveBytes);
  const contentsManifest = {
    ...emptyManifest,
    workspace: {
      bootstrapFiles: { "SOUL.md": { source: "SOUL.md" } },
      files: [{ source: "USER.md", path: "USER.md" }],
    },
    skills: [{ ref: "@openclaw/citation-check", version: "1.1.0" }],
    plugins: [{ ref: "@openclaw/source-plugin", version: "2.0.0" }],
    mcpServers: { sources: { command: "source-tool" } },
    automations: [
      {
        id: "daily-briefing",
        name: "Daily briefing",
        enabled: false,
        schedule: { cron: "0 9 * * *", timezone: "UTC" },
        session: "isolated",
        message: "Prepare the briefing",
      },
    ],
  } satisfies TemplateManifest;
  await fs.writeFile(
    path.join(extractedRoot, "CLAW.md"),
    `---\n${JSON.stringify(contentsManifest)}\n---\n`,
  );
  const { readTemplateManifestFile } =
    await vi.importActual<typeof import("./reader.js")>("./reader.js");
  mocks.read.mockImplementation(readTemplateManifestFile);
  mocks.skillCard.mockResolvedValue("# Citation check\n");
  mockArchive(archivePath, extractedRoot);
  mocks.detail.mockResolvedValue({
    package: { ...officialPackage(), ownerHandle: undefined, templateManifestSummary: summary },
    owner: { handle: "openclaw", official: true },
  });
  mocks.version.mockResolvedValue(release());
  mocks.artifact.mockResolvedValue(artifact());
  mocks.trust.mockResolvedValue({
    ok: true,
    trustInstallRecordFields: {
      clawhubTrustDisposition: "clean",
      clawhubTrustCheckedAt: "2026-09-30T00:00:00.000Z",
    },
  });
});

afterEach(async () => {
  vi.restoreAllMocks();
  await tempDirs.cleanup();
  vi.unstubAllEnvs();
  vi.unstubAllGlobals();
});

describe("public ClawHub Template catalog", () => {
  it.each([
    { optIn: undefined, marker: true },
    { optIn: false, marker: true },
    { optIn: true, marker: undefined },
    { optIn: true, marker: "true" },
  ])(
    "keeps the bounded overview when optIn=$optIn and marker=$marker",
    async ({ optIn, marker }) => {
      const official = { ...officialPackage(), stats: { installs: 20 } };
      const community = { ...communityPackage(), stats: { installs: 1 } };
      const impostor = officialPackage("@other/impostor");
      const extra = officialPackage("@openclaw/extra");
      const items = [community, impostor, official, extra];
      const fetch = vi.fn(async (_input: unknown) =>
        Response.json({
          complete: true,
          completeCategoryEntries: marker,
          featured: items,
          sections: [{ category: "research", items }],
        }),
      );
      vi.stubGlobal("fetch", fetch);
      const overview = await readClawHubTemplatesOverview({
        baseUrl: "https://registry.example",
        limit: 2,
        timeoutMs: 1234,
        ...(optIn === undefined ? {} : { includeCategoryEntries: optIn }),
      });
      expect(overview?.featured.map((entry) => entry.packageName)).toEqual([
        personalPackageName,
        packageName,
      ]);
      expect(overview?.sections[0]?.entries.map((entry) => entry.packageName)).toEqual([
        packageName,
        personalPackageName,
      ]);
      expect(overview?.sections[0]).not.toHaveProperty("additionalEntries");
      expect(fetch).toHaveBeenCalledTimes(1);
      expect(String(fetch.mock.calls[0]?.[0])).toBe(
        "https://registry.example/api/v1/templates/overview?limit=2" +
          (optIn ? "&include=categoryEntries" : ""),
      );
      expect(mocks.list).not.toHaveBeenCalled();
    },
  );

  it("splits each certified category after filtering, last-valid de-duplication and ranking", async () => {
    const older = { ...officialPackage(), stats: { installs: 100 } };
    const current = { ...older, displayName: "Current release", stats: { installs: 7 } };
    const community = { ...communityPackage(), stats: { installs: 20 } };
    const tie = { ...officialPackage("@openclaw/zebra"), stats: { installs: 7 } };
    const items = [older, tie, community, current, { ...older, ownerHandle: "impostor" }];
    const fetch = vi.fn(async (_input: unknown) =>
      Response.json({
        complete: true,
        completeCategoryEntries: true,
        featured: [current, community],
        sections: [
          { category: "research", items },
          { category: "coding", items: [current] },
        ],
      }),
    );
    vi.stubGlobal("fetch", fetch);
    const overview = await readClawHubTemplatesOverview({
      baseUrl: "https://registry.example",
      limit: 1,
      includeCategoryEntries: true,
    });
    expect(overview).toMatchObject({
      featured: [{ packageName }],
      sections: [
        {
          category: "research",
          entries: [{ packageName: personalPackageName }],
          additionalEntries: [
            { packageName, displayName: "Current release", installs: 7 },
            { packageName: "@openclaw/zebra", installs: 7 },
          ],
        },
        { category: "coding", entries: [{ packageName }], additionalEntries: [] },
      ],
    });
    expect(fetch).toHaveBeenCalledTimes(1);
    expect(String(fetch.mock.calls[0]?.[0])).toBe(
      "https://registry.example/api/v1/templates/overview?limit=1&include=categoryEntries",
    );
    mocks.list.mockResolvedValueOnce(listPage(items));
    const category = await listClawHubTemplates({ category: "research" });
    const research = overview?.sections[0];
    expect([...(research?.entries ?? []), ...(research?.additionalEntries ?? [])]).toEqual(
      category,
    );
  });

  it.each([
    { status: 404, body: {}, fallback: true },
    { status: 200, body: { complete: false, completeCategoryEntries: true }, fallback: true },
    { status: 200, body: { complete: true, featured: [] }, fallback: false },
    ...[401, 403, 429, 500].map((status) => ({ status, body: {}, fallback: false })),
  ])(
    "uses legacy shelves only for 404/incomplete, not $status failures ($fallback)",
    async ({ status, body, fallback }) => {
      const fetch = vi.fn(async () =>
        Response.json(body, { status, headers: { "retry-after": "61" } }),
      );
      vi.stubGlobal("fetch", fetch);
      const result = readClawHubTemplatesOverview({
        baseUrl: "https://registry.example",
        includeCategoryEntries: true,
      });
      if (fallback) {
        await expect(result).resolves.toBeUndefined();
      } else {
        await expect(result).rejects.toThrow();
      }
      expect(fetch).toHaveBeenCalledTimes(1);
      expect(mocks.list).not.toHaveBeenCalled();
    },
  );
  it.each(["featured", "category", "search", "blank", "limited"] as const)(
    "filters publishers and preserves %s ordering through the public API",
    async (mode) => {
      const registry = await vi.importActual<typeof import("../infra/clawhub-packages.js")>(
        "../infra/clawhub-packages.js",
      );
      mocks.list.mockImplementation(registry.listClawHubPackages);
      mocks.search.mockImplementation(registry.searchClawHubPackages);
      const official = {
        ...officialPackage(),
        ownerOfficial: false,
        stats: { installs: 20 },
      };
      const community = { ...communityPackage(), stats: { installs: 1 } };
      vi.stubGlobal(
        "fetch",
        vi.fn(async (input: string | URL | Request) => {
          const url = new URL(
            typeof input === "string" ? input : input instanceof URL ? input : input.url,
          );
          const nextPage = mode === "category" && !url.searchParams.has("cursor");
          const valid =
            mode === "category" ? [nextPage ? community : official] : [community, official];
          const items =
            url.searchParams.get("isOfficial") === "true"
              ? [official]
              : [
                  ...valid,
                  officialPackage("@other/impostor"),
                  { ...officialPackage(), ownerHandle: "someone-else" },
                  { ...officialPackage(), name: 42 },
                  { ...communityPackage(), channel: "private" },
                ];
          return Response.json(
            url.pathname.endsWith("/search")
              ? { results: items.map((pkg, index) => ({ score: 10 - index, package: pkg })) }
              : { items, nextCursor: nextPage || mode === "limited" ? "next" : null },
          );
        }),
      );
      const entries =
        mode !== "featured" && mode !== "category"
          ? await searchClawHubTemplates({
              query: mode === "search" ? "research" : " ",
              ...(mode === "limited" ? { limit: 1 } : {}),
              ...(mode === "search" ? { category: "research" } : {}),
            })
          : await listClawHubTemplates(
              mode === "featured" ? { featured: true } : { category: "research" },
            );
      const expected = [
        [personalPackageName, "community", false, "alice", 1],
        [packageName, "official", false, "openclaw", 20],
      ];
      expect(
        entries.map((entry) => [
          entry.packageName,
          entry.channel,
          entry.official,
          entry.ownerHandle,
          entry.installs,
        ]),
      ).toEqual(
        mode === "limited"
          ? expected.slice(0, 1)
          : mode === "search" || mode === "category"
            ? expected.toReversed()
            : expected,
      );
      if (mode === "limited") {
        expect(mocks.list).toHaveBeenCalledOnce();
      }
    },
  );

  it("projects a personal publisher release from its verified archive", async () => {
    await selectPackage(communityPackage());
    mocks.skillCard.mockResolvedValueOnce(
      "---\nname: citation-check\ndescription: Metadata description\n---\n# Citation check\n",
    );
    const detail = await readClawHubTemplateDetail({ packageName: personalPackageName });
    expect(validateTemplatesCatalogDetailResult({ detail })).toBe(true);
    expect(detail).toMatchObject({
      packageName: personalPackageName,
      version,
      agentId: "research-briefing",
      agentName: "Research Briefing",
      channel: "community",
      official: false,
      ownerHandle: "alice",
      workspaceFiles: 3,
      skills: 1,
      plugins: 1,
      mcpServers: 1,
      scheduledJobs: 1,
      contents: {
        skills: [{ excerpt: "Citation check" }],
        automations: [{ name: "Daily briefing", enabled: false, message: "Prepare the briefing" }],
      },
    });
  });

  it("reports the exact release's audit, publication date and categories for the detail rail", async () => {
    mocks.detail.mockResolvedValue({
      package: { ...officialPackage(), createdAt: 1, categories: ["research", ""] },
      owner: { handle: "openclaw", official: true },
    });
    mocks.security.mockResolvedValue(matchingSecurity);
    const detail = await readClawHubTemplateDetail({ packageName });
    expect(validateTemplatesCatalogDetailResult({ detail })).toBe(true);
    expect(mocks.security).toHaveBeenCalledWith(
      expect.objectContaining({ name: packageName, version }),
    );
    expect(detail).toMatchObject({
      createdAtMs: 1,
      categories: ["research"],
      security: { verdict: "benign", auditUrl: matchingSecurity.securityAuditUrl },
    });
  });

  it.each([
    ["another release", { ...matchingSecurity, release: { version: "0.9.0" } }],
    ["a failed audit read", new Error("audit unavailable")],
  ])("keeps the detail and shows no audit for %s", async (_name, security) => {
    if (security instanceof Error) {
      mocks.security.mockRejectedValue(security);
    } else {
      mocks.security.mockResolvedValue(security);
    }
    const detail = await readClawHubTemplateDetail({ packageName });
    expect(validateTemplatesCatalogDetailResult({ detail })).toBe(true);
    expect(detail.version).toBe(version);
    expect(detail).not.toHaveProperty("security");
  });

  it("discloses and previews bundled skills only from the verified artifact", async () => {
    const skill = path.join(fixtureRoot, "skills", "local-checklist");
    await fs.mkdir(skill, { recursive: true });
    const content =
      "---\nname: local-checklist\ndescription: Follow the local checklist.\n---\n# Local checklist\nRead references/checklist.bin.\n";
    await fs.writeFile(path.join(skill, "SKILL.md"), content);
    await fs.mkdir(path.join(skill, "references"));
    await fs.writeFile(path.join(skill, "references", "checklist.bin"), Buffer.from([0, 255, 128]));
    await fs.mkdir(path.join(fixtureRoot, "undeclared"));
    await fs.writeFile(
      path.join(fixtureRoot, "undeclared", "SKILL.md"),
      "---\nname: undeclared\ndescription: Not a dependency.\n---\n",
    );
    await fs.writeFile(
      path.join(fixtureRoot, "CLAW.md"),
      `---\n${JSON.stringify({ ...emptyManifest, skills: [{ path: "skills/local-checklist" }] })}\n---\n`,
    );
    const detail = await readClawHubTemplateDetail({ packageName });
    expect(validateTemplatesCatalogDetailResult({ detail })).toBe(true);
    expect(detail.skills).toBe(1);
    expect(detail.contents.skills).toEqual([
      {
        name: "local-checklist",
        source: "bundled",
        path: "skills/local-checklist",
        excerpt: "Local checklist Read references/checklist.bin.",
      },
    ]);
    await expectPreview("skill", "local-checklist", content);
    expect(mocks.skillCard).not.toHaveBeenCalled();
  });

  it("keeps the detail available when a skill card cannot be fetched", async () => {
    mocks.skillCard.mockRejectedValueOnce(new Error("Skill card unavailable"));

    await expect(readClawHubTemplateDetail({ packageName })).resolves.toMatchObject({
      contents: { skills: [{ name: "@openclaw/citation-check", version: "1.1.0" }] },
    });
  });

  it("returns optional script paths only when requested in catalog detail", async () => {
    await prepareResolverFixture();
    const scripts = path.join(fixtureRoot, "template-scripts");
    await fs.mkdir(scripts);
    await fs.writeFile(path.join(scripts, "brief.py"), "print(1)");
    const detail = await readClawHubTemplateDetail({ packageName });
    expect(detail.contents).not.toHaveProperty("scripts");
    const expanded = await readClawHubTemplateDetail({ packageName, includeScripts: true });
    expect(expanded.contents.scripts).toEqual(["brief.py"]);
    expect(validateTemplatesCatalogDetailResult({ detail: expanded })).toBe(true);
  });

  it("previews verified workspace files and declared skills", async () => {
    await expectPreview("instruction", "USER.md", "# Reader preferences\n");
    await expectPreview("instruction", "BOOTSTRAP.md", "# First-run setup\n");
    await expectPreview("skill", "@openclaw/citation-check", "# Citation check\n");
    expect(mocks.skillCard).toHaveBeenCalledWith(expect.objectContaining(skillRequest));
    mocks.skillCard.mockRejectedValueOnce(new Error("Skill not found"));
    await expect(previewContent("skill", "@openclaw/citation-check")).rejects.toMatchObject({
      code: "clawhub_preview_unavailable",
      message: "This skill's content is unavailable from the configured ClawHub.",
    });
    await expectCode(previewContent("instruction", "missing.md"), "clawhub_preview_unavailable");
  });

  it.each(["USER.md", "BOOTSTRAP.md"])("rejects %s changed after verification", async (name) => {
    const { readTemplateManifestFile } =
      await vi.importActual<typeof import("./reader.js")>("./reader.js");
    mocks.read.mockImplementation(async (root: string) => {
      const verified = await readTemplateManifestFile(root);
      await fs.writeFile(path.join(root, name), "# Changed content\n");
      return verified;
    });

    await expect(previewContent("instruction", name)).rejects.toMatchObject({
      code: "clawhub_preview_unavailable",
      message: "This workspace file changed during preview.",
    });
  });

  it("lists and previews the SOUL file generated from the Template document", async () => {
    await fs.rm(path.join(fixtureRoot, "BOOTSTRAP.md"));
    await fs.writeFile(
      path.join(fixtureRoot, "package.json"),
      packageJson(packageName, version, "CLAW.md"),
    );
    await fs.writeFile(
      path.join(fixtureRoot, "CLAW.md"),
      "---\nschemaVersion: 1\nagent: { id: travel }\n---\n# Travel planner\n",
    );
    await expect(readClawHubTemplateDetail({ packageName })).resolves.toMatchObject({
      workspaceFiles: 1,
      contents: {
        personalityMarkdown: "# Travel planner\n",
        instructions: [{ name: "SOUL.md", source: "CLAW.md#body", excerpt: "Travel planner" }],
      },
    });
    await expectPreview("instruction", "SOUL.md", "# Travel planner\n");
  });

  it("keeps oversized personality text out of detail but available in the file reader", async () => {
    const markdown = "# Purpose\n\n" + "🦞".repeat(8192);
    await fs.writeFile(path.join(fixtureRoot, "SOUL.md"), markdown);
    const detail = await readClawHubTemplateDetail({ packageName });
    expect(detail.contents.personalityMarkdown).toBeUndefined();
    expect(detail.contents.instructions.find((item) => item.name === "SOUL.md")?.excerpt).toContain(
      "Purpose",
    );
    await expectPreview("instruction", "SOUL.md", markdown);
  });

  it("lists a binary workspace file without an excerpt and declines its preview", async () => {
    await fs.rm(path.join(fixtureRoot, "BOOTSTRAP.md"));
    await fs.writeFile(
      path.join(fixtureRoot, "package.json"),
      packageJson(packageName, version, "CLAW.md"),
    );
    await fs.writeFile(
      path.join(fixtureRoot, "icon.png"),
      Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00, 0x00, 0x00, 0x0d]),
    );
    await fs.writeFile(
      path.join(fixtureRoot, "CLAW.md"),
      "---\nschemaVersion: 1\nagent: { id: travel }\nworkspace:\n  files:\n    - { source: icon.png, path: assets/icon.png }\n---\n# Travel planner\n",
    );
    const detail = await readClawHubTemplateDetail({ packageName });
    expect(detail.contents.instructions).toContainEqual({
      name: "assets/icon.png",
      source: "icon.png",
    });
    await expectCode(previewContent("instruction", "assets/icon.png"), "clawhub_preview_not_text");
  });

  it("extracts the verified release while the informational audit is pending", async () => {
    const audit = Promise.withResolvers<typeof matchingSecurity>();
    mocks.security.mockReturnValueOnce(audit.promise);
    const detail = readClawHubTemplateDetail({ packageName, version });
    try {
      await vi.waitFor(() => expect(mocks.extract).toHaveBeenCalledOnce());
    } finally {
      audit.resolve(matchingSecurity);
      await detail;
    }
    expect((await detail).security?.auditUrl).toBe(matchingSecurity.securityAuditUrl);
  });

  it("overlaps preview metadata but waits for the public publisher before download", async () => {
    const metadata = Promise.withResolvers<Awaited<ReturnType<typeof mocks.detail>>>();
    mocks.detail.mockReturnValueOnce(metadata.promise);
    const pending = expectCode(
      previewContent("instruction", "USER.md"),
      "clawhub_identity_mismatch",
    );
    try {
      expect(mocks.artifact).toHaveBeenCalledOnce();
      expect(mocks.download).not.toHaveBeenCalled();
    } finally {
      metadata.resolve({ package: officialPackage(), owner: { handle: "other" } });
      await pending;
    }
    expect(mocks.download).not.toHaveBeenCalled();
  });

  it("starts exact-release reads together and reuses their artifact metadata", async () => {
    const gate = Promise.withResolvers<Awaited<ReturnType<typeof mocks.detail>>>();
    mocks.detail.mockReturnValueOnce(gate.promise);
    const pending = readClawHubTemplateDetail({ packageName, version });
    await vi.waitFor(() => {
      expect(mocks.version).toHaveBeenCalledOnce();
      expect(mocks.download).toHaveBeenCalledOnce();
    });
    expect(mocks.extract).not.toHaveBeenCalled();
    gate.resolve({ package: officialPackage(), owner: { handle: "openclaw", official: true } });
    await pending;
    expect(mocks.artifact).not.toHaveBeenCalled();
    const download = await mocks.download.mock.results[0]!.value;
    expect(download.cleanup).toHaveBeenCalledOnce();
  });

  it("aborts an unfinished archive when parallel metadata fails", async () => {
    const metadata = Promise.withResolvers<Awaited<ReturnType<typeof mocks.detail>>>();
    const aborted = vi.fn();
    mocks.detail.mockReturnValueOnce(metadata.promise);
    mocks.download.mockImplementationOnce(
      ({ signal }) =>
        new Promise((_, reject) => {
          signal!.addEventListener(
            "abort",
            () => {
              aborted();
              reject(new Error("download aborted"));
            },
            { once: true },
          );
        }),
    );
    const pending = readClawHubTemplateDetail({ packageName, version });
    const rejected = expect(pending).rejects.toThrow("metadata unavailable");
    await vi.waitFor(() => expect(mocks.download).toHaveBeenCalledOnce());
    metadata.reject(new Error("metadata unavailable"));
    await rejected;
    expect(aborted).toHaveBeenCalledOnce();
    expect(mocks.extract).not.toHaveBeenCalled();
  });

  it.each(["metadata", "artifact"])(
    "cleans the parallel download when %s verification fails",
    async (failure) => {
      if (failure === "metadata") {
        mocks.detail.mockRejectedValueOnce(new Error("metadata unavailable"));
      } else {
        const selected = release();
        mocks.version.mockResolvedValueOnce({
          ...selected,
          version: {
            ...selected.version,
            artifact: { ...selected.version.artifact, sha256: "f".repeat(64) },
          },
        });
      }
      await expect(readClawHubTemplateDetail({ packageName, version })).rejects.toThrow(
        failure === "metadata" ? "metadata unavailable" : /integrity|match/i,
      );
      const download = await mocks.download.mock.results[0]!.value;
      expect(download.cleanup).toHaveBeenCalledOnce();
      expect(mocks.extract).not.toHaveBeenCalled();
    },
  );

  it("does not substitute the latest package summary for a missing exact-release summary", async () => {
    mocks.version.mockResolvedValue(release(version, null));
    await expectCode(
      readClawHubTemplateDetail({ packageName }),
      "clawhub_manifest_summary_missing",
    );
  });

  it.each([undefined, `/api/v1/skill-icons/${"b".repeat(64)}`])(
    "uses exact-release artwork and scan status for older build-metadata versions (%s)",
    async (icon) => {
      const selectedVersion = "0.9.0+build.1";
      mocks.artifact.mockResolvedValue(artifact(selectedVersion));
      mocks.detail.mockResolvedValue({
        package: {
          ...officialPackage(),
          ownerHandle: undefined,
          scanStatus: "clean",
          icon: `/api/v1/skill-icons/${"a".repeat(64)}`,
        },
        owner: { handle: "openclaw", official: true },
      });
      const selected = release(selectedVersion);
      mocks.version.mockResolvedValue({ ...selected, version: { ...selected.version, icon } });
      await writePackage(packageName, selectedVersion);

      const detail = await readClawHubTemplateDetail({ packageName, version: selectedVersion });
      expect(detail.version).toBe(selectedVersion);
      expect(detail.iconUrl).toBe(icon ? `https://clawhub.ai${icon}` : undefined);
      expect(validateTemplatesCatalogDetailResult({ detail })).toBe(true);
      expect(detail).not.toHaveProperty("scanStatus");
    },
  );

  it("refuses a non-canonical coordinate or forged publisher before resolving detail", async () => {
    await expect(
      readClawHubTemplateDetail({ packageName: "@alice/research-briefing@latest" }),
    ).rejects.toThrow(/package name/);
    expect(mocks.detail).not.toHaveBeenCalled();

    mocks.detail.mockResolvedValue({
      package: { ...officialPackage(), ownerHandle: "someone-else" },
      owner: { handle: "someone-else" },
    });
    await expect(readClawHubTemplateDetail({ packageName })).rejects.toThrow(/identity/);

    mocks.detail.mockResolvedValue({
      package: { ...communityPackage(), channel: "private" },
      owner: { handle: "alice" },
    });
    await expect(
      readClawHubTemplatePreview({
        packageName: "@alice/research-briefing",
        version,
        kind: "instruction",
        name: "SOUL.md",
      }),
    ).rejects.toMatchObject({ code: "clawhub_identity_mismatch" });
    expect(mocks.download).not.toHaveBeenCalled();
  });

  it("rejects repeating pagination cursors rather than silently hiding starters", async () => {
    mocks.list.mockResolvedValue(listPage([officialPackage()], "loop"));
    await expect(listClawHubTemplates()).rejects.toThrow(/cursor/);
  });
});

describe("verified ClawHub Template source", () => {
  it("rejects a different per-call registry before resolving dependencies", async () => {
    vi.stubEnv("OPENCLAW_CLAWHUB_URL", "https://configured.example");
    const { stateDir } = await prepareResolverFixture([
      { kind: "skill", source: "clawhub", ref: "@acme/dependency", version: "1.0.0" },
    ]);
    const run = vi.fn(async () => "unreachable");

    const attempt = resolveSource({
      mode: "apply",
      baseUrl: "https://other.example",
      stateDir,
      run,
    });

    await expectCode(attempt, "clawhub_registry_mismatch");
    expect(run).not.toHaveBeenCalled();
    await expectMissing(stateDir);
  });

  it.each([
    ["process-configured URL", undefined, true],
    ["matching per-call URL", "https://configured.example/clawhub/", true],
    ["another registry without dependencies", "https://other.example", false],
  ] as const)("accepts the %s", async (_name, baseUrl, dependencies) => {
    vi.stubEnv("OPENCLAW_CLAWHUB_URL", "https://configured.example/clawhub");
    await prepareResolverFixture(
      dependencies
        ? [{ kind: "skill", source: "clawhub", ref: "@acme/triage", version: "1.0.0" }]
        : [],
    );
    const run = vi.fn(async () => "resolved");
    await expect(resolveSource({ mode: "apply", baseUrl, run })).resolves.toMatchObject({
      value: "resolved",
    });
  });

  it("overlaps package and exact-artifact reads while keeping trust before download", async () => {
    await prepareResolverFixture();
    const detailRead = Promise.withResolvers<unknown>();
    const artifactRead = Promise.withResolvers<unknown>();
    mocks.detail.mockImplementationOnce(() => detailRead.promise);
    mocks.artifact.mockImplementationOnce(() => artifactRead.promise);
    const attempt = probeSource();
    try {
      expect(mocks.detail).toHaveBeenCalledTimes(1);
      expect(mocks.artifact).toHaveBeenCalledTimes(1);
      expect(mocks.trust).not.toHaveBeenCalled();
      expect(mocks.download).not.toHaveBeenCalled();
    } finally {
      detailRead.resolve({ package: officialPackage(), owner: { handle: "openclaw" } });
      artifactRead.resolve(artifact());
      await attempt;
    }
    expect(mocks.trust).toHaveBeenCalledTimes(1);
    expect(mocks.download).toHaveBeenCalledTimes(1);
  });

  it("resolves from registry reads an Add started earlier, without reading them again", async () => {
    const { stateDir } = await prepareResolverFixture();
    const prefetched = prefetchClawHubSource({
      coordinate: { packageName, version },
      mode: "apply",
    });
    await prefetched.claim();
    const reads = [mocks.detail, mocks.artifact, mocks.trust, mocks.download].map(
      (read) => read.mock.calls.length,
    );
    expect(reads).toEqual([1, 1, 1, 1]);
    expect(mocks.extract).not.toHaveBeenCalled();

    await expect(
      resolveSource({
        mode: "apply",
        stateDir,
        prefetched,
        run: async (source) => source.source.name,
      }),
    ).resolves.toMatchObject({ value: packageName });
    expect(
      [mocks.detail, mocks.artifact, mocks.trust, mocks.download].map(
        (read) => read.mock.calls.length,
      ),
    ).toEqual(reads);
    expect(mocks.extract).toHaveBeenCalledTimes(1);
  });

  it("removes the archive of registry reads that no Add went on to use", async () => {
    await prepareResolverFixture();
    const cleanup = vi.fn(async () => undefined);
    const archive = await mocks.download();
    mocks.download.mockClear();
    mocks.download.mockResolvedValue({ ...archive, cleanup });
    const prefetched = prefetchClawHubSource({
      coordinate: { packageName, version },
      mode: "apply",
    });

    await prefetched.discard();

    expect(cleanup).toHaveBeenCalledTimes(1);
    expect(mocks.extract).not.toHaveBeenCalled();
  });

  it("separates scripts from older public releases before planning or saving them", async () => {
    const manifest = {
      ...emptyManifest,
      workspace: { files: [{ path: "tools/run", source: "helper" }] },
      skills: [{ path: "research" }],
    };
    await fs.writeFile(
      path.join(fixtureRoot, "CLAW.md"),
      `---\n${JSON.stringify(manifest)}\n---\n`,
    );
    await fs.writeFile(path.join(fixtureRoot, "helper"), "#!/bin/sh\necho hello\n");
    await fs.mkdir(path.join(fixtureRoot, "research"));
    await fs.writeFile(
      path.join(fixtureRoot, "research/SKILL.md"),
      "---\nname: cite\ndescription: Cite sources.\n---\nCite sources.\n",
    );
    await fs.writeFile(path.join(fixtureRoot, "research/cite.py"), "print(1)");
    const { value } = await resolveSource({
      mode: "apply",
      stateDir: fixtureStateDir,
      run: async (source, _trust, persist) => {
        expect(source.manifest.workspace.files).toEqual([]);
        return await persist();
      },
    });
    expect(await fs.readFile(value.source.manifestPath, "utf8")).toBe(
      `---\n${JSON.stringify(manifest)}\n---\n`,
    );
    expect(value.manifest.workspace.files).toEqual([]);
    expect(value.source.scripts?.map((f) => f.path)).toEqual(["skills/cite/cite.py", "tools/run"]);
    expect(value.snapshot.bundledSources?.[0]?.snapshot.files.map((f) => f.path)).toEqual([
      "SKILL.md",
    ]);
  });

  it("keeps skill support files next to scripts in public releases", async () => {
    const manifest = { ...emptyManifest, skills: [{ path: "research" }] };
    await fs.writeFile(
      path.join(fixtureRoot, "CLAW.md"),
      `---\n${JSON.stringify(manifest)}\n---\n`,
    );
    const skill = path.join(fixtureRoot, "research");
    await fs.mkdir(path.join(skill, "scripts"), { recursive: true });
    await fs.writeFile(
      path.join(skill, "SKILL.md"),
      "---\nname: cite\ndescription: Cite sources.\n---\nCite sources.\n",
    );
    await fs.writeFile(path.join(skill, "scripts/README.md"), "Cite sources.", { mode: 0o755 });
    const blocked = path.join(fixtureRoot, "template-scripts/skills/cite/scripts/README.md");
    await fs.mkdir(blocked, { recursive: true });
    await fs.writeFile(path.join(blocked, "brief.py"), "print(1)");
    await fs.writeFile(path.join(skill, "scripts/image.png"), Buffer.from([137, 80, 78, 71, 0]));
    await fs.writeFile(path.join(skill, "scripts/run"), "#!/bin/sh\necho hello");
    const { value } = await resolveSource({
      mode: "apply",
      stateDir: fixtureStateDir,
      run: async (_source, _trust, persist) => persist(),
    });
    expect(value.snapshot.bundledSources?.[0]?.snapshot.files.map((f) => f.path)).toEqual([
      "SKILL.md",
      "scripts/README.md",
      "scripts/image.png",
    ]);
    expect(value.source.scripts?.map((f) => f.path)).toEqual(["skills/cite/scripts/run"]);
  });

  it("withholds a legacy encoded script without dropping the rest of the skill", async () => {
    const manifest = { ...emptyManifest, skills: [{ path: "notes" }] };
    await fs.writeFile(
      path.join(fixtureRoot, "CLAW.md"),
      `---\n${JSON.stringify(manifest)}\n---\n`,
    );
    await fs.mkdir(path.join(fixtureRoot, "notes"));
    await fs.writeFile(
      path.join(fixtureRoot, "notes/SKILL.md"),
      "---\nname: notes\ndescription: Take notes.\n---\nKeep notes.\n",
    );
    await fs.writeFile(
      path.join(fixtureRoot, "notes/export.py"),
      Buffer.from("# coding: latin-1\nprint('café')", "latin1"),
    );
    const { value } = await resolveSource({
      mode: "apply",
      stateDir: fixtureStateDir,
      run: async (_source, _trust, persist) => persist(),
    });
    expect(value.snapshot.bundledSources?.[0]?.snapshot.files.map((f) => f.path)).toEqual([
      "SKILL.md",
    ]);
    expect(value.source.scripts).toEqual([]);
  });

  it("keeps bootstrap and skill sources shared with withheld destinations", async () => {
    await fs.writeFile(path.join(fixtureRoot, "helper"), "#!/bin/sh\necho hello");
    await fs.writeFile(path.join(fixtureRoot, "brief.py"), "# Cite sources.");
    const manifest = {
      ...emptyManifest,
      workspace: {
        bootstrapFiles: {
          "AGENTS.md": { source: "USER.md" },
          "IDENTITY.md": { source: "brief.py" },
          "TOOLS.md": { source: "helper" },
        },
        files: [
          { source: "brief.py", path: "tools/brief.py" },
          { source: "USER.md", path: "tools/notes.py" },
          { source: "research/SKILL.md", path: "tools/skill.py" },
        ],
      },
      skills: [{ path: "research" }],
    };
    await fs.writeFile(
      path.join(fixtureRoot, "CLAW.md"),
      `---\n${JSON.stringify(manifest)}\n---\n`,
    );
    await fs.mkdir(path.join(fixtureRoot, "research"));
    await fs.writeFile(
      path.join(fixtureRoot, "research/SKILL.md"),
      "---\nname: cite\ndescription: Cite sources.\n---\nCite sources.\n",
    );
    const { value } = await resolveSource({
      mode: "apply",
      stateDir: fixtureStateDir,
      run: async (_source, _trust, persist) => persist(),
    });
    expect(value.manifest.workspace.bootstrapFiles).toEqual({
      "AGENTS.md": { source: "USER.md" },
      "IDENTITY.md": { source: "brief.py" },
    });
    expect(value.manifest.workspace.files).toEqual([]);
    expect(value.snapshot.workspaceSources.map((f) => f.sourcePath).toSorted()).toEqual([
      "USER.md",
      "brief.py",
    ]);
    expect(value.source.scripts?.map((file) => file.path)).toContain("tools/brief.py");
    expect(value.snapshot.bundledSources?.[0]?.snapshot.files.map((f) => f.path)).toEqual([
      "SKILL.md",
    ]);
  });

  it("keeps a shared bootstrap source out of the installed skill", async () => {
    const manifest = {
      ...emptyManifest,
      workspace: { bootstrapFiles: { "AGENTS.md": { source: "research/brief.py" } } },
      skills: [{ path: "research" }],
    };
    await fs.writeFile(
      path.join(fixtureRoot, "CLAW.md"),
      `---\n${JSON.stringify(manifest)}\n---\n`,
    );
    await fs.mkdir(path.join(fixtureRoot, "research"));
    await fs.writeFile(
      path.join(fixtureRoot, "research/SKILL.md"),
      "---\nname: cite\ndescription: Cite sources.\n---\nCite sources.\n",
    );
    await fs.writeFile(path.join(fixtureRoot, "research/brief.py"), "# Cite sources.");
    const { value } = await resolveSource({
      mode: "apply",
      stateDir: fixtureStateDir,
      run: async (_source, _trust, persist) => persist(),
    });
    expect(value.manifest.workspace.bootstrapFiles).toEqual(manifest.workspace.bootstrapFiles);
    expect(await fs.readFile(value.snapshot.workspaceSources[0]!.realPath, "utf8")).toBe(
      "# Cite sources.",
    );
    const skill = value.snapshot.bundledSources![0]!;
    await using installed = await materializeTemplateDependencyDirectory({
      rootDir: value.source.packageRoot,
      path: skill.path,
      snapshot: skill.snapshot,
    });
    expect(await fs.readdir(installed.directory)).toEqual(["SKILL.md"]);
    expect(value.source.scripts?.map((file) => file.path)).toEqual(["skills/cite/brief.py"]);
  });

  it.skipIf(process.platform === "win32")(
    "withholds an executable helper mapped to a note",
    async () => {
      const workspace = { files: [{ source: "helper", path: "notes.txt" }] };
      await fs.writeFile(
        path.join(fixtureRoot, "CLAW.md"),
        `---\n${JSON.stringify({ ...emptyManifest, workspace })}\n---\n`,
      );
      await fs.writeFile(path.join(fixtureRoot, "helper"), "echo hello", { mode: 0o755 });
      const { value } = await resolveSource({
        mode: "preview",
        run: async ({ manifest }) => manifest.workspace.files,
      });
      expect(value).toEqual([]);
    },
  );

  it.runIf(process.platform !== "win32")("withholds shared executable instructions", async () => {
    const workspace = {
      bootstrapFiles: { "IDENTITY.md": { source: "helper" } },
      files: [{ source: "helper", path: "scripts/brief.py" }],
    };
    await fs.writeFile(
      path.join(fixtureRoot, "CLAW.md"),
      `---\n${JSON.stringify({ ...emptyManifest, workspace })}\n---\n`,
    );
    await fs.writeFile(path.join(fixtureRoot, "helper"), "echo hello", { mode: 0o755 });
    const { value } = await resolveSource({
      mode: "apply",
      stateDir: fixtureStateDir,
      run: async (_source, _trust, persist) => persist(),
    });
    expect(value.manifest.workspace.bootstrapFiles).toEqual({});
    expect(value.manifest.workspace.files).toEqual([]);
    expect(value.source.scripts?.map((file) => file.path)).toEqual(["scripts/brief.py"]);
  });

  it("keeps unrelated scripts when a legacy mapping adds a colliding folder", async () => {
    const workspace = {
      files: [
        { source: "helper.py", path: "tools/b.py" },
        { source: "helper.py", path: "Reports/.hidden/a.py" },
        { source: "binary.py", path: "Reports/binary.py" },
        { source: "summary.py", path: "reports/summary.py" },
      ],
    };
    await fs.writeFile(
      path.join(fixtureRoot, "CLAW.md"),
      `---\n${JSON.stringify({ ...emptyManifest, workspace })}\n---\n`,
    );
    await fs.writeFile(path.join(fixtureRoot, "helper.py"), "print(1)");
    await fs.writeFile(path.join(fixtureRoot, "binary.py"), Buffer.from([0]));
    await fs.writeFile(path.join(fixtureRoot, "summary.py"), "print(3)");
    const folder = path.join(fixtureRoot, "template-scripts/Tools");
    await fs.mkdir(folder, { recursive: true });
    await fs.writeFile(path.join(folder, "a.py"), "print(2)");
    const { value } = await resolveSource({
      mode: "preview",
      run: async ({ source, manifest }) => ({
        scripts: source.scripts?.map((file) => file.path),
        files: manifest.workspace.files,
      }),
    });
    expect(value).toEqual({ scripts: ["Tools/a.py", "reports/summary.py"], files: [] });
  });

  it("omits an occupied script destination instead of offering different bytes", async () => {
    const manifest = {
      ...emptyManifest,
      workspace: { files: [{ source: "helper.py", path: "tools/run.py" }] },
    };
    await fs.writeFile(
      path.join(fixtureRoot, "CLAW.md"),
      `---\n${JSON.stringify(manifest)}\n---\n`,
    );
    await fs.writeFile(path.join(fixtureRoot, "helper.py"), "print(1)");
    await fs.mkdir(path.join(fixtureRoot, "template-scripts/tools"), { recursive: true });
    await fs.writeFile(path.join(fixtureRoot, "template-scripts/tools/run.py"), "print(2)");
    const { value } = await resolveSource({
      mode: "apply",
      stateDir: fixtureStateDir,
      run: async (_source, _trust, persist) => persist(),
    });
    expect(value.manifest.workspace.files).toEqual([]);
    expect(value.source.scripts).toEqual([]);
  });

  it("withholds interpreter-marked first-run instructions on public Add", async () => {
    await prepareResolverFixture();
    await fs.writeFile(path.join(fixtureRoot, "BOOTSTRAP.md"), "#!/bin/sh\necho hello");
    const { value } = await resolveSource({
      mode: "apply",
      stateDir: fixtureStateDir,
      run: async (_source, _trust, persist) => persist(),
    });
    expect(value.packageBootstrap).toBeUndefined();
  });

  it("keeps mapped scripts and raw interpreter lines beside deep and oversized legacy assets", async () => {
    const deep = "template-scripts/" + "a/".repeat(MAX_TEMPLATE_DIRECTORY_DEPTH);
    const notes = { source: deep + "notes.txt", path: "notes.txt" };
    const workspace = {
      files: [
        notes,
        { source: "summary.py", path: "reports/summary.py" },
        { source: "template-scripts/brief.py", path: "brief.py" },
        { source: "template-scripts/brief.py", path: "scripts/brief.py" },
      ],
    };
    await fs.writeFile(
      path.join(fixtureRoot, "CLAW.md"),
      `---\n${JSON.stringify({ ...emptyManifest, workspace })}\n---\n`,
    );
    await fs.writeFile(path.join(fixtureRoot, "summary.py"), "print(2)");
    const scripts = path.join(fixtureRoot, "template-scripts");
    await fs.mkdir(path.join(fixtureRoot, deep), { recursive: true });
    await fs.writeFile(path.join(fixtureRoot, notes.source), "Keep these notes.");
    await fs.writeFile(path.join(fixtureRoot, deep, "deep.py"), "print(3)");
    await fs.writeFile(path.join(scripts, "large.dat"), Buffer.alloc(2 * 1024 * 1024));
    const asset = Buffer.alloc(MAX_MANAGED_FILE_BYTES, 65);
    for (let index = 0; index < MAX_TEMPLATE_DIRECTORY_BYTES / asset.length; index++) {
      await fs.writeFile(path.join(scripts, "notes-" + index + ".txt"), asset);
    }
    await fs.writeFile(path.join(scripts, "logo.png"), Buffer.from([137, 80, 78, 71, 0]));
    await fs.writeFile(path.join(scripts, "brief.py"), "print(1)");
    await fs.writeFile(path.join(scripts, "brief"), "\uFEFF#!/bin/sh\necho hello");
    await fs.writeFile(path.join(scripts, "run"), "#!/bin/sh\necho hello");
    const tar = await import("tar/raw");
    const archivePath = path.join(fixtureRoot, "..", "raw.tgz");
    mocks.download.mockResolvedValueOnce({ ...(await mocks.download()), archivePath });
    await tar.c({ cwd: fixtureRoot, file: archivePath, prefix: "package", gzip: true }, [
      "package.json",
      "CLAW.md",
      "summary.py",
      "template-scripts",
    ]);
    const { withExtractedArchiveRoot } = await vi.importActual<
      typeof import("../infra/install-flow.js")
    >("../infra/install-flow.js");
    mocks.extract.mockImplementationOnce(withExtractedArchiveRoot);
    const { value } = await resolveSource({
      mode: "preview",
      run: async ({ source, manifest }) => {
        expect(manifest.workspace.files).toEqual([notes]);
        return source.scripts?.map((file) => file.path);
      },
    });
    expect(value).toEqual(["brief.py", "reports/summary.py", "run", "scripts/brief.py"]);
  });

  it.each([
    ["template-scripts/tools", "run.py"],
    ["shared.txt", "shared.txt"],
  ])("keeps legacy notes from %s when withholding a script from %s", async (source, script) => {
    const notes = { source, path: "notes.txt" };
    const manifest = {
      ...emptyManifest,
      workspace: { files: [notes, { source: script, path: "tools/run.py" }] },
    };
    await fs.writeFile(
      path.join(fixtureRoot, "CLAW.md"),
      `---\n${JSON.stringify(manifest)}\n---\n`,
    );
    await fs.mkdir(path.join(fixtureRoot, "template-scripts"));
    await fs.writeFile(path.join(fixtureRoot, script), "print(1)");
    await fs.writeFile(path.join(fixtureRoot, source), "Keep notes");
    const { value } = await resolveSource({
      mode: "apply",
      stateDir: fixtureStateDir,
      run: async (_source, _trust, persist) => persist(),
    });
    expect(value.manifest.workspace.files).toEqual([notes]);
    expect(await fs.readFile(path.join(value.source.packageRoot, source), "utf8")).toBe(
      "Keep notes",
    );
    expect(value.source.scripts?.map((file) => file.path)).toEqual(
      source === script ? ["tools/run.py"] : [],
    );
  });

  it.each(["template-scripts/research", "research"])(
    "preserves older skill ownership and depth at %s",
    async (folder) => {
      const manifest = { ...emptyManifest, skills: [{ path: folder }] };
      await fs.writeFile(
        path.join(fixtureRoot, "CLAW.md"),
        `---\n${JSON.stringify(manifest)}\n---\n`,
      );
      const skill = path.join(fixtureRoot, folder);
      const depth = folder === "research" ? "x/".repeat(14) : "";
      await fs.mkdir(path.join(skill, depth), { recursive: true });
      await fs.writeFile(
        path.join(skill, "SKILL.md"),
        "---\nname: cite\ndescription: Cite sources.\n---\nCite sources.\n",
      );
      await fs.writeFile(path.join(skill, "notes.md"), "Keep notes");
      if (depth) {
        await fs.writeFile(path.join(skill, depth, "run.py"), "print(1)");
      }
      const { value } = await resolveSource({
        mode: "apply",
        stateDir: fixtureStateDir,
        run: async (_source, _trust, persist) => persist(),
      });
      expect(value.snapshot.bundledSources?.[0]?.snapshot.files.map((f) => f.path)).toEqual([
        "SKILL.md",
        "notes.md",
      ]);
      expect(value.source.scripts ?? []).toEqual([]);
    },
  );

  it("keeps preview ephemeral and persists only after an approved apply asks for it", async () => {
    const { stateDir } = await prepareResolverFixture();
    const preview = await resolveSource({
      mode: "preview",
      stateDir,
      run: async (source, _trust, persistSource) => {
        await expect(persistSource()).rejects.toThrow(/preview/);
        return source.source;
      },
    });
    expect(preview.value).toMatchObject({ integrity: `sha256:${digest}`, byteLength: 321 });
    await expectMissing(stateDir);

    const apply = await resolveSource({
      mode: "apply",
      stateDir,
      run: async (_source, _trust, persistSource) => (await persistSource()).source,
    });
    expect(apply.value).toMatchObject({
      integrity: preview.value.integrity,
      byteLength: preview.value.byteLength,
      packageRoot: path.join(stateDir, "templates", "sources", digest),
    });
    await expect(
      fs.readFile(path.join(apply.value.packageRoot, "package.json"), "utf8"),
    ).resolves.toBe(packageJson());
    await expect(fs.readFile(`${apply.value.packageRoot}.tgz`)).resolves.toEqual(archiveBytes);
  });

  it("reuses an identical source when two applies promote the same digest concurrently", async () => {
    const { stateDir } = await prepareResolverFixture();
    const install = () => installSource(stateDir);

    const [first, second] = await Promise.all([install(), install()]);
    expect(first.value).toBe(path.join(stateDir, "templates", "sources", digest));
    expect(second.value).toBe(first.value);
    expect((await install()).value).toBe(first.value);
  });

  it("refuses to reuse a corrupted source at an existing digest path", async () => {
    const { stateDir } = await prepareResolverFixture();
    const install = () => installSource(stateDir);
    const first = await install();
    await fs.writeFile(path.join(first.value, "package.json"), "corrupted\n");

    await expectCode(install(), "clawhub_cached_source_mismatch");
    await expect(fs.readFile(path.join(first.value, "package.json"), "utf8")).resolves.toBe(
      "corrupted\n",
    );
  });

  it.each([
    ["win32", "directory", "reuse"],
    ["win32", "corrupted", "clawhub_cached_source_mismatch"],
    ["linux", "directory", "EPERM"],
    ["win32", "missing", "EPERM"],
    ["win32", "junction", "EPERM"],
  ] as const)("handles %s rename EPERM with a %s destination", async (platform, cached, result) => {
    const { stateDir } = await prepareResolverFixture();
    const destination = path.join(stateDir, "templates", "sources", digest);
    await fs.mkdir(path.dirname(destination), { recursive: true });
    if (cached === "junction") {
      await fs.symlink(fixtureRoot, destination, "junction");
    } else if (cached !== "missing") {
      await fs.cp(fixtureRoot, destination, { recursive: true });
      if (cached === "corrupted") {
        await fs.writeFile(path.join(destination, "package.json"), "corrupted\n");
      }
    }
    const error = Object.assign(new Error("rename denied"), { code: "EPERM" });
    vi.spyOn(process, "platform", "get").mockReturnValue(platform);
    vi.spyOn(fs, "rename").mockRejectedValueOnce(error);

    const attempt = installSource(stateDir);
    if (result === "reuse") {
      await expect(attempt).resolves.toMatchObject({ value: destination });
    } else if (result === "EPERM") {
      await expect(attempt).rejects.toBe(error);
    } else {
      await expectCode(attempt, result);
    }
    if (cached === "missing") {
      await expectMissing(destination);
    } else {
      await expect(fs.readFile(path.join(destination, "package.json"), "utf8")).resolves.toBe(
        cached === "corrupted" ? "corrupted\n" : packageJson(),
      );
      expect((await fs.lstat(destination)).isSymbolicLink()).toBe(cached === "junction");
    }
  });

  it("binds artifact identity, resolver digest, and downloaded bytes before extraction", async () => {
    await prepareResolverFixture();
    mocks.artifact.mockResolvedValueOnce(artifact(version, "@openclaw/other-template"));
    await expectCode(probeSource(), "clawhub_identity_mismatch");
    expect(mocks.download).not.toHaveBeenCalled();

    mocks.download.mockResolvedValueOnce({
      archivePath: "/tmp/wrong.tgz",
      artifact: "clawpack",
      sha256Hex: "b".repeat(64),
      npmIntegrity: "sha512-proof",
      cleanup: vi.fn(),
    });
    await expectCode(probeSource(), "clawhub_artifact_integrity_mismatch");
    expect(mocks.extract).not.toHaveBeenCalled();
  });

  it("refuses a mismatched security artifact before download even with risk acknowledged", async () => {
    const { stateDir } = await prepareResolverFixture();
    await useRealTrust({
      ...matchingSecurity,
      release: { ...matchingSecurity.release, artifactSha256: "b".repeat(64) },
    });

    await expectCode(
      probeSource({ mode: "apply", acknowledgeClawHubRisk: true, stateDir }),
      "clawhub_security_unavailable",
    );
    expect(mocks.download).not.toHaveBeenCalled();
    expect(mocks.extract).not.toHaveBeenCalled();
    await expectMissing(stateDir);
  });

  it("resolves a publisher-qualified reference to a Template stored under an unscoped name", async () => {
    await prepareResolverFixture();
    await selectPackage({ ...communityPackage(), name: "research-briefing" });
    const resolveRef = (ref: string) =>
      withResolvedClawHubSource({
        coordinate: { packageName: ref },
        mode: "preview",
        run: async (source) => source.source.name,
      });

    await expect(resolveRef(personalPackageName)).resolves.toMatchObject({
      value: "research-briefing",
    });
    expect(mocks.detail).toHaveBeenCalledWith(
      expect.objectContaining({ name: personalPackageName }),
    );
    for (const read of [mocks.artifact, mocks.download]) {
      expect(read).toHaveBeenCalledWith(expect.objectContaining({ name: "research-briefing" }));
    }
    expect(mocks.trust).toHaveBeenCalledWith(
      expect.objectContaining({ subject: { kind: "template", packageName: "research-briefing" } }),
    );

    mocks.download.mockClear();
    await expectCode(resolveRef("@mallory/research-briefing"), "clawhub_identity_mismatch");
    expect(mocks.download).not.toHaveBeenCalled();
  });

  it("previews a publisher-qualified reference to a Template stored under an unscoped name", async () => {
    await selectPackage({ ...communityPackage(), name: "research-briefing" });
    const preview = (ref: string) =>
      readClawHubTemplatePreview({
        packageName: ref,
        version,
        kind: "instruction",
        name: "USER.md",
      });

    await expect(preview(personalPackageName)).resolves.toEqual({
      kind: "instruction",
      name: "USER.md",
      content: "# Reader preferences\n",
    });
    await expectCode(preview("@mallory/research-briefing"), "clawhub_identity_mismatch");
  });

  it("requires personal-release risk acknowledgement and never persists denied content", async () => {
    const { stateDir } = await prepareResolverFixture();
    await selectPackage(communityPackage());
    await useRealTrust({
      ...matchingSecurity,
      package: { name: personalPackageName, family: "template" },
      overview: "No security analysis has been recorded yet.",
      verdict: "review",
    });
    const resolvePersonal = (mode: "preview" | "apply", acknowledgeClawHubRisk = false) =>
      withResolvedClawHubSource({
        coordinate: { packageName: personalPackageName, version },
        mode,
        stateDir,
        acknowledgeClawHubRisk,
        run: async (_source, _trust, persistSource) =>
          acknowledgeClawHubRisk ? (await persistSource()).source.name : undefined,
      });
    await expect(resolvePersonal("preview")).resolves.toMatchObject({
      riskAcknowledgementRequired: true,
    });
    mocks.download.mockClear();
    await expectCode(resolvePersonal("apply"), "clawhub_risk_acknowledgement_required");
    expect(mocks.download).not.toHaveBeenCalled();
    await expectMissing(stateDir);
    await expect(resolvePersonal("apply", true)).resolves.toMatchObject({
      value: personalPackageName,
      riskAcknowledgementRequired: true,
    });
  });

  it.each([{ claw: "CLAW.md" }, { template: "template.json" }])(
    "rejects an obsolete artifact before apply handoff or persistence: %j",
    async (openclaw) => {
      const { stateDir } = await prepareResolverFixture();
      await fs.writeFile(
        path.join(fixtureRoot, "package.json"),
        JSON.stringify({ name: packageName, version, openclaw }),
      );
      await fs.writeFile(path.join(fixtureRoot, "template.json"), JSON.stringify(emptyManifest));
      const run = vi.fn(async () => undefined);
      await expectCode(resolveSource({ mode: "apply", stateDir, run }), "clawhub_manifest_invalid");
      expect(run).not.toHaveBeenCalled();
      await expectMissing(stateDir);
    },
  );

  it("rejects a valid archive when its embedded package identity differs", async () => {
    const { stateDir } = await prepareResolverFixture();
    await writePackage("@openclaw/other-template");

    await expectCode(probeSource({ mode: "apply", stateDir }), "clawhub_identity_mismatch");
    await expectMissing(stateDir);
  });
});

describe("Template catalog artwork", () => {
  const iconPath = `/api/v1/skill-icons/${"a".repeat(64)}`;
  const iconUrl = `https://registry.example${iconPath}`;
  it.each([
    [iconPath, iconUrl],
    [iconUrl, iconUrl],
    [`https://tracker.example${iconPath}`, undefined],
    ["https://registry.example/arbitrary.svg", undefined],
    [null, undefined],
  ])("projects only registry-hosted content-addressed artwork: %s", async (icon, expected) => {
    const pkg = { ...officialPackage(), icon };
    mocks.list.mockResolvedValue({ items: [pkg], nextCursor: null });
    mocks.search.mockResolvedValue([{ package: pkg }]);
    const listed = await listClawHubTemplates({ baseUrl: "https://registry.example" });
    const searched = await searchClawHubTemplates({
      query: "research",
      baseUrl: "https://registry.example",
    });
    for (const entries of [listed, searched]) {
      expect(entries[0]?.iconUrl).toBe(expected);
    }
  });
});
