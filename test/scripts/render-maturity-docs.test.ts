import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { Parser } from "htmlparser2";
import { afterEach, describe, expect, it } from "vitest";
import { parse as parseYaml, stringify as stringifyYaml } from "yaml";
import {
  createQaEvidenceInvocation,
  qaMaturityTaxonomyIdentity,
  qaProfileEvidencePlan,
  readQaMaturityTaxonomySource,
  validateQaEvidenceSummaryJson,
} from "../../extensions/qa-lab/test-api.js";
import { createDocsMarkdown, parseDocsDocument } from "../../scripts/lib/docs-markdown.mjs";
import { useAutoCleanupTempDirTracker } from "../helpers/temp-dir.js";

const repoRoot = path.resolve(__dirname, "../..");
const tempDirs = useAutoCleanupTempDirTracker(afterEach);

type MaturityScoresFixture = {
  rollups?: {
    surface_average?: {
      quality?: { score?: number };
      completeness?: { score?: number };
    };
  };
};

function runCli(...args: string[]) {
  return spawnSync(
    process.execPath,
    ["--import", "tsx", "scripts/qa/render-maturity-docs.ts", ...args],
    {
      cwd: repoRoot,
      encoding: "utf8",
    },
  );
}

function renderEvidence(outputDir: string, evidenceDir: string, ...args: string[]) {
  return runCli("--output-dir", outputDir, "--evidence-dir", evidenceDir, ...args);
}

function evidenceFixture(options: Partial<Parameters<typeof writeQaEvidence>[0]> = {}) {
  const outputDir = tempDirs.make("openclaw-maturity-output-");
  const evidenceDir = tempDirs.make("openclaw-maturity-evidence-");
  writeQaEvidence({
    dir: evidenceDir,
    entries: [{ id: "same-label", status: "pass" }],
    scorecard: allProfileScorecardFixture(),
    ...options,
  });
  const evidencePath = path.join(evidenceDir, "qa-evidence.json");
  return {
    outputDir,
    evidenceDir,
    evidencePath,
    get evidence() {
      return validateQaEvidenceSummaryJson(JSON.parse(fs.readFileSync(evidencePath, "utf8")));
    },
  };
}

function createMaturityInvocation(count: number) {
  return createQaEvidenceInvocation({
    scenarios: Array.from({ length: count }, () => ({
      id: "same-label",
      execution: { kind: "script" },
    })),
    channel: null,
    launch: {
      source: { ref: null, integrity: null },
      runtime: { id: null, version: null },
      package: null,
      protocol: null,
      accountRef: null,
      proofClass: null,
    },
  });
}

function encloseEvidence(
  generatedAt: string,
  result: Parameters<ReturnType<typeof createMaturityInvocation>["complete"]>[1],
) {
  const { childEvidence } = result;
  const parent = createMaturityInvocation(1);
  const parentObservation = parent.begin(0);
  const parentAnchor = parent.anchors[0];
  if (!parentAnchor) {
    throw new Error("fixture is missing its scheduled parent");
  }
  parent.complete(parentObservation, {
    ...result,
    receipts: [
      {
        id: `${parentObservation}:child`,
        phase: "prepared",
        identity: parentAnchor.launch,
        artifact: {
          kind: "producer-evidence",
          path: "child.json",
          source: "maturity-renderer-fixture",
          sha256: createHash("sha256").update(JSON.stringify(childEvidence)).digest("hex"),
        },
      },
    ],
  });
  parent.select(0, parentObservation);
  const evidence = parent.snapshot({ generatedAt, profile: "all" });
  return { evidence, parentAnchor };
}

function missingCounts(total = 0) {
  return { total, fulfilled: 0, missing: total, fulfillmentPercent: 0 };
}

function partialCounts(total = 0) {
  return { ...missingCounts(total), partial: 0 };
}

function writeYaml(file: string, value: unknown) {
  fs.writeFileSync(file, stringifyYaml(value));
}

const fixtureSurface = {
  id: "tools",
  name: "Fixture tools",
  family: "core",
  level: "experimental",
};
const fixtureFeature = { name: "Fixture feature", coverageIds: ["tools.evidence"] };
const experimentalLevel = { id: "experimental", code: "M1", label: "Experimental" };
function taxonomyFixture(
  category: Record<string, unknown>,
  surface: Record<string, unknown> = {},
  levels = [experimentalLevel],
) {
  return {
    version: 1,
    title: "Synthetic maturity fixture",
    levels,
    surfaces: [
      { ...fixtureSurface, ...surface, categories: [{ features: [fixtureFeature], ...category }] },
    ],
  };
}

function writeScores(file: string, scores: object, category: object, authored = scores) {
  writeYaml(file, {
    version: 1,
    process_version: 1,
    counts: { active_surfaces: 1, category_scores: 1 },
    rollups: { surface_average: scores, category_average: scores },
    surfaces: [
      {
        id: fixtureSurface.id,
        name: fixtureSurface.name,
        level: fixtureSurface.level,
        scores: authored,
        categories: [
          { ...authored, lts: { supported: false, human_override: false }, ...category },
        ],
        lts: { supported_categories: 0, total_categories: 1, status: "none" },
      },
    ],
  });
}

