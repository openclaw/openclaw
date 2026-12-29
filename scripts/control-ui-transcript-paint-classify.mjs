#!/usr/bin/env node
import { spawn, execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { parseArgs } from "node:util";

const VERSION = 1;
const MIN_C_TEXT_RECT_AREA = 320;
const MASKS = [
  [488, 895, 1262, 990],
  [855, 849, 897, 891],
];
const CLASSES = ["blank", "sparse", "populated"];
const NOTES = [
  "Blank/sparse/populated describe captured pixels, not semantic correctness, staleness, or display-refresh counts.",
  "Full-resolution gray<180 ink; blank requires exactly zero ink pixels; any nonzero ink is sparse or populated. Sparse vertical extent<55% or occupied scanlines<11%. A scanline is occupied with>4 ink pixels.",
  "This strict zero-ink definition supersedes the former <320-pixel low-ink cutoff; old blank counts can include visible partial text and are not directly comparable.",
  "Unmarked audits retain the same 120px left exclusion as marked audits; fixed controls are masked.",
  "Active windows match the reviewed classifier: first trusted wheel of each sign through the last>0.5px scroll movement or wheel, plus1/60s, bounded by the next direction.",
  "Capture timestamps are compared with performance.now via timeOrigin; Firefox/WebKit cross-clock membership is approximate.",
  "Pooled arm fractions and unweighted observation fractions are both reported. Only valid passed observations enter comparison summaries.",
];
const LABELS = {
  a: "marker-associated range or legacy mounted-coverage gap",
  b: "admission/visibility evidence",
  c: "frame-associated DOM-ready mismatch",
  d: "ambiguous or other",
};
const CAVEATS = [
  "Pixel counts are captured images, not display refreshes or blank duration.",
  "Classification is operational and marker-associated: independent snapshot-marker and content layers may present different revisions. Backward agreement does not prove a compositor fence.",
  "The next snapshot is recovery evidence, not a classification veto. Its timestamp may precede swap while its layers have not reached that captured compositor frame.",
  "C is DOM-ready-but-blank evidence, not a certified raster defect; descendant clipping/visibility not recorded by the probe remains unobserved.",
  "C requires zero captured ink and at least 320 square pixels from wholly visible text rectangles throughout the decoded offset interval. This excludes edge slivers but does not estimate glyph ink coverage.",
  "A requires absence of coverage from the stored virtual-range model, mounted models, physical rows and hidden slots. Legacy captures without range extents support only an observational mounted-coverage gap, not certified range lag.",
  "Shifted mounted model or stored range overlap without physical coverage is D, not range lag. Raw model intersections conservatively use the full crop width and can include masked-edge/gutter ambiguity.",
  "All model slots use the captured block-to-first-active-model origin; older captures derive it from the first active row. This accounts for shared header/scrollMargin/reader shifts, not cumulative per-row size differences. Missing origin is D when coverage cannot otherwise be established.",
  "Rows sit in a sticky layer. Its recorded insets give the layer position at the decoded offset, so rows the browser holds in view count as covering it. Captures without that record assume rows scroll with the document.",
  "The sticky layer's clip scrolls with the document. Text counts as visible only inside the clip box. A sticky capture without a recorded clip is D.",
  "Stored range extents use the live virtualizer's cached first/last models without invoking its calculations. A common model-to-document offset is not itself a layout fault.",
  "Ruler scanlines implying offsets outside the observed transcript extent are absent/corrupt reference pixels, not valid competing offsets; intact lines must still agree independently.",
  "The synthetic-fixture crop and control masks are fixed; different viewports/fixtures require inspected masks.",
  "Cross-clock active-window membership is approximate outside Chromium. Marker IDs, not timestamps, select snapshots.",
  "Probe layout reads and extra paint invalidate timing comparisons. Calibration requires a stable result, unchanged bracketed offset, and three agreeing phases. Extent changes are allowed only away from scroll boundaries: the ruler has fixed pixel periods.",
];
const HELP =
  "Classify captured transcript pixels, optionally with marker-associated attribution.\n\nUsage: node scripts/control-ui-transcript-paint-classify.mjs ROOT OUTPUT\n       [--expected-bundles 0,1,2] [--baseline 0]\nROOT contains observations.jsonl, *.transcript-layout.json and their frame folders.\nRequires Node.js, ImageMagick (magick), and FFmpeg. Use --expected-bundles 0\nfor a single-arm diagnostic. Marked audits need three stable ruler calibrations.\n\nOnly passed, undropped 1440x1000 captures enter comparisons. Fixed crop/masks\nare for the synthetic completed-run fixture; inspect them before other uses.\nCounts describe captured images, not refreshes, duration, CPU, or stale text.\nA/B/C are observed associations, not causal or synchronized compositor traces.\nC only means substantial whole text rectangles coincide with missing captured ink;\nrectangles are not glyph masks, and descendant clipping/visibility is unobserved.";

class InputError extends Error {}

function readUtf8(file) {
  return new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(fs.readFileSync(file));
}

function parseJson(text) {
  return JSON.parse(text, (_key, value, context) =>
    typeof value === "number" && !Number.isSafeInteger(value) && /^-?\d+$/.test(context.source)
      ? BigInt(context.source)
      : value,
  );
}

function json(value, indent) {
  return JSON.stringify(
    value,
    (_key, item) =>
      typeof item === "bigint"
        ? JSON.rawJSON(item.toString())
        : Object.is(item, -0)
          ? JSON.rawJSON("-0.0")
          : item,
    indent,
  );
}

/**
 * @param {bigint} numerator
 * @param {bigint} denominator
 */
function roundedQuotient(numerator, denominator) {
  const quotient = numerator / denominator;
  const remainder = numerator % denominator;
  return (
    quotient +
    (remainder * 2n > denominator || (remainder * 2n === denominator && quotient % 2n !== 0n)
      ? 1n
      : 0n)
  );
}

function binaryUnits(value) {
  // Every finite binary float is an integer multiple of 2^-1074. Exact units keep
  // decimal ties and statistics.mean compatible with the v1 Python calculations.
  const view = new DataView(new ArrayBuffer(8));
  view.setFloat64(0, Math.abs(value));
  const bits = view.getBigUint64(0);
  const exponent = Number((bits >> 52n) & 2047n);
  const mantissa = bits & ((1n << 52n) - 1n);
  return exponent === 0 ? mantissa : ((1n << 52n) | mantissa) << BigInt(exponent - 1);
}

function pythonRound(value, digits = 0) {
  const scale = 10 ** digits;
  const rounded = Number(roundedQuotient(binaryUnits(value) * BigInt(scale), 1n << 1074n)) / scale;
  return value < 0 || Object.is(value, -0) ? -rounded : rounded;
}

function mean(values) {
  if (!values.length) {
    return null;
  }
  const numerator = values.reduce((total, value) => total + binaryUnits(value), 0n);
  if (numerator === 0n) {
    return 0;
  }
  const denominator = BigInt(values.length);
  let shift = Math.max(0, (numerator / denominator).toString(2).length - 53);
  let significand = roundedQuotient(numerator, denominator << BigInt(shift));
  if (significand >= 1n << 53n) {
    shift++;
    significand = roundedQuotient(numerator, denominator << BigInt(shift));
  }
  return Number(significand) * 2 ** (shift - 1074);
}

function compare(a, b) {
  if (typeof a === "string" && typeof b === "string") {
    // Python orders Unicode code points, including keys outside the BMP.
    return compare(
      Array.from(a, (character) => character.codePointAt(0)),
      Array.from(b, (character) => character.codePointAt(0)),
    );
  }
  if (Array.isArray(a) && Array.isArray(b)) {
    for (let i = 0; i < Math.min(a.length, b.length); i++) {
      const result = compare(a[i], b[i]);
      if (result) {
        return result;
      }
    }
    return a.length - b.length;
  }
  return a < b ? -1 : a > b ? 1 : 0;
}

/**
 * @param {Uint8Array} data
 * @param {number | null} maxOffset
 */
function decodeRuler(data, conf, width, maxOffset = null) {
  let low = -Infinity,
    high = Infinity,
    lines = 0,
    outside = 0;
  const columns = Array.from({ length: conf.bits }, (_, bit) =>
    pythonRound(conf.left + (bit + 0.5) * conf.stripWidth),
  );
  for (let y = Math.ceil(conf.top) + 8; y < Math.floor(conf.bottom) - 8; y++) {
    const values = columns.map((x) => data[y * width + x]);
    if (!values.every((value) => value < 70 || value > 185)) {
      continue;
    }
    const code = values.reduce((total, value, bit) => total + (value > 185 ? 2 ** bit : 0), 0);
    const dy = y + 0.5 - conf.top;
    const candidateLow = conf.quantum * code - dy;
    const candidateHigh = conf.quantum * (code + 1) - dy;
    if (
      maxOffset !== null &&
      (candidateHigh < -conf.quantum || candidateLow > maxOffset + conf.quantum)
    ) {
      outside++;
      continue;
    }
    low = Math.max(low, candidateLow);
    high = Math.min(high, candidateHigh);
    lines++;
  }
  return [low, high, lines, outside];
}

function intersect(a, b) {
  const rect = [
    Math.max(a[0], b[0]),
    Math.max(a[1], b[1]),
    Math.min(a[2], b[2]),
    Math.min(a[3], b[3]),
  ];
  return rect[2] > rect[0] && rect[3] > rect[1] ? rect : null;
}

function unmasked(rect, crop) {
  const intersection = intersect(rect, crop);
  let pieces = intersection ? [intersection] : [];
  for (const mask of MASKS) {
    const next = [];
    for (const piece of pieces) {
      const overlap = intersect(piece, mask);
      if (!overlap) {
        next.push(piece);
        continue;
      }
      const [x0, y0, x1, y1] = piece;
      const [a, b, c, d] = overlap;
      next.push(
        ...[
          [x0, y0, x1, b],
          [x0, d, x1, y1],
          [x0, b, a, d],
          [c, b, x1, d],
        ].filter((item) => item[2] > item[0] && item[3] > item[1]),
      );
    }
    pieces = next;
  }
  return pieces;
}

function hidden(style) {
  return (
    style.display === "none" ||
    (style.visibility ?? "visible") !== "visible" ||
    Number(style.opacity ?? 1) === 0 ||
    style.contentVisibility === "hidden"
  );
}

function clippedBody(row) {
  const rect = [row.left, row.top, row.left + row.width, row.top + row.height];
  const clip = row.style.clip ?? "auto";
  if (clip === "auto") {
    return [rect, null];
  }
  const parts = /^rect\((.*?)\)$/.exec(clip);
  if (!parts) {
    return [rect, "unsupported legacy clip"];
  }
  const tokens = parts[1].trim().split(/[,\s]+/);
  if (tokens.length !== 4) {
    return [rect, "unsupported legacy clip"];
  }
  const limits = [0, row.width, row.height, 0];
  const values = tokens.map((token, index) =>
    token === "auto" ? limits[index] : Number(token.replace(/px$/, "")),
  );
  if (values.some(Number.isNaN)) {
    return [rect, "unsupported legacy clip units"];
  }
  const [top, right, bottom, left] = values;
  return [
    intersect(rect, [row.left + left, row.top + top, row.left + right, row.top + bottom]),
    null,
  ];
}

function project(rect, sample, offset, common = false) {
  const [low, high] = offset;
  const [topOffset, bottomOffset] = common ? [low, high] : [high, low];
  return [
    rect[0],
    rect[1] + sample.viewport.top - topOffset,
    rect[2],
    rect[3] + sample.viewport.top - bottomOffset,
  ];
}

function stickyShift(sticky, offset) {
  const down = offset + sticky.viewTop + sticky.insetTop - sticky.top;
  const up = offset + sticky.viewBottom - sticky.insetBottom - sticky.top - sticky.height;
  return Math.max(down, 0) || Math.min(up, 0);
}

function clipCrops(clip, sample, offset, crop) {
  const possible = [crop[0], clip.top - clip.margin, crop[2], clip.bottom + clip.margin];
  const certain = [crop[0], clip.top, crop[2], clip.bottom];
  return [
    intersect(project(possible, sample, offset), crop) ?? [0, 0, 0, 0],
    intersect(project(certain, sample, offset, true), crop) ?? [0, 0, 0, 0],
  ];
}

function assess(sample, capturedOffset, crop) {
  if (!sample || !(sample.committed || sample.activeKeys != null)) {
    return { cause: "d", reason: "missing committed owner snapshot" };
  }
  const sticky = sample.sticky;
  let offset = capturedOffset;
  let possibleCrop = crop,
    certainCrop = crop;
  if (sticky) {
    if (!sample.clip) {
      return { cause: "d", reason: "sticky layer clip unavailable" };
    }
    [possibleCrop, certainCrop] = clipCrops(sample.clip, sample, offset, crop);
    if (Math.abs(stickyShift(sticky, sample.scrollTop) - sticky.shift) > 1) {
      return { cause: "d", reason: "sticky layer position disagrees with its recorded insets" };
    }
    offset = offset.map((value) => value - stickyShift(sticky, value) + sticky.shift);
  }
  if (sample.ancestors.some(hidden)) {
    return { cause: "b", reason: "recorded transcript ancestor hidden", evidence: ["ancestor"] };
  }
  if (
    sample.ancestors.some(
      (style) => (style.clipPath ?? "none") !== "none" || (style.clip ?? "auto") !== "auto",
    )
  ) {
    return { cause: "d", reason: "unmodeled ancestor clipping" };
  }
  const rows = sample.rows;
  const anchor = rows.find((row) => !row.prepared && row.model);
  let origin = sample.modelOrigin ?? null;
  let originSource = origin !== null ? "captured-block" : null;
  if (origin === null && anchor) {
    origin = anchor.top - anchor.model.start;
    originSource = "derived-first-active-row";
  }
  const rangeModel = sample.rangeModel ?? null;
  let rangeCoverage = null;
  if (rangeModel && origin !== null) {
    const viewportHeight = sample.viewport.bottom - sample.viewport.top;
    rangeCoverage =
      rangeModel.last.end + origin > offset[0] &&
      rangeModel.first.start + origin < offset[1] + viewportHeight;
  }
  const physical = [],
    intended = [],
    glyphs = [],
    rawModels = [],
    uncertain = [];
  let textRectArea = 0,
    wholeTextRectArea = 0;
  for (const row of rows) {
    const key = Object.hasOwn(row, "key") ? row.key : String(row.index);
    const model = row.model;
    if (
      model &&
      origin !== null &&
      unmasked(
        project([crop[0], model.start + origin, crop[2], model.end + origin], sample, offset),
        crop,
      ).length
    ) {
      rawModels.push(row.index);
    }
    if (hidden(row.style)) {
      if (row.prepared && model && origin !== null) {
        const slot = [crop[0], model.start + origin, crop[2], model.end + origin];
        if (unmasked(project(slot, sample, offset, true), certainCrop).length) {
          intended.push(key);
        }
      } else if (row.prepared && origin === null) {
        uncertain.push("hidden prepared slot lacks an active origin");
      } else if (!row.prepared) {
        const body = [row.left, row.top, row.left + row.width, row.top + row.height];
        if (unmasked(project(body, sample, offset, true), certainCrop).length) {
          intended.push(key);
        }
      }
      continue;
    }
    const [body, error] = clippedBody(row);
    if (error || (row.style.clipPath ?? "none") !== "none") {
      uncertain.push(error || "unmodeled row clip-path");
    }
    if (!body) {
      continue;
    }
    if (unmasked(project(body, sample, offset), possibleCrop).length) {
      physical.push(key);
      if (row.textRects == null) {
        uncertain.push("text geometry omitted outside sampled viewport");
      }
    }
    for (const text of row.textRects ?? []) {
      const textBounds = [text[0], text[1], text[0] + text[2], text[1] + text[3]];
      const glyph = intersect(body, textBounds);
      const pieces = glyph ? unmasked(project(glyph, sample, offset, true), certainCrop) : [];
      if (pieces.length) {
        glyphs.push([key, glyph.map((value) => pythonRound(value, 2))]);
        const area = pieces.reduce(
          (total, [left, top, right, bottom]) => total + (right - left) * (bottom - top),
          0,
        );
        textRectArea += area;
        const possible = project(textBounds, sample, offset);
        if (
          compare(glyph, textBounds) === 0 &&
          compare(unmasked(possible, certainCrop), [possible]) === 0
        ) {
          wholeTextRectArea += area;
        }
      }
    }
  }
  const evidence = {
    physicalRows: physical,
    hiddenPreparedSlots: intended,
    glyphRows: [...new Set(glyphs.map(([key]) => key))].toSorted(compare),
    rawModelRows: rawModels,
    rangeModel,
    rangeModelCoverage: rangeCoverage,
    modelOrigin: origin,
    modelOriginSource: originSource,
    preparedSlotOrigin: origin,
    textRectArea,
    wholeTextRectArea,
  };
  if (uncertain.length) {
    return {
      ...evidence,
      cause: "d",
      reason: [...new Set(uncertain)].toSorted(compare).join("; "),
    };
  }
  if (glyphs.length && wholeTextRectArea < MIN_C_TEXT_RECT_AREA) {
    return {
      ...evidence,
      cause: "d",
      reason: "only partial or negligible text rectangle coverage",
    };
  }
  if (glyphs.length) {
    return {
      ...evidence,
      cause: "c",
      reason: "unmasked clipped text rectangles cover the decoded offset interval",
      evidence: glyphs.toSorted(compare),
    };
  }
  if (intended.length) {
    return {
      ...evidence,
      cause: "b",
      reason: "hidden row or prepared intended slot covers the decoded offset interval",
      evidence: intended.toSorted(compare),
    };
  }
  if (!physical.length) {
    if (origin === null) {
      return { ...evidence, cause: "d", reason: "model-to-document origin unavailable" };
    }
    if (rawModels.length) {
      return {
        ...evidence,
        cause: "d",
        reason:
          "shifted mounted row model overlaps the decoded viewport without physical or hidden-slot coverage",
      };
    }
    if (!Object.hasOwn(sample, "rangeModel")) {
      return {
        ...evidence,
        cause: "a",
        coverageScope: "legacy-mounted-only",
        reason:
          "no mounted model, physical row or hidden slot covers the decoded viewport; legacy capture has no virtual range extent",
      };
    }
    if (rangeCoverage === null) {
      return { ...evidence, cause: "d", reason: "stored virtual range model extent unavailable" };
    }
    if (rangeCoverage) {
      return {
        ...evidence,
        cause: "d",
        reason:
          "shifted stored virtual range model overlaps the decoded viewport without physical or hidden-slot coverage",
      };
    }
    return {
      ...evidence,
      cause: "a",
      coverageScope: "stored-range",
      reason:
        "stored virtual range model, mounted models, physical rows and hidden slots do not cover the decoded viewport",
    };
  }
  return {
    ...evidence,
    cause: "d",
    reason: "physical row coverage without proven visible glyph coverage",
  };
}

function calibrate(audit, directory, conf, width, height) {
  const intervals = [],
    results = [];
  for (const item of audit.paintCalibrations ?? []) {
    const before = item.before ?? item;
    const after = item.after ?? null;
    const result = {
      file: item.file,
      preliminary: after === null,
      before: Object.fromEntries(
        ["scrollTop", "scrollHeight", "stable"].map((key) => [key, before[key] ?? null]),
      ),
      after,
    };
    if (!after || before.stable !== true || !Object.hasOwn(before, "scrollHeight")) {
      results.push({
        ...result,
        valid: false,
        reason: "missing stable calibration or before/after bracket",
      });
      continue;
    }
    if (Math.abs(before.scrollTop - after.scrollTop) > 0.1) {
      results.push({
        ...result,
        valid: false,
        reason: "calibration offset changed across capture",
      });
      continue;
    }
    const extentChanged = before.scrollHeight !== after.scrollHeight;
    if (extentChanged) {
      const margin = conf.quantum,
        viewportHeight = conf.bottom - conf.top;
      if (
        !(
          margin < before.scrollTop &&
          before.scrollTop + viewportHeight + margin <
            Math.min(before.scrollHeight, after.scrollHeight)
        )
      ) {
        results.push({
          ...result,
          valid: false,
          reason: "calibration extent changed near a scroll boundary",
        });
        continue;
      }
    }
    result.extentChangedAtInteriorOffset = extentChanged;
    const raw = execFileSync(
      "magick",
      [path.join(directory, item.file), "-colorspace", "Gray", "-depth", "8", "gray:-"],
      { maxBuffer: Infinity },
    );
    if (raw.length !== width * height) {
      results.push({ ...result, valid: false, reason: "calibration image dimensions differ" });
      continue;
    }
    const [low, high, lines] = decodeRuler(raw, conf, width);
    const valid = low < high && lines > 32;
    const phase = valid ? [low - before.scrollTop, high - before.scrollTop] : null;
    results.push({
      ...result,
      valid,
      lines,
      rawOffset: valid ? [low, high] : null,
      phase,
      reason: valid ? null : "calibration ruler does not decode consistently",
    });
    if (valid) {
      intervals.push(phase);
    }
  }
  const phase = intervals.length
    ? [Math.max(...intervals.map((item) => item[0])), Math.min(...intervals.map((item) => item[1]))]
    : [0, 0];
  return {
    phase,
    valid: intervals.length >= 3 && phase[0] < phase[1],
    preliminary: results.some((item) => item.preliminary),
    captures: results,
  };
}

function attribute(data, audit, samples, calibration, crop, width, height, at) {
  const marker = Array.from(
    { length: 20 },
    (_, i) => data[(height - 6) * width + pythonRound((i + 0.5) * 6)],
  );
  const valid =
    marker[0] < 70 &&
    marker[1] > 185 &&
    marker[18] < 70 &&
    marker[19] > 185 &&
    marker.slice(2, 18).every((value) => value < 70 || value > 185);
  const sid = valid
    ? marker.slice(2, 18).reduce((total, value, bit) => total + (value > 185 ? 2 ** bit : 0), 0)
    : null;
  const maxExtent = Math.max(0, ...[...samples.values()].map((sample) => sample.scrollHeight));
  const [low, high, lines, outside] = decodeRuler(data, audit.paintProbe, width, maxExtent);
  const result = {
    cause: "d",
    reason: "missing/invalid snapshot marker",
    snapshotId: sid,
    markerValid: valid,
    rulerLines: lines,
    rulerOutsideExtentLines: outside,
    rulerExtentUpperBound: maxExtent,
  };
  if (!calibration.valid) {
    result.reason = "missing, unstable or inconsistent explicit ruler calibration";
  } else if (!(lines > 32 && low < high)) {
    result.reason =
      lines === 0 && outside > 32
        ? "scrolling ruler absent from capture"
        : "ruler offset cannot be decoded consistently";
  } else if (samples.has(sid)) {
    const phase = calibration.phase;
    const offset = [low - phase[1], high - phase[0]];
    const [previous, candidate, recovery] = [sid - 1, sid, sid + 1].map((key) =>
      assess(samples.get(key), offset, crop),
    );
    const marked = samples.get(sid),
      following = samples.get(sid + 1);
    Object.assign(result, {
      offset,
      snapshotAssessments: [previous, candidate, recovery],
      markerTiming: {
        sampleStartedAt: marked.at,
        markerPublishedAt: marked.markerPublishedAt ?? null,
        swapAt: at,
        nextSampleStartedAt: following?.at ?? null,
        nextMarkerPublishedAt: following?.markerPublishedAt ?? null,
      },
      recovery: {
        nextSnapshotId: following ? sid + 1 : null,
        cause: recovery.cause,
        reason: recovery.reason,
      },
    });
    if (!samples.has(sid - 1)) {
      result.reason = "missing previous snapshot";
    } else if (previous.cause !== candidate.cause) {
      result.reason =
        "backward snapshot cause disagreement: " + previous.cause + "/" + candidate.cause;
    } else if (
      ["b", "c"].includes(candidate.cause) &&
      compare(previous.evidence, candidate.evidence) !== 0
    ) {
      result.reason = "backward snapshot evidence changed";
    } else {
      Object.assign(result, { cause: candidate.cause, reason: candidate.reason });
      if (candidate.cause === "a") {
        result.coverageScope = candidate.coverageScope;
      }
    }
  }
  return result;
}

function windows(audit) {
  const groups = [];
  for (const event of audit.input) {
    if (event.type !== "wheel" || !event.trusted || !event.deltaY) {
      continue;
    }
    const direction = event.deltaY > 0 ? "down" : "up";
    if (!groups.length || groups.at(-1).direction !== direction) {
      groups.push({ direction, startMs: event.at, lastInputMs: event.at, wheelEvents: 0 });
    }
    groups.at(-1).lastInputMs = event.at;
    groups.at(-1).wheelEvents++;
  }
  for (let index = 0; index < groups.length; index++) {
    const group = groups[index],
      limit = groups[index + 1]?.startMs ?? Infinity;
    const moves = audit.frames
      .slice(1)
      .filter(
        (after, i) =>
          group.startMs <= after.at &&
          after.at < limit &&
          Math.abs(after.scrollTop - audit.frames[i].scrollTop) > 0.5,
      )
      .map((frame) => frame.at);
    group.lastMovementMs = moves.length ? Math.max(...moves) : group.lastInputMs;
    group.movementSamples = moves.length;
    group.endMs = Math.min(limit, Math.max(group.lastInputMs, group.lastMovementMs) + 1000 / 60);
  }
  return groups;
}

function totals(counts) {
  const count = CLASSES.reduce((total, key) => total + counts[key], 0);
  return {
    ...counts,
    captures: count,
    blankFraction: count ? counts.blank / count : null,
    sparseFraction: count ? counts.sparse / count : null,
    incompleteFraction: count ? (counts.blank + counts.sparse) / count : null,
  };
}

function metrics(frames) {
  const counts = { blank: 0, sparse: 0, populated: 0 };
  for (const frame of frames) {
    counts[frame.class]++;
  }
  return totals(counts);
}

function initialBounce(audit) {
  const wheels = audit.input.filter((item) => item.type === "wheel" && item.trusted && item.deltaY);
  if (!wheels.length || !Object.hasOwn(audit, "scrollWrites")) {
    return null;
  }
  const start = wheels[0].at;
  const end = audit.scrollWrites.find((item) => item.api === "scrollTop" && item.at > start)?.at;
  const before = audit.frames.findLast((frame) => frame.at < start);
  if (end === undefined || !before) {
    return { gap: "no pre-wheel frame or first interpolation write" };
  }
  const inputs = wheels.filter((item) => start <= item.at && item.at <= end);
  if (inputs.some((item) => item.deltaMode !== 0)) {
    return { gap: "non-pixel wheel input" };
  }
  const intent = inputs.reduce((total, item) => total + item.deltaY, 0);
  const original = new Map(before.rows.map((row) => [row.id, row]));
  const raw = [],
    screen = [];
  for (const frame of audit.frames) {
    if (!(start <= frame.at && frame.at <= end)) {
      continue;
    }
    for (const row of frame.rows) {
      if (!original.has(row.id)) {
        continue;
      }
      const delta = row.top - original.get(row.id).top;
      raw.push(Math.abs(delta + frame.scrollTop - before.scrollTop));
      if (frame.scrollTop !== before.scrollTop) {
        screen.push(Math.abs(delta + intent));
      }
    }
  }
  if (!raw.length || !screen.length) {
    return { gap: "no common row after native movement and before interpolation" };
  }
  return {
    rawDocumentResidualPx: Math.max(...raw),
    screenResidualPx: Math.max(...screen),
    trustedWheelDeltaPx: intent,
    commonRowSamples: screen.length,
  };
}

async function* decodeFrames(directory, images, size) {
  const child = spawn(
    "ffmpeg",
    [
      "-v",
      "error",
      "-threads",
      "1",
      "-filter_threads",
      "1",
      "-i",
      path.join(directory, "frame-%04d.jpg"),
      "-frames:v",
      String(images.length),
      "-f",
      "rawvideo",
      "-pix_fmt",
      "gray",
      "pipe:1",
    ],
    { stdio: ["ignore", "pipe", "pipe"] },
  );
  let stderr = "";
  child.stderr.setEncoding("utf8").on("data", (chunk) => {
    stderr += chunk;
  });
  const completion = new Promise((resolve) => {
    child.once("error", (error) => resolve({ error }));
    child.once("close", (code) => resolve({ code }));
  });
  const iterator = child.stdout[Symbol.asyncIterator]();
  // Pipe chunks need not align with decoded images. Keep exactly one frame buffer
  // so a short chunk never shifts the pixel/marker association of later captures.
  let chunk = Buffer.alloc(0),
    cursor = 0;
  try {
    for (const image of images) {
      const data = Buffer.allocUnsafe(size);
      let filled = 0;
      while (filled < size) {
        if (cursor === chunk.length) {
          const next = await iterator.next();
          if (next.done) {
            const result = await completion;
            if (result.error) {
              throw result.error;
            }
            throw new InputError("incomplete JPEG sequence at " + image.file);
          }
          chunk = next.value;
          cursor = 0;
        }
        const amount = Math.min(size - filled, chunk.length - cursor);
        chunk.copy(data, filled, cursor, cursor + amount);
        cursor += amount;
        filled += amount;
      }
      yield data;
    }
    for (;;) {
      const next = await iterator.next();
      if (next.done) {
        break;
      }
    }
    const result = await completion;
    if (result.error) {
      throw result.error;
    }
    if (result.code !== 0) {
      throw new InputError(stderr.trim() || "JPEG decode failed");
    }
  } finally {
    if (child.exitCode === null && child.signalCode === null) {
      child.kill("SIGKILL");
    }
    await completion;
  }
}

async function classify(source, metadata, classifierHash) {
  const audit = parseJson(readUtf8(source));
  if (metadata.status !== "passed") {
    throw new InputError("scenario did not pass");
  }
  if (audit.droppedImages || audit.droppedFrames || audit.errors?.length) {
    throw new InputError("capture/probe dropped observations or reported errors");
  }
  const images = audit.images,
    geometry = audit.frames;
  if (!images.length || !geometry.length) {
    throw new InputError("capture has no images or geometry");
  }
  const stem = path.basename(source).replace(/\.transcript-layout\.json$/, "");
  const directory = path.join(path.dirname(source), stem + ".transcript-frames");
  const dimensions = execFileSync(
    "magick",
    [
      "identify",
      "-ping",
      "-format",
      "%w %h\n",
      ...images.map((image) => path.join(directory, image.file)),
    ],
    { encoding: "utf8" },
  )
    .trimEnd()
    .split(/\r?\n/);
  if (dimensions.length !== images.length || dimensions.some((value) => value !== "1440 1000")) {
    throw new InputError("reviewed masks require every captured image to be 1440x1000");
  }
  const width = 1440,
    height = 1000,
    first = geometry[0],
    probe = audit.paintProbe;
  const left = probe ? Math.ceil(probe.left + 108) : Math.ceil(first.viewportLeft + 120);
  const crop = [
    left,
    Math.ceil(first.viewportTop),
    pythonRound(first.viewportRight),
    Math.floor(first.viewportBottom),
  ];
  if (
    !(
      crop[0] >= 0 &&
      crop[0] < crop[2] &&
      crop[2] <= width &&
      crop[1] >= 0 &&
      crop[1] < crop[3] &&
      crop[3] <= height
    )
  ) {
    throw new InputError("transcript crop lies outside captured image");
  }
  const activeWindows = windows(audit);
  const samples = new Map((audit.samples ?? []).map((sample) => [sample.id, sample]));
  let calibration = null;
  if (probe) {
    if (probe.width !== width || probe.height !== height) {
      throw new InputError("probe CSS dimensions differ from captured pixels");
    }
    calibration = calibrate(audit, directory, probe, width, height);
  }
  const frames = [];
  for await (const data of decodeFrames(directory, images, width * height)) {
    const index = frames.length,
      image = images[index],
      occupied = [];
    let dark = 0;
    for (let y = crop[1]; y < crop[3]; y++) {
      let amount = 0;
      for (let x = crop[0]; x < crop[2]; x++) {
        if (
          data[y * width + x] < 180 &&
          !MASKS.some(([x0, y0, x1, y1]) => x0 <= x && x < x1 && y0 <= y && y < y1)
        ) {
          amount++;
        }
      }
      dark += amount;
      if (amount > 4) {
        occupied.push(y);
      }
    }
    const extent = occupied.length ? occupied.at(-1) - occupied[0] + 1 : 0;
    const paint =
      dark === 0
        ? "blank"
        : extent < (crop[3] - crop[1]) * 0.55 || occupied.length < (crop[3] - crop[1]) * 0.11
          ? "sparse"
          : "populated";
    const at = image.timestamp * 1000 - audit.timeOrigin;
    const active = activeWindows.find((window) => window.startMs <= at && at < window.endMs);
    const frame = {
      index,
      file: image.file,
      atMs: at,
      active: Boolean(active),
      direction: active?.direction ?? null,
      class: paint,
      darkPixels: dark,
      occupiedScanlines: occupied.length,
      inkExtentRows: extent,
    };
    if (probe && paint === "blank") {
      Object.assign(frame, attribute(data, audit, samples, calibration, crop, width, height, at));
    }
    frames.push(frame);
  }
  const active = metrics(frames.filter((frame) => frame.active));
  const reasons = active.captures ? [] : ["no captures in active trajectory"];
  const stat = fs.statSync(source, { bigint: true });
  return {
    version: VERSION,
    classifierHash,
    sourceSignature: [stat.size, stat.mtimeNs],
    source: fs.realpathSync.native(source),
    stem,
    metadata,
    valid: !reasons.length,
    invalidReasons: reasons,
    crop,
    masks: MASKS,
    windows: activeWindows,
    active,
    all: metrics(frames),
    calibration,
    initialBounce: (metadata.step ?? "").endsWith("-scroll") ? initialBounce(audit) : null,
    causes: probe
      ? Object.fromEntries(
          Object.keys(LABELS).map((key) => [
            key,
            frames.filter((frame) => frame.active && frame.cause === key).length,
          ]),
        )
      : null,
    directions: Object.fromEntries(
      ["up", "down"].map((direction) => [
        direction,
        metrics(frames.filter((frame) => frame.direction === direction)),
      ]),
    ),
    droppedImages: audit.droppedImages ?? 0,
    droppedGeometry: audit.droppedFrames ?? 0,
    captureErrors: audit.errors ?? [],
    frames,
  };
}

function cell(metadata) {
  return Object.fromEntries(
    ["configuration", "engine", "networkProfile", "step", "viewport"].map((key) => [
      key,
      metadata[key] ?? null,
    ]),
  );
}

function aggregate(records) {
  const pooled = { blank: 0, sparse: 0, populated: 0 };
  for (const record of records) {
    for (const key of CLASSES) {
      pooled[key] += record.active[key];
    }
  }
  const fractions = records.map((record) => record.active.blankFraction);
  const sorted = fractions.toSorted(compare),
    middle = Math.floor(sorted.length / 2);
  const median = !sorted.length
    ? null
    : sorted.length % 2
      ? sorted[middle]
      : (sorted[middle - 1] + sorted[middle]) / 2;
  return {
    observations: records.length,
    pooled: totals(pooled),
    blankFractionMedian: median,
    blankFractionMean: mean(fractions),
    blankFractions: fractions,
  };
}

function integer(value, ErrorType = Error) {
  if (!/^[+-]?\d+$/.test(value.trim())) {
    throw new ErrorType("invalid integer: " + value);
  }
  const big = BigInt(value.trim());
  return Number.isSafeInteger(Number(big)) ? Number(big) : big;
}

function realPath(target, seen = new Set()) {
  if (fs.existsSync(target)) {
    return fs.realpathSync.native(target);
  }
  const parent = path.dirname(target);
  const resolved = path.join(
    parent === target ? parent : realPath(parent, seen),
    path.basename(target),
  );
  if (fs.existsSync(resolved)) {
    return fs.realpathSync.native(resolved);
  }
  if (seen.has(resolved)) {
    return resolved;
  }
  let link;
  try {
    link = fs.readlinkSync(resolved);
  } catch {
    return resolved;
  }
  seen.add(resolved);
  const result = realPath(
    path.isAbsolute(link) ? link : path.dirname(resolved) + path.sep + link,
    seen,
  );
  seen.delete(resolved);
  return result;
}

async function main() {
  const args = process.argv.slice(2);
  for (let index = 0; index < args.length && args[index] !== "--"; index++) {
    // argparse accepts a separate negative value; parseArgs requires the equals form.
    if (
      ["--baseline", "--expected-bundles"].includes(args[index]) &&
      /^-\d+$/.test(args[index + 1] ?? "")
    ) {
      args.splice(index, 2, args[index] + "=" + args[index + 1]);
    }
  }
  const { values, positionals } = parseArgs({
    args,
    allowPositionals: true,
    options: {
      "expected-bundles": { type: "string", default: "0,1,2" },
      baseline: { type: "string", default: "0" },
      help: { type: "boolean", short: "h" },
    },
  });
  if (values.help) {
    console.log(HELP);
    return 0;
  }
  if (positionals.length !== 2) {
    throw new InputError(HELP);
  }
  const expected = new Set(
    values["expected-bundles"]
      .split(",")
      .map((value) => integer(value))
      .toSorted(compare),
  );
  const baseline = integer(values.baseline, InputError);
  if (!expected.has(baseline)) {
    throw new InputError("--baseline must be included in --expected-bundles");
  }
  const absolute = (value) =>
    process.platform === "win32"
      ? path.resolve(value)
      : path.isAbsolute(value)
        ? value
        : process.cwd() + path.sep + value;
  const sourceArgument = absolute(positionals[0]),
    outputArgument = absolute(positionals[1]);
  if (realPath(sourceArgument) === realPath(outputArgument)) {
    throw new InputError("output must differ from source to preserve benchmark JSON");
  }
  const source = fs.realpathSync.native(sourceArgument);
  const classifierHash = createHash("sha256")
    .update(fs.readFileSync(fileURLToPath(import.meta.url)))
    .digest("hex");
  const metadata = new Map();
  for (const line of readUtf8(path.join(source, "observations.jsonl"))
    .split(/\r?\n/)
    .filter((entry, i, lines) => i !== lines.length - 1 || entry !== "")) {
    const item = parseJson(line);
    if (item && (typeof item !== "object" || Object.keys(item).length)) {
      if (!Object.hasOwn(item, "artifactPrefix")) {
        throw new Error("observation metadata requires artifactPrefix");
      }
      metadata.set(item.artifactPrefix, item);
    }
  }
  fs.mkdirSync(outputArgument, { recursive: true });
  const output = fs.realpathSync.native(outputArgument);
  const observations = [],
    failures = [];
  for (const stem of metadata.keys()) {
    if (!fs.existsSync(path.join(source, stem + ".transcript-layout.json"))) {
      failures.push({ stem, error: "observation has no transcript layout audit" });
    }
  }
  for (const name of fs
    .readdirSync(source)
    .filter((entry) => entry.endsWith(".transcript-layout.json"))
    .toSorted(compare)) {
    const stem = name.replace(/\.transcript-layout\.json$/, "");
    try {
      const record = await classify(
        path.join(source, name),
        metadata.get(stem) ?? {},
        classifierHash,
      );
      fs.writeFileSync(path.join(output, stem + ".json"), json(record, 2));
      observations.push(record);
      console.log(json({ stem, valid: record.valid, ...record.active }));
    } catch (error) {
      if (
        !(
          error instanceof InputError ||
          error instanceof SyntaxError ||
          error.code !== undefined ||
          error.status !== undefined
        )
      ) {
        throw error;
      }
      failures.push({ stem, error: error.message });
      console.log(json(failures.at(-1)));
    }
  }
  const armGroups = new Map(),
    pairGroups = new Map();
  for (const record of observations) {
    if (!record.valid) {
      continue;
    }
    const meta = record.metadata,
      key = json(cell(meta));
    // Only valid observations enter comparisons. Missing identities must not create
    // apparently complete pairs; failed or inactive observations remain reportable.
    for (const field of ["bundle", "pair"]) {
      if (!Object.hasOwn(meta, field)) {
        throw new Error("observation metadata requires " + field);
      }
    }
    const armKey = json([key, meta.bundle]),
      pairKey = json([key, meta.pair]);
    if (!armGroups.has(armKey)) {
      armGroups.set(armKey, []);
    }
    armGroups.get(armKey).push(record);
    if (!pairGroups.has(pairKey)) {
      pairGroups.set(pairKey, new Map());
    }
    const members = pairGroups.get(pairKey);
    if (!members.has(meta.bundle)) {
      members.set(meta.bundle, []);
    }
    members.get(meta.bundle).push(record);
  }
  const arms = (groups) =>
    [...groups].map(([groupKey, records]) => {
      const [key, bundle] = parseJson(groupKey);
      return Object.assign({ cell: parseJson(key), bundle }, aggregate(records));
    });
  const pairs = [],
    matchedGroups = new Map();
  for (const [groupKey, members] of pairGroups) {
    const [key, pair] = parseJson(groupKey);
    const complete =
      [...expected].every((bundle) => members.has(bundle)) &&
      [...members.values()].every((records) => records.length === 1);
    const comparisons = [];
    if (complete && members.has(baseline)) {
      for (const bundle of expected) {
        const armKey = json([key, bundle]);
        if (!matchedGroups.has(armKey)) {
          matchedGroups.set(armKey, []);
        }
        matchedGroups.get(armKey).push(...members.get(bundle));
      }
      const base = members.get(baseline)[0].active.blankFraction;
      for (const bundle of [...expected].filter((item) => item !== baseline).toSorted(compare)) {
        const fraction = members.get(bundle)[0].active.blankFraction;
        comparisons.push({
          bundle,
          baseline,
          blankFractionDelta: fraction - base,
          blankFractionRelativeChange: base ? fraction / base - 1 : null,
        });
      }
    }
    pairs.push({
      cell: parseJson(key),
      pair,
      complete,
      arms: Object.fromEntries(
        [...members].map(([bundle, records]) => [
          String(bundle),
          records.map((record) => ({ stem: record.stem, ...record.active })),
        ]),
      ),
      comparisons,
    });
  }
  const summary = {
    version: VERSION,
    classifierHash,
    notes: [...NOTES, ...CAVEATS],
    labels: LABELS,
    expectedBundles: [...expected].toSorted(compare),
    observations: observations.map(({ frames: _frames, ...record }) => record),
    arms: arms(armGroups),
    matchedArms: arms(matchedGroups),
    pairs,
    failures,
  };
  fs.writeFileSync(path.join(output, "summary.json"), json(summary, 2));
  console.log(
    json({
      observations: observations.length,
      valid: observations.filter((record) => record.valid).length,
      completePairs: pairs.filter((pair) => pair.complete).length,
      failures,
    }),
  );
  return !observations.length || failures.length || observations.some((record) => !record.valid)
    ? 1
    : 0;
}

try {
  process.exitCode = await main();
} catch (error) {
  console.error(error.message);
  process.exitCode =
    error instanceof InputError || error.code?.startsWith("ERR_PARSE_ARGS_") ? 2 : 1;
}
if (process.exitCode) {
  console.error("[control-ui-transcript-paint-classify] FAILED (exit " + process.exitCode + ")");
}
