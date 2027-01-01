import { createHash } from "node:crypto";
import { resolveQaEvidenceContainment } from "../../extensions/qa-lab/src/evidence-summary-schema.js";
import {
  getEffectiveQaEvidenceEntries,
  type QaEvidenceSummaryJson,
} from "../../extensions/qa-lab/src/evidence-summary.js";
import type {
  QaMaturityScores,
  QaMaturityTaxonomySurface,
} from "../../extensions/qa-lab/src/scorecard-taxonomy.js";
import { channelSurfaceId } from "./maturity-inventory.mts";

function surfaceCoverageIds(surface: QaMaturityTaxonomySurface) {
  return surface.categories.flatMap((category) =>
    category.features.flatMap((feature) => feature.coverageIds),
  );
}

function digest(ids: string[]) {
  return createHash("sha256").update(JSON.stringify(ids.toSorted())).digest("hex");
}

type ScorePair = { quality: number; completeness: number };

function comparisonRow(label: string, rows: ScorePair[]) {
  const mean = (key: keyof ScorePair) =>
    rows.length
      ? `${Math.round(rows.reduce((sum, row) => sum + row[key], 0) / rows.length)}%`
      : "Unscored";
  return `| ${label} | ${rows.length} | ${mean("quality")} | ${mean("completeness")} |`;
}

export function maturityComparison(scores: QaMaturityScores, ranked: QaMaturityTaxonomySurface[]) {
  const previous = scores.baseline?.surfaces;
  if (!previous) {
    return [];
  }
  const baseline = new Map(previous.map((row) => [row.id, row]));
  const current = new Map(scores.surfaces.map((row) => [row.id, row]));
  const before: ScorePair[] = [];
  const after: ScorePair[] = [];
  const all: ScorePair[] = [];
  for (const surface of ranked) {
    const row = current.get(surface.id);
    if (!row?.scores) {
      continue;
    }
    const pair = { quality: row.scores.quality.score, completeness: row.scores.completeness.score };
    all.push(pair);
    const old = baseline.get(surface.id);
    if (
      old &&
      row.categories.every((category) => category.quality) &&
      (old.coverage_digest ?? digest(old.coverage_ids ?? [])) ===
        digest(surfaceCoverageIds(surface))
    ) {
      before.push(old);
      after.push(pair);
    }
  }
  return [
    "The like-for-like comparison includes only ranked surfaces with no unscored categories. It holds surface IDs and coverage ID sets constant, but category groupings and weights can change. Full averages also reflect changes in scope.",
    "",
    "| Scope | Surfaces | Quality | Completeness |",
    "| --- | --- | --- | --- |",
    comparisonRow("Previous, full", previous),
    comparisonRow("Current, full", all),
    comparisonRow("Previous, like for like", before),
    comparisonRow("Current, like for like", after),
    "",
  ];
}

export function evidenceConfidence(
  surfaces: QaMaturityTaxonomySurface[],
  evidence: QaEvidenceSummaryJson,
) {
  const exceptions = new Map<string, Set<string>>();
  const transports = new Map<string, Set<string>>();
  const containment =
    evidence.schemaVersion === 3
      ? resolveQaEvidenceContainment(evidence.occurrences, evidence.entries)
      : undefined;
  for (const entry of getEffectiveQaEvidenceEntries(evidence)) {
    const status = entry.result.status;
    if (status !== "fail" && status !== "blocked") {
      continue;
    }
    const channel = entry.execution?.channel;
    const surfaceId =
      channel && !entry.coverage.length
        ? (channelSurfaceId(channel.id) ??
          surfaces.find((surface) => surface.family === "channel" && surface.id === channel.id)?.id)
        : undefined;
    if (surfaceId) {
      const labels = transports.get(surfaceId) ?? new Set<string>();
      labels.add(
        status === "fail" ? "Failed checks (channel only)" : "Blocked checks (channel only)",
      );
      transports.set(surfaceId, labels);
    }
    const coverage =
      containment && "binding" in entry
        ? containment.projectCoverage(entry.binding.occurrenceId, entry.coverage)
        : entry.coverage;
    for (const claim of coverage) {
      if (claim.role === "primary") {
        const labels = exceptions.get(claim.id) ?? new Set<string>();
        labels.add(status);
        exceptions.set(claim.id, labels);
      }
    }
  }
  const confidence = new Map<string, string>();
  for (const surface of surfaces) {
    const ids = surfaceCoverageIds(surface);
    const rows =
      evidence.scorecard?.categoryReports.filter((row) => row.surfaceId === surface.id) ?? [];
    const passing = rows.reduce((sum, row) => sum + row.coverageIds.fulfilled, 0);
    const failed = ids.some((id) => exceptions.get(id)?.has("fail"));
    const blocked = ids.some((id) => exceptions.get(id)?.has("blocked"));
    const labels = [...(transports.get(surface.id) ?? [])];
    if (failed) {
      labels.push("Failed checks");
    }
    if (blocked) {
      labels.push("Blocked");
    }
    if (passing > 0) {
      labels.push(passing === ids.length && !labels.length ? "Verified" : "Partially verified");
    }
    if (labels.length) {
      confidence.set(surface.id, labels.join("; "));
    }
  }
  return confidence;
}