function writeQaEvidence(params: {
  dir: string;
  entries: Array<{ id: string; status: "pass" | "fail" | "blocked" | "skipped" }>;
  scorecard?: unknown;
  historical?: boolean;
  taxonomyPath?: string;
  profile?: string;
  generatedAt?: string;
}) {
  const scorecard = params.scorecard ?? {
    filters: { surface: null, category: null },
    run: { evidenceEntryCount: params.entries.length },
    categories: partialCounts(),
    features: partialCounts(),
    coverageIds: missingCounts(),
    categoryReports: [],
  };
  fs.mkdirSync(params.dir, { recursive: true });
  fs.writeFileSync(
    path.join(params.dir, "qa-evidence.json"),
    `${JSON.stringify(
      {
        kind: "openclaw.qa.evidence-summary",
        schemaVersion: 2,
        generatedAt: params.generatedAt ?? "2026-06-23T00:00:00.000Z",
        evidenceMode: "full",
        profile: params.profile ?? "all",
        profilePlan: params.historical
          ? undefined
          : qaProfileEvidencePlan.build({
              profile: params.profile ?? "all",
              taxonomyIdentity: qaMaturityTaxonomyIdentity(
                readQaMaturityTaxonomySource(
                  params.taxonomyPath ?? path.join(repoRoot, "taxonomy.yaml"),
                ),
              ),
              membershipScenarios: [],
              selectedScenarios: [],
              excludedScenarios: [],
              expectedCells: [],
              observedCells: [],
            }),
        entries: params.entries.map((entry) => ({
          test: {
            kind: "qa-scenario",
            id: entry.id,
            title: entry.id,
            source: { path: `qa/scenarios/${entry.id}.yaml` },
          },
          coverage: [{ id: "tools.evidence", role: "primary" }],
          result: { status: entry.status },
        })),
        scorecard,
      },
      null,
      2,
    )}\n`,
    "utf8",
  );
}

function allProfileScorecardFixture(
  evidenceEntryCount = 1,
  taxonomyPath = path.join(repoRoot, "taxonomy.yaml"),
) {
  const taxonomy = readQaMaturityTaxonomySource(taxonomyPath);
  const activeSurfaces = taxonomy.surfaces.filter((surface) => !surface.archived);
  const categoryReports = activeSurfaces.flatMap((surface) =>
    surface.categories.map((category) => {
      const coverageIds = [
        ...new Set((category.features ?? []).flatMap((feature) => feature.coverageIds ?? [])),
      ].toSorted();
      const features = category.features ?? [];
      return {
        id: `${surface.id}.${category.id}`,
        surfaceId: surface.id,
        name: category.name,
        status: "missing",
        features: partialCounts(features.length),
        coverageIds: { ...missingCounts(coverageIds.length), secondaryOnly: 0 },
        missingCoverageIds: coverageIds,
      };
    }),
  );
  const featureCount = categoryReports.reduce((count, report) => count + report.features.total, 0);
  const coverageIdCount = categoryReports.reduce(
    (count, report) => count + report.coverageIds.total,
    0,
  );
  return {
    filters: { surface: null, category: null },
    run: { evidenceEntryCount },
    categories: partialCounts(categoryReports.length),
    features: partialCounts(featureCount),
    coverageIds: missingCounts(coverageIdCount),
    categoryReports,
  };
}

function readRenderedDoc(file: string): string {
  return fs.readFileSync(file, "utf8").replace(/ {2,}/gu, " ").replace(/-{3,}/gu, "---");
}

function expectedMaturityScorePercent(): number {
  const scores = parseYaml(
    fs.readFileSync(path.join(repoRoot, "qa/maturity-scores.yaml"), "utf8"),
  ) as MaturityScoresFixture;
  const quality = scores.rollups?.surface_average?.quality?.score;
  const completeness = scores.rollups?.surface_average?.completeness?.score;
  if (
    typeof quality !== "number" ||
    !Number.isFinite(quality) ||
    typeof completeness !== "number" ||
    !Number.isFinite(completeness)
  ) {
    throw new Error("maturity score fixture is missing surface rollup scores");
  }
  return Math.round((quality + completeness) / 2);
}

describe("maturity docs renderer CLI", () => {
  it("accounts for unresolved root instances separately from slim evidence rows", () => {
    const evidenceDir = tempDirs.make("openclaw-maturity-unresolved-");
    const outputDir = tempDirs.make("openclaw-maturity-unresolved-docs-");
    writeQaEvidence({
      dir: evidenceDir,
      entries: [{ id: "same-label", status: "pass" }],
      scorecard: allProfileScorecardFixture(),
    });
    const evidencePath = path.join(evidenceDir, "qa-evidence.json");
    const legacy = validateQaEvidenceSummaryJson(JSON.parse(fs.readFileSync(evidencePath, "utf8")));
    const invocation = createMaturityInvocation(6);
    const passing = invocation.begin(0);
    invocation.complete(passing, { status: "pass", entries: legacy.entries });
    invocation.select(0, passing);
    for (const [index, status] of (["pass", "fail", "blocked", "skipped"] as const).entries()) {
      const observation = invocation.begin(index + 2);
      invocation.complete(observation, { status, entries: [] });
      invocation.select(index + 2, observation);
    }
    const evidence = validateQaEvidenceSummaryJson({
      ...invocation.snapshot({
        generatedAt: legacy.generatedAt,
        profile: "all",
        evidenceMode: "slim",
      }),
      profilePlan: legacy.profilePlan,
      scorecard: legacy.scorecard,
    });
    const raw = JSON.stringify(evidence);
    fs.writeFileSync(evidencePath, raw);
    const staticAssetsDir = path.join(outputDir, "assets");
    fs.mkdirSync(staticAssetsDir);
    fs.writeFileSync(path.join(staticAssetsDir, "taxonomy.yaml"), "preserved\n");
    const args = [
      "--output-dir",
      outputDir,
      "--evidence-dir",
      evidenceDir,
      "--static-assets-dir",
      staticAssetsDir,
    ];
    const rejected = runCli(...args);
    expect(rejected.status, rejected.stderr).toBe(1);
    expect(rejected.stderr).toContain("5 unresolved scheduled instances");
    expect(rejected.stderr.match(/same-label \(unresolved\)/g)).toHaveLength(5);
    expect(fs.existsSync(path.join(outputDir, "maturity"))).toBe(false);
    expect(fs.readFileSync(path.join(staticAssetsDir, "taxonomy.yaml"), "utf8")).toBe(
      "preserved\n",
    );
    expect(fs.readFileSync(evidencePath, "utf8")).toBe(raw);

    const allowed = runCli(...args, "--allow-failures");
    expect(allowed.status, allowed.stderr).toBe(0);
    const scorecard = readRenderedDoc(path.join(outputDir, "maturity/scorecard.md"));
    expect(scorecard).toContain("| 1 checks: 1 passed; 5 unresolved scheduled instances |");
    expect(fs.readFileSync(evidencePath, "utf8")).toBe(raw);
  });

  it.each(["pass", "ownerless"] as const)(
    "excludes contained unresolved instances while preserving %s row accounting",
    (status) => {
      const evidenceDir = tempDirs.make("openclaw-maturity-contained-");
      const outputDir = tempDirs.make("openclaw-maturity-contained-docs-");
      writeQaEvidence({
        dir: evidenceDir,
        entries: [{ id: "same-label", status: "pass" }],
        scorecard: allProfileScorecardFixture(),
      });
      const evidencePath = path.join(evidenceDir, "qa-evidence.json");
      const legacy = validateQaEvidenceSummaryJson(
        JSON.parse(fs.readFileSync(evidencePath, "utf8")),
      );
      const child = createMaturityInvocation(2);
      const childStatus = status === "ownerless" ? "pass" : status;
      const childObservation = child.begin(0);
      child.complete(childObservation, {
        status: childStatus,
        entries: legacy.entries.map((entry) =>
          Object.assign({}, entry, { result: { status: childStatus } }),
        ),
      });
      child.select(0, childObservation);
      const childEvidence = child.snapshot({ generatedAt: legacy.generatedAt });
      const { evidence, parentAnchor } = encloseEvidence(legacy.generatedAt, {
        status: "pass",
        entries: legacy.entries,
        childEvidence,
      });
      if (status === "ownerless") {
        evidence.occurrences.push({
          ...parentAnchor,
          id: "ownerless-diagnostic",
          parentCell: null,
          scenario: null,
          terminalStatus: "fail",
        });
        evidence.entries.push(
          ...legacy.entries.map((entry) =>
            Object.assign({}, entry, {
              test: { ...entry.test, id: "ownerless-diagnostic" },
              result: { status: "fail" as const },
              effective: true,
              binding: { occurrenceId: "ownerless-diagnostic", assertionId: null, receiptId: null },
            }),
          ),
        );
      }
      const raw = JSON.stringify(
        validateQaEvidenceSummaryJson({
          ...evidence,
          profilePlan: legacy.profilePlan,
          scorecard: legacy.scorecard,
        }),
      );
      fs.writeFileSync(evidencePath, raw);
      const result = renderEvidence(outputDir, evidenceDir);
      expect(result.status, result.stderr).toBe(status === "pass" ? 0 : 1);
      expect(result.stderr).not.toContain("(unresolved)");
      if (status === "pass") {
        const scorecard = readRenderedDoc(path.join(outputDir, "maturity/scorecard.md"));
        expect(scorecard).toContain("| 2 checks: 2 passed |");
        expect(scorecard).not.toContain("unresolved scheduled");
      } else {
        expect(result.stderr).toContain("ownerless-diagnostic (fail)");
      }
      expect(fs.readFileSync(evidencePath, "utf8")).toBe(raw);
    },
  );

  it("renders the effective retry while retaining the original failed observation", () => {
    const { outputDir, evidenceDir, evidencePath, evidence: legacy } = evidenceFixture();
    const invocation = createMaturityInvocation(1);
    for (const status of ["fail", "pass"] as const) {
      const attempt = invocation.begin(0);
      invocation.complete(attempt, {
        status,
        entries: legacy.entries.map((entry) => ({ ...entry, result: { status } })),
      });
      invocation.select(0, attempt);
    }
    const evidence = {
      ...invocation.snapshot({ generatedAt: legacy.generatedAt, profile: legacy.profile }),
      profilePlan: legacy.profilePlan,
      scorecard: legacy.scorecard,
    };
    const raw = JSON.stringify(evidence);
    fs.writeFileSync(evidencePath, raw);
    const rendered = renderEvidence(outputDir, evidenceDir);
    expect(rendered.status, rendered.stderr).toBe(0);
    const scorecard = readRenderedDoc(path.join(outputDir, "maturity/scorecard.md"));
    const evidenceRow = scorecard
      .split("\n")
      .find((line) => line.startsWith("| Full taxonomy validation |"));
    expect(evidenceRow).toContain("| 1 checks: 1 passed |");
    expect(evidenceRow).not.toContain("failed");
    expect(fs.readFileSync(evidencePath, "utf8")).toBe(raw);
  });
  it("rejects unresolved taxonomy routes and anchors while accepting published mirrors", () => {
    const fixtureDir = tempDirs.make("openclaw-maturity-docs-links-");
    const docsRoot = path.join(fixtureDir, "docs");
    const taxonomyPath = path.join(fixtureDir, "taxonomy.yaml");
    const scoresPath = path.join(fixtureDir, "scores.yaml");
    const evidenceDir = path.join(fixtureDir, "synthetic-evidence");
    const outputDir = path.join(fixtureDir, "output");
    const links = [
      ["docs/legacy-fragment.md", "[Legacy Fragment](/guide#destination-section)"],
      ["docs/legacy-page.mdx#source-section", "[Source Section](/guide#source-section)"],
      ["docs/legacy-fragment.md#source-section", "[Source Section](/guide#destination-section)"],
      ["docs/legacy-empty.md#source-section", "[Source Section](/guide)"],
      ["docs/guide.md#direct-section", "[Direct Section](/guide#direct-section)"],
      ["docs/guide.md#missing-section", null],
      ["docs/direct.mdx#direct-section", "[Direct Section](/direct#direct-section)"],
      ["docs/legacy-page.md", "[Legacy Page](/guide)"],
      ["docs/clawhub/publishing.md", "[Publishing](/clawhub/publishing)"],
      ["docs/clawhub/publishing.md#missing-section", null],
      ["docs/clawhub/skill-format.md", "[Skill Format](/clawhub/skill-format)"],
      ["docs/clawhub/security-audits.md", "[Security Audits](/clawhub/security-audits)"],
      ["docs/clawhub/index.md", "[Index](/clawhub/index)"],
      ["docs/clawhub.md", "[Clawhub](/clawhub)"],
      ["docs/clawhub/unknown.md", null],
      ["docs/unpublished.md", null],
      ["docs/unknown.md", null],
      ["docs/legacy-missing.md", null],
      ["docs/internal/private.md", null],
      ["docs/legacy-private.md", null],
      ["https://example.test/guide#external", null],
      ["docs/legacy-external.md", null],
      ["docs/legacy-chain.md", null],
    ] as const;
    fs.mkdirSync(path.join(docsRoot, "internal"), { recursive: true });
    for (const file of ["guide.md", "direct.mdx", "internal/private.md"]) {
      fs.writeFileSync(
        path.join(docsRoot, file),
        "# Fixture page\n\n## Direct section\n\n## Source section\n\n## Destination section\n",
      );
    }
    fs.writeFileSync(
      path.join(docsRoot, "docs.json"),
      JSON.stringify({
        navigation: {
          groups: [
            {
              group: "Fixture routes",
              pages: [
                "unpublished",
                "clawhub/index",
                "clawhub/publishing",
                {
                  group: "Format and trust",
                  pages: ["clawhub/skill-format", "clawhub/security-audits"],
                },
              ],
            },
          ],
        },
        redirects: [
          ["/legacy-fragment", "/guide#destination-section"],
          ["/legacy-page", "/guide"],
          ["/legacy-empty", "/guide#"],
          ["/direct", "/guide#destination-section"],
          ["/legacy-missing", "/missing#destination-section"],
          ["/legacy-private", "/internal/private#destination-section"],
          ["/legacy-external", "https://example.test/guide#external"],
          ["/legacy-chain", "/legacy-fragment"],
        ].map(([source, destination]) => ({ source, destination })),
      }),
    );
    writeYaml(
      taxonomyPath,
      taxonomyFixture({
        id: "links",
        name: "Docs links",
        category_note: "Synthetic fixture for renderer links",
        docs: links.map(([doc]) => doc),
      }),
    );
    const scores = {
      quality: { score: 0, label: "Experimental" },
      completeness: { score: 0, label: "Experimental" },
    };
    writeScores(scoresPath, scores, { name: "Docs links" });
    writeQaEvidence({
      dir: evidenceDir,
      entries: [{ id: "synthetic-docs-links", status: "skipped" }],
      scorecard: allProfileScorecardFixture(1, taxonomyPath),
    });

    const result = runCli(
      "--docs-root",
      docsRoot,
      "--taxonomy",
      taxonomyPath,
      "--scores",
      scoresPath,
      "--evidence-dir",
      evidenceDir,
      "--output-dir",
      path.relative(repoRoot, outputDir),
      "--strict-inputs",
    );

    expect(result.status).toBe(1);
    expect(result.stdout).toBe("");
    expect(result.stderr).toContain("maturity taxonomy has invalid docs references");
    for (const invalidPath of [
      "docs/clawhub/unknown.md",
      "docs/clawhub/publishing.md#missing-section",
      "docs/guide.md#missing-section",
      "docs/unknown.md",
      "docs/legacy-missing.md",
      "docs/internal/private.md",
      "docs/legacy-private.md",
      "https://example.test/guide#external",
      "docs/legacy-external.md",
      "docs/legacy-chain.md",
    ]) {
      expect(result.stderr).toContain(invalidPath);
    }
    for (const publishedMirror of [
      "docs/clawhub/skill-format.md",
      "docs/clawhub/security-audits.md",
      "docs/clawhub/index.md",
    ]) {
      expect(result.stderr).not.toContain(publishedMirror);
    }
  });

  it("checks maturity inputs without requiring QA evidence artifacts", () => {
    const result = runCli(
      "--check",
      "--",
      "--taxonomy",
      "missing.yaml",
      "--taxonomy",
      "taxonomy.yaml",
      "--check",
    );

    expect(result.status).toBe(0);
    expect(result.stderr).toBe("");
    expect(result.stdout).toContain("maturity docs inputs are valid in docs");
    expect(result.stdout).toContain("evidence-backed freshness check skipped");
  });

  it("checks taxonomy drift without regenerating the evidence-backed scorecard", () => {
    const dir = tempDirs.make("openclaw-taxonomy-only-");
    const args = ["--output-dir", dir];
    const taxonomy = path.join(dir, "maturity/taxonomy.md");
    const scorecard = path.join(dir, "maturity/scorecard.md");
    fs.mkdirSync(path.dirname(scorecard));
    fs.writeFileSync(scorecard, "keep evidence");
    fs.writeFileSync(taxonomy, "stale");
    const stale = runCli(...args, "--check");
    expect(stale.status).not.toBe(0);
    expect(stale.stderr).toContain("taxonomy.md is stale");
    expect(fs.readFileSync(taxonomy, "utf8")).toBe("stale");
    expect(runCli(...args, "--taxonomy-only").status).toBe(0);
    expect(runCli(...args, "--check").status).toBe(0);
    expect(fs.readFileSync(scorecard, "utf8")).toBe("keep evidence");
  });

  it("rejects mismatched historical identity before mutating strict output", () => {
    const outputDir = tempDirs.make("openclaw-maturity-identity-output-");
    const evidenceDir = tempDirs.make("openclaw-maturity-identity-evidence-");
    const staticAssetsDir = path.join(outputDir, "assets");
    fs.mkdirSync(staticAssetsDir);
    fs.writeFileSync(path.join(staticAssetsDir, "taxonomy.yaml"), "preserved\n");
    writeQaEvidence({
      dir: evidenceDir,
      entries: [{ id: "historical-pass", status: "pass" }],
      scorecard: allProfileScorecardFixture(),
    });

    const file = path.join(evidenceDir, "qa-evidence.json");
    const evidence = JSON.parse(fs.readFileSync(file, "utf8"));
    evidence.profilePlan.taxonomyIdentity.sha256 = "0".repeat(64);
    fs.writeFileSync(file, JSON.stringify(evidence));

    const result = renderEvidence(
      outputDir,
      evidenceDir,
      "--static-assets-dir",
      staticAssetsDir,
      "--strict-inputs",
      "--allow-failures",
    );

    expect(result.status).toBe(1);
    expect(result.stderr).toContain("semantic taxonomy identity is mismatched");
    expect(fs.readFileSync(path.join(staticAssetsDir, "taxonomy.yaml"), "utf8")).toBe(
      "preserved\n",
    );
    expect(fs.existsSync(path.join(outputDir, "maturity"))).toBe(false);
  });

  it("keeps historical category counts but leaves current coverage unscored", () => {
    const outputDir = tempDirs.make("openclaw-maturity-identity-output-");
    const evidenceDir = tempDirs.make("openclaw-maturity-identity-evidence-");
    writeQaEvidence({
      dir: evidenceDir,
      entries: [{ id: "historical-pass", status: "pass" }],
      historical: true,
      scorecard: allProfileScorecardFixture(),
    });

    const scoresPath = path.join(outputDir, "scores.yaml");
    const scores = parseYaml(
      fs.readFileSync(path.join(repoRoot, "qa/maturity-scores.yaml"), "utf8"),
    );
    const coverage = { score: 100, label: "Clawesome" };
    scores.rollups.surface_average.coverage = { ...coverage };
    scores.rollups.category_average.coverage = { ...coverage };
    for (const surface of scores.surfaces) {
      if (surface.scores) {
        surface.scores.coverage = { ...coverage };
      }
      for (const category of surface.categories) {
        category.coverage = { ...coverage };
      }
    }
    fs.writeFileSync(scoresPath, stringifyYaml(scores));
    const result = renderEvidence(outputDir, evidenceDir, "--scores", scoresPath);

    expect(result.status).toBe(0);
    expect(result.stderr).toContain("semantic taxonomy identity is missing");
    const scorecard = readRenderedDoc(path.join(outputDir, "maturity", "scorecard.md"));
    expect(scorecard).toContain("| Coverage | Unscored |");
    expect(scorecard).toContain("| Historical (identity unknown) |");
    expect(scorecard).toContain("1 passed");
    expect(scorecard).toMatch(
      new RegExp(
        `\\| Maturity score \\(quality \\+ completeness\\) \\| \\w+ - ${expectedMaturityScorePercent()}% \\|`,
        "u",
      ),
    );
    expect(scorecard).not.toContain("Readiness by area");
    const historical = allProfileScorecardFixture();
    expect(scorecard).toContain(
      `| ${historical.categories.fulfilled} of ${historical.categories.total} (0%) | 0 of ${historical.features.total} (0%) | 0 of ${historical.coverageIds.total} (0%) |`,
    );
    expect(scorecard).not.toContain(historical.categoryReports[0]!.id);
  });

  it("marks same-category historical evidence mismatched after capability meaning changes", () => {
    const outputDir = tempDirs.make("openclaw-maturity-identity-output-");
    const evidenceDir = tempDirs.make("openclaw-maturity-identity-evidence-");
    writeQaEvidence({
      dir: evidenceDir,
      entries: [{ id: "previous-pass", status: "pass" }],
      scorecard: allProfileScorecardFixture(),
    });
    const taxonomy = readQaMaturityTaxonomySource(path.join(repoRoot, "taxonomy.yaml"));
    taxonomy.surfaces
      .flatMap((surface) => surface.categories)
      .find((category) => category.features.length > 0)!.features[0]!.description =
      "A changed capability contract";
    const taxonomyPath = path.join(outputDir, "taxonomy.yaml");
    fs.writeFileSync(taxonomyPath, stringifyYaml(taxonomy));
    const result = renderEvidence(outputDir, evidenceDir, "--taxonomy", taxonomyPath);
    expect(result.status).toBe(0);
    expect(result.stderr).toContain("semantic taxonomy identity is mismatched");
    const scorecard = readRenderedDoc(path.join(outputDir, "maturity", "scorecard.md"));
    expect(scorecard).toContain("| Coverage | Unscored |");
    expect(scorecard).toContain("| Historical (identity mismatch) |");
    expect(scorecard).toContain("1 passed");
  });

  it("selects matching release coverage before newer mismatched all evidence", () => {
    const outputDir = tempDirs.make("openclaw-maturity-identity-output-");
    const evidenceDir = tempDirs.make("openclaw-maturity-identity-evidence-");
    writeQaEvidence({
      dir: path.join(evidenceDir, "release"),
      profile: "release",
      entries: [{ id: "current-pass", status: "pass" }],
      scorecard: allProfileScorecardFixture(),
    });
    writeQaEvidence({
      dir: path.join(evidenceDir, "all"),
      generatedAt: "2099-01-01T00:00:00.000Z",
      entries: [{ id: "old-pass", status: "pass" }],
      scorecard: allProfileScorecardFixture(),
    });
    const file = path.join(evidenceDir, "all", "qa-evidence.json");
    const stale = JSON.parse(fs.readFileSync(file, "utf8"));
    stale.profilePlan.taxonomyIdentity.sha256 = "0".repeat(64);
    for (const category of stale.scorecard.categoryReports) {
      category.coverageIds.fulfillmentPercent = 100;
    }
    fs.writeFileSync(file, JSON.stringify(stale));
    const result = renderEvidence(outputDir, evidenceDir);
    expect(result.status).toBe(0);
    const scorecard = readRenderedDoc(path.join(outputDir, "maturity", "scorecard.md"));
    expect(scorecard).toContain("| Coverage | Experimental - 0% |");
    expect(scorecard).toContain("| Historical (identity mismatch) |");
    expect(scorecard).toContain("Readiness by area");
    expect(scorecard).toContain(
      "| Surface | Areas | Ready | Partially reviewed | Needs review | Capability gaps | Confidence |",
    );
    expect(scorecard).toContain("## QA scorecard gaps");
    expect(scorecard).toContain("Profile: release. Taxonomy: current.");
    expect(scorecard).not.toContain("Profile: all. Taxonomy: current.");
  });

  it("uses the same all-before-release selection for gap reporting without changing scores", () => {
    const outputDir = tempDirs.make("openclaw-maturity-gap-output-");
    const evidenceDir = tempDirs.make("openclaw-maturity-gap-evidence-");
    for (const profile of ["all", "release"]) {
      writeQaEvidence({
        dir: path.join(evidenceDir, profile),
        profile,
        generatedAt:
          profile === "release" ? "2099-01-01T00:00:00.000Z" : "2026-10-01T00:00:00.000Z",
        entries: [{ id: "pass", status: "pass" }],
        scorecard: allProfileScorecardFixture(),
      });
    }
    const result = renderEvidence(outputDir, evidenceDir);
    expect(result.status).toBe(0);
    const scorecard = readRenderedDoc(path.join(outputDir, "maturity/scorecard.md"));
    expect(scorecard).toContain("Profile: all. Taxonomy: current.");
    expect(scorecard).not.toContain("Profile: release. Taxonomy: current.");
    expect(scorecard).toMatch(/\| UNKNOWN \| \d+ \|/u);
    expect(scorecard).toContain("| Coverage | Experimental - 0% |");
    expect(scorecard).toMatch(
      new RegExp(
        `\\| Maturity score \\(quality \\+ completeness\\) \\| \\w+ - ${expectedMaturityScorePercent()}% \\|`,
        "u",
      ),
    );
    expect(result.stderr).not.toContain("UNKNOWN");
  });

  it("renders markdown summaries whose surface links resolve to taxonomy anchors", () => {
    const outputDir = tempDirs.make("openclaw-maturity-docs-output-");
    const evidenceDir = tempDirs.make("openclaw-maturity-docs-evidence-");
    writeQaEvidence({
      dir: evidenceDir,
      entries: [
        { id: "passing-scenario", status: "pass" },
        { id: "skipped-scenario", status: "skipped" },
      ],
    });

    const result = renderEvidence(outputDir, evidenceDir);

    expect(result.status).toBe(0);
    const scorecard = fs.readFileSync(path.join(outputDir, "maturity", "scorecard.md"), "utf8");
    const taxonomy = fs.readFileSync(path.join(outputDir, "maturity", "taxonomy.md"), "utf8");
    expect(scorecard).toContain("1 passed, 1 skipped");
    expect(scorecard).not.toContain("0 failed");
    expect(scorecard).not.toContain("0 blocked");
    const taxonomyDocument = parseDocsDocument(taxonomy);
    for (const id of [
      "imessage",
      "imessage-and-bluebubbles",
      "control-ui",
      "gateway-web-app",
      "windows-app-node",
      "native-windows-companion-app",
      "community-channel-cohort",
      "mattermost-line-irc-nextcloud-talk-nostr-twitch-tlon-synology-chat",
      "regional-channel-cohort",
      "feishu-qq-bot-wechat-yuanbao-zalo-zalo-personal-regional-channels",
      "chromeos-raspberry-pi-and-small-linux-devices",
      "raspberry-pi-and-small-linux-devices",
      "automation-and-durable-work",
      "automation-cron-hooks-tasks-polling",
    ]) {
      expect(
        taxonomyDocument.ids.filter((candidate: string) => candidate === id),
        id,
      ).toHaveLength(1);
    }
    const surfaceLinks = [
      ...scorecard.matchAll(/^\| \[[^\]]+\]\(\/maturity\/taxonomy#([a-z0-9-]+)\)/gmu),
    ].map((match) => match[1]);
    const activeSurfaces = readQaMaturityTaxonomySource(
      path.join(repoRoot, "taxonomy.yaml"),
    ).surfaces.filter((surface) => !surface.archived);
    expect(surfaceLinks).toHaveLength(activeSurfaces.length);
    for (const id of surfaceLinks) {
      expect(taxonomyDocument.ids, id).toContain(id);
    }
    for (const [markdown, ids] of [
      [scorecard, ["surfaces", "source-data"]],
      [taxonomy, ["maturity-levels", "source-data"]],
    ] as const) {
      const document = parseDocsDocument(markdown);
      for (const id of ids) {
        expect(
          document.ids.filter((candidate: string) => candidate === id),
          id,
        ).toHaveLength(1);
      }
      expect(document.collisions).toEqual([]);
      expect(markdown).not.toMatch(/className=|<Tabs>|<Accordion/u);
    }
    expect(taxonomy).toContain("https://github.com/openclaw/openclaw/blob/main/taxonomy.yaml");
    expect(scorecard).toContain(
      "https://github.com/openclaw/openclaw/blob/main/qa/maturity-scores.yaml",
    );
  });

  it("shows release setup outcomes even when only the channel framework has category rows", () => {
    const scorecard = allProfileScorecardFixture(3);
    scorecard.categoryReports = scorecard.categoryReports.filter(
      (row) => row.surfaceId === "channels",
    );
    const idCount = scorecard.categoryReports.reduce((sum, row) => sum + row.coverageIds.total, 0);
    const { outputDir, evidenceDir, evidencePath, evidence } = evidenceFixture({
      profile: "release",
      entries: [
        { id: "msteams", status: "fail" },
        { id: "irc", status: "blocked" },
        { id: "voice-call", status: "fail" },
      ],
      scorecard: {
        ...scorecard,
        categories: partialCounts(scorecard.categoryReports.length),
        features: partialCounts(idCount),
        coverageIds: missingCounts(idCount),
      },
    });
    const entries = evidence.entries.map((entry) => ({
      ...entry,
      coverage: [],
      execution: {
        runner: "host",
        environment: { ref: null, os: "linux", nodeVersion: process.version },
        provider: { id: "fixture", live: false, model: { name: null, ref: null } },
        channel: { id: entry.test.id, live: false },
        packageSource: { kind: "source-checkout" },
        artifacts: [],
      },
    }));
    fs.writeFileSync(evidencePath, JSON.stringify({ ...evidence, entries }));
    const result = renderEvidence(outputDir, evidenceDir, "--allow-failures", "--strict-inputs");
    expect(result.status, result.stderr).toBe(0);
    const md = readRenderedDoc(path.join(outputDir, "maturity/scorecard.md"));
    expect(md).toContain("| Microsoft Teams | — | — | — | — | — | Failed checks (channel only) |");
    expect(md).toMatch(/\| Voice Call channel \| .*Failed checks \(channel only\) \|/u);
    expect(md).toMatch(/\| Community channel cohort \| .*Blocked checks \(channel only\) \|/u);
  });

  it("separates review dates, matched baselines, unscored previews and check outcomes", () => {
    const dir = tempDirs.make("openclaw-maturity-scope-");
    const taxonomyPath = path.join(dir, "taxonomy.yaml");
    const scoresPath = path.join(dir, "scores.yaml");
    const category = { id: "setup", name: "Setup", category_note: "Fixture" };
    const taxonomy = taxonomyFixture(category);
    writeYaml(taxonomyPath, {
      ...taxonomy,
      surfaces: [
        ...taxonomy.surfaces,
        {
          ...fixtureSurface,
          id: "preview",
          name: "Preview",
          ranking: "preview",
          categories: [
            { ...category, features: [{ name: "New", coverageIds: ["preview.feature"] }] },
          ],
        },
      ],
    });
    const pair = {
      quality: { score: 70, label: "Beta" },
      completeness: { score: 80, label: "Stable" },
    };
    const lts = { supported_categories: 0, total_categories: 1, status: "none" };
    const area = { name: category.name, lts: { supported: false, human_override: false } };
    writeYaml(scoresPath, {
      version: 1,
      process_version: 1,
      counts: { active_surfaces: 2, category_scores: 2 },
      rollups: { surface_average: pair, category_average: pair },
      last_evidence_refresh: { date: "2026-12-31", source_ref: "ref", run_id: "123" },
      baseline: {
        source_ref: "old",
        surfaces: [
          { id: "tools", quality: 60, completeness: 70, coverage_ids: ["tools.evidence"] },
          { id: "preview", quality: 40, completeness: 50, coverage_ids: ["preview.feature"] },
        ],
      },
      surfaces: [
        {
          id: "tools",
          name: fixtureSurface.name,
          level: fixtureSurface.level,
          scores: pair,
          lts,
          categories: [
            {
              ...area,
              ...pair,
              review: {
                date: "2026-09-01",
                kind: "agent",
                reviewer: "fixture",
                rationale: "Sample",
                evidence_refs: ["test"],
              },
            },
          ],
        },
        {
          id: "preview",
          name: "Preview",
          level: fixtureSurface.level,
          scores: null,
          lts,
          categories: [{ ...area, quality: null, completeness: null }],
        },
      ],
    });
    const {
      evidenceDir,
      evidencePath,
      evidence: legacy,
    } = evidenceFixture({
      taxonomyPath,
      entries: [
        { id: "blocked", status: "blocked" },
        { id: "failed", status: "fail" },
      ],
      scorecard: allProfileScorecardFixture(3, taxonomyPath),
    });
    const child = createMaturityInvocation(2);
    for (const [index, entry] of legacy.entries.entries()) {
      const attempt = child.begin(index);
      child.complete(attempt, {
        status: entry.result.status,
        entries: [
          { ...entry, coverage: [...entry.coverage, { id: "preview.feature", role: "primary" }] },
        ],
      });
      child.select(index, attempt);
    }
    const { evidence } = encloseEvidence(legacy.generatedAt, {
      status: "fail",
      entries: [
        {
          test: { id: "parent", kind: "qa-scenario", title: "Parent" },
          coverage: [],
          result: { status: "fail" },
        },
      ],
      childEvidence: child.snapshot({ generatedAt: legacy.generatedAt }),
      childCoverage: [
        { id: "tools.evidence", role: "primary" },
        { id: "preview.feature", role: "secondary" },
      ],
    });
    fs.writeFileSync(
      evidencePath,
      JSON.stringify({ ...evidence, profilePlan: legacy.profilePlan, scorecard: legacy.scorecard }),
    );
    const result = renderEvidence(
      dir,
      evidenceDir,
      "--scores",
      scoresPath,
      "--taxonomy",
      taxonomyPath,
      "--allow-failures",
      "--strict-inputs",
    );
    expect(result.status, result.stderr).toBe(0);
    const md = readRenderedDoc(path.join(dir, "maturity/scorecard.md"));
    expect(md).toContain("Human review: 0 categories recorded");
    expect(md).toContain("Agent review: 1 category (latest 2026-09-01)");
    expect(md).toContain("QA snapshot used for scoring: 2026-12-31");
    expect(md).toContain("Current coverage uses the 2026-06-23T00:00:00.000Z check set");
    expect(md).toContain("| Previous, full | 2 | 50% | 60% |");
    expect(md).toContain("| Previous, like for like | 1 | 60% | 70% |");
    expect(md).toContain("| Current, like for like | 1 | 70% | 80% |");
    expect(md).toContain("| Fixture tools | 1 | 0 | 0 | 1 | 1 | Failed checks; Blocked |");
    expect(md).toContain("| Preview | 1 | 0 | 0 | 1 | 1 | Not evaluated |");
    expect(md).toContain("## Outside the ranking");
  });

  it("renders mismatched decision history without changing strict validation or current judgments", () => {
    const dir = tempDirs.make("openclaw-maturity-decisions-");
    const taxonomyPath = path.join(dir, "taxonomy.yaml");
    const scoresPath = path.join(dir, "scores.yaml");
    const evidenceDir = path.join(dir, "evidence");
    const record = <T extends string | number | boolean>(value: T) => ({
      value,
      rationale:
        'Synthetic <review> {context} | "quoted" & `code` [link](https://example.test)\nsecond line',
      reviewer: "Fixture reviewer",
      evidence_refs: ["qa/fixture-one", "qa/fixture-two"],
      revalidate_when: "The reviewed behavior changes",
    });
    const score = (value: number, label: string) => ({ score: value, label });
    const bundle = {
      quality: score(70, "Beta"),
      completeness: score(80, "Stable"),
    };
    const authored = {
      quality: {
        ...bundle.quality,
        decision: record(69),
      },
      completeness: {
        ...bundle.completeness,
        decision: record(79),
      },
    };
    writeYaml(
      taxonomyPath,
      taxonomyFixture(
        { id: "review", name: "Review", category_note: "Synthetic review" },
        { level_decision: record("stable") },
        [experimentalLevel, { id: "stable", code: "M4", label: "Stable" }],
      ),
    );
    writeScores(
      scoresPath,
      bundle,
      {
        name: "Review",
        lts: { supported: false, human_override: false, decision: record(true) },
      },
      authored,
    );
    writeQaEvidence({
      dir: evidenceDir,
      taxonomyPath,
      entries: [{ id: "synthetic-review", status: "pass" }],
      scorecard: allProfileScorecardFixture(1, taxonomyPath),
    });
    const result = runCli(
      "--taxonomy",
      taxonomyPath,
      "--scores",
      scoresPath,
      "--evidence-dir",
      evidenceDir,
      "--output-dir",
      dir,
      "--strict-inputs",
    );
    expect(result.status, result.stderr).toBe(0);
    expect(result.stderr).toBe("");
    const scorecard = fs.readFileSync(path.join(dir, "maturity/scorecard.md"), "utf8");
    const taxonomy = fs.readFileSync(path.join(dir, "maturity/taxonomy.md"), "utf8");
    expect(taxonomy).not.toContain("Recorded decisions");
    expect(taxonomy).not.toContain("(LTS)");
    expect(scorecard).toContain("## Recorded decisions");
    expect(scorecard).not.toMatch(/<\/?(?:table|thead|tbody|tr|th|td|details|div)(?:\s|>)/u);
    expect(readRenderedDoc(path.join(dir, "maturity/scorecard.md"))).toContain(
      "| Maturity score (quality + completeness) | Beta - 75% |",
    );
    const md = createDocsMarkdown();
    const document = parseDocsDocument(scorecard, md);
    expect(document.collisions).toEqual([]);
    const visibleText: string[] = [];
    const tags: string[] = [];
    const parser = new Parser({
      ontext: (value) => visibleText.push(value),
      onopentag: (name) => {
        tags.push(name);
        if (name === "br") {
          visibleText.push("\n");
        }
      },
    });
    parser.end(md.renderer.render(document.tokens, md.options, document.env));
    const textContent = visibleText.join("");
    expect(tags).not.toContain("review");
    for (const text of [
      "Fixture tools / Level: current value experimental; recorded value stable (non-gating mismatch)",
      "Fixture tools / Quality: current value 70; recorded value 69 (non-gating mismatch)",
      "Fixture tools / Completeness: current value 80; recorded value 79 (non-gating mismatch)",
      "Fixture tools / Review / LTS: current value false; recorded value true (non-gating mismatch)",
      `Rationale: ${record(70).rationale}`,
      "Reviewer: Fixture reviewer",
      "Evidence: qa/fixture-one; qa/fixture-two",
      "Revalidate when: The reviewed behavior changes",
    ]) {
      expect(textContent).toContain(text);
    }
  });
});
