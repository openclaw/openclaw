import { stripVTControlCharacters } from "node:util";

/** @typedef {{kind: "tsgo" | "oxlint", file: string, test: string}} StaticSignature */

/** @param {unknown} file */
export function isStaticEvidencePath(file) {
  return (
    typeof file === "string" &&
    /^(?:src|test|extensions|packages|ui)\/[\w./-]+\.[cm]?[jt]sx?$/u.test(file) &&
    !file.split("/").some((part) => part === "." || part === ".." || part === "")
  );
}

/** @returns {StaticSignature[] | null} */
function tsgoDiagnostics(output) {
  /** @type {StaticSignature[]} */
  const signatures = [];
  /** @type {StaticSignature | undefined} */
  let current;
  for (const line of output.split("\n")) {
    if (line.trim() === "") {
      continue;
    }
    const match = /^(.*)\(([1-9]\d*),([1-9]\d*)\): error (TS[1-9]\d*): (.+)$/u.exec(line);
    if (match) {
      if (!isStaticEvidencePath(match[1])) {
        return null;
      }
      current = {
        kind: "tsgo",
        file: match[1],
        test: `(${match[2]},${match[3]}) ${match[4]}: ${match[5]}`,
      };
      signatures.push(current);
    } else if (current && /^\s+\S/u.test(line)) {
      current.test += `\n${line}`;
    } else {
      return null;
    }
  }
  return signatures;
}

/** @returns {StaticSignature[] | null} */
function oxlintDiagnostics(output) {
  if (output.trimStart().startsWith("{")) {
    return oxlintJsonDiagnostics(output);
  }
  /** @type {StaticSignature[]} */
  const signatures = [];
  const counts = { warning: 0, error: 0 };
  /** @type {StaticSignature | undefined} */
  let current;
  let summaries = 0;
  for (const line of output.split("\n")) {
    if (line.trim() === "") {
      continue;
    }
    const total = /^Found (\d+) warnings? and (\d+) errors?\.$/u.exec(line);
    if (total) {
      if (Number(total[1]) !== counts.warning || Number(total[2]) !== counts.error) {
        return null;
      }
      summaries++;
      counts.warning = 0;
      counts.error = 0;
      current = undefined;
      continue;
    }
    const match = /^(.*):([1-9]\d*):(\d+): (warning|error): (.+) \(([^\n]+)\)$/u.exec(line);
    if (match) {
      if (!isStaticEvidencePath(match[1])) {
        return null;
      }
      current = {
        kind: "oxlint",
        file: match[1],
        test: `(${match[2]},${match[3]}) ${match[4]} ${match[6]}: ${match[5]}`,
      };
      counts[match[4]]++;
      if (match[4] === "error") {
        signatures.push(current);
      }
    } else if (current && /^ {2}\S/u.test(line)) {
      current.test += `\n${line}`;
    } else {
      return null;
    }
  }
  return summaries > 0 && counts.warning === 0 && counts.error === 0 ? signatures : null;
}

/** @returns {StaticSignature[] | null} */
function oxlintJsonDiagnostics(output) {
  let report;
  try {
    report = JSON.parse(output);
  } catch {
    return null;
  }
  if (!report || !Array.isArray(report.diagnostics)) {
    return null;
  }
  /** @type {StaticSignature[]} */
  const signatures = [];
  const counts = { warning: 0, error: 0 };
  for (const diagnostic of report.diagnostics) {
    const position = diagnostic?.labels?.[0]?.span;
    if (
      !isStaticEvidencePath(diagnostic?.filename) ||
      !["warning", "error"].includes(diagnostic.severity) ||
      typeof diagnostic.message !== "string" ||
      diagnostic.message.trim() === "" ||
      (diagnostic.code !== undefined && typeof diagnostic.code !== "string") ||
      (diagnostic.help !== undefined &&
        diagnostic.help !== null &&
        typeof diagnostic.help !== "string") ||
      (diagnostic.causes !== undefined &&
        (!Array.isArray(diagnostic.causes) || diagnostic.causes.length !== 0)) ||
      (diagnostic.related !== undefined &&
        (!Array.isArray(diagnostic.related) || diagnostic.related.length !== 0)) ||
      !Number.isSafeInteger(position?.line) ||
      position.line < 1 ||
      !Number.isSafeInteger(position?.column) ||
      position.column < 0
    ) {
      return null;
    }
    counts[diagnostic.severity]++;
    if (diagnostic.severity !== "error") {
      continue;
    }
    signatures.push({
      kind: "oxlint",
      file: diagnostic.filename,
      test:
        `(${position.line},${position.column}) ${diagnostic.severity} ${diagnostic.code ?? "oxlint"}: ${diagnostic.message}` +
        (diagnostic.help ? `\n  ${diagnostic.help}` : ""),
    });
  }
  for (const severity of ["warning", "error"]) {
    const total = report[`number_of_${severity}s`];
    if (total !== undefined && total !== counts[severity]) {
      return null;
    }
  }
  return signatures;
}

/**
 * Parses complete native diagnostic output, without runner telemetry.
 * @param {string} output
 * @param {"tsgo" | "oxlint"} kind
 * @returns {StaticSignature[] | null}
 */
export function parseStaticDiagnostics(output, kind) {
  if (typeof output !== "string" || output.length > 16 * 1024 * 1024) {
    return null;
  }
  const text = stripVTControlCharacters(output).replaceAll("\r\n", "\n");
  if (kind === "tsgo") {
    return tsgoDiagnostics(text);
  }
  return kind === "oxlint" ? oxlintDiagnostics(text) : null;
}

function logLines(log) {
  return stripVTControlCharacters(log)
    .replaceAll("\r\n", "\n")
    .split("\n")
    .map((line) => line.replace(/^\d{4}-\d\d-\d\dT[\d:.]+Z ?/u, ""));
}

function completeReport(
  lines,
  kind,
  allowSuccess = false,
  nativePhase = false,
  expectedConfig = null,
) {
  const leaves = new Map();
  const groups = new Map();
  const expectedConfigs =
    expectedConfig === null
      ? null
      : typeof expectedConfig === "string"
        ? [expectedConfig]
        : expectedConfig;
  let step;
  for (const [index, line] of lines.entries()) {
    if (!line.startsWith("[ci-static:")) {
      continue;
    }
    const frame = /^\[ci-static:(tsgo|oxlint):(leaf|completion|step)\] (.+)$/u.exec(line);
    if (!frame || frame[1] !== kind) {
      return null;
    }
    let value;
    try {
      value = JSON.parse(frame[3]);
    } catch {
      return null;
    }
    if (value?.version !== 1 || typeof value !== "object" || Array.isArray(value)) {
      return null;
    }
    const keys = {
      leaf: ["version", "id", "config", "exitCode", "stdout", "stderr"],
      completion: ["version", "id", "planned", "completed", "leaves"],
      step: ["version", "groups"],
    }[frame[2]];
    if (Object.keys(value).some((key) => !keys.includes(key))) {
      return null;
    }
    if (frame[2] === "step") {
      if (step || !Number.isSafeInteger(value.groups) || value.groups < 1 || value.groups > 800) {
        return null;
      }
      step = { ...value, index };
      continue;
    }
    if (typeof value.id !== "string" || !/^[\w:-]{1,160}$/u.test(value.id)) {
      return null;
    }
    const entries = frame[2] === "leaf" ? leaves : groups;
    if (entries.has(value.id)) {
      return null;
    }
    entries.set(value.id, { ...value, index });
  }
  if (nativePhase) {
    if (step || groups.size !== 1) {
      return null;
    }
    // A native phase emits leaves/completions, not the outer GitHub step receipt.
    // This parser boundary is internal; no missing native receipt is synthesized.
    step = { groups: groups.size, index: lines.length };
  }
  if (!step || groups.size !== step.groups || leaves.size === 0) {
    return null;
  }
  const terminals = lines.flatMap((line, index) => {
    const match = /^##\[error\]Process completed with exit code (\d+)\.$/u.exec(line);
    return match ? [{ code: Number(match[1]), index }] : [];
  });
  if (nativePhase && terminals.length !== 0) {
    return null;
  }
  if (
    (terminals.length !== 1 && !(allowSuccess && terminals.length === 0)) ||
    (terminals.length === 1 &&
      (![1, 2].includes(terminals[0].code) ||
        terminals[0].index <= step.index ||
        lines.slice(step.index + 1, terminals[0].index).some((line) => line.trim() !== "")))
  ) {
    return null;
  }
  const covered = new Set();
  for (const group of groups.values()) {
    if (
      !Number.isSafeInteger(group.planned) ||
      group.planned < 0 ||
      group.planned > 800 ||
      group.completed !== group.planned ||
      !Array.isArray(group.leaves) ||
      group.leaves.length !== group.planned ||
      group.index >= step.index
    ) {
      return null;
    }
    for (const id of group.leaves) {
      const leaf = leaves.get(id);
      if (
        typeof id !== "string" ||
        !id.startsWith(`${group.id}:`) ||
        !leaf ||
        leaf.index >= group.index ||
        covered.has(id)
      ) {
        return null;
      }
      covered.add(id);
    }
  }
  if (covered.size !== leaves.size) {
    return null;
  }
  const signatures = [];
  for (const leaf of leaves.values()) {
    if (
      typeof leaf.config !== "string" ||
      (expectedConfigs !== null && !expectedConfigs.includes(leaf.config)) ||
      !/^[\w./-]+\.json$/u.test(leaf.config) ||
      leaf.config.split("/").some((part) => part === "." || part === ".." || part === "") ||
      ![0, kind === "tsgo" ? 2 : 1].includes(leaf.exitCode) ||
      (terminals.length === 0 && leaf.exitCode !== 0) ||
      typeof leaf.stdout !== "string" ||
      typeof leaf.stderr !== "string" ||
      leaf.stderr.trim() !== ""
    ) {
      return null;
    }
    const parsed = parseStaticDiagnostics(leaf.stdout, kind);
    if (
      !parsed ||
      (leaf.exitCode === 0 && parsed.length !== 0) ||
      (leaf.exitCode !== 0 && parsed.length === 0)
    ) {
      return null;
    }
    signatures.push(...parsed);
  }
  if (
    expectedConfigs?.some((config) => ![...leaves.values()].some((leaf) => leaf.config === config))
  ) {
    return null;
  }
  const start = nativePhase
    ? -1
    : lines.lastIndexOf(
        "##[endgroup]",
        Math.min(...[...leaves.values()].map((leaf) => leaf.index)),
      );
  if (
    (!nativePhase && start < 0) ||
    [...leaves.values(), ...groups.values()].some((entry) => entry.index <= start)
  ) {
    return null;
  }
  const diagnostics = new Map();
  for (const leaf of leaves.values()) {
    for (const line of stripVTControlCharacters(leaf.stdout).replaceAll("\r\n", "\n").split("\n")) {
      diagnostics.set(line, (diagnostics.get(line) ?? 0) + 1);
    }
  }
  for (const line of lines.slice(start + 1, step.index)) {
    if (
      nativePhase &&
      (/^\[(?:tsgo|oxlint)(?::[\w:./-]+)?\] (?:failed|FAILED) \(exit \d+\)(?: in \d+(?:\.\d+)?s)?$/u.test(
        line,
      ) ||
        /^\s*ELIFECYCLE\s+Command failed with exit code \d+\.$/u.test(line))
    ) {
      return null;
    }
    if (line.startsWith(`[ci-static:${kind}:`) || isRunnerTelemetry(line, kind)) {
      continue;
    }
    const remaining = diagnostics.get(line) ?? 0;
    if (remaining === 0) {
      return null;
    }
    diagnostics.set(line, remaining - 1);
  }
  return signatures;
}

/**
 * Validates a standalone native phase's actual successful leaf/completion frames.
 * Unlike GitHub failure logs, this input has no runner group or outer step frame.
 * @param {string} log
 * @param {"tsgo" | "oxlint"} kind
 * @param {string | readonly string[]} [expectedConfig]
 */
export function isCompleteStaticPhaseSuccess(log, kind, expectedConfig) {
  if (
    typeof log !== "string" ||
    log.length > 16 * 1024 * 1024 ||
    (kind !== "tsgo" && kind !== "oxlint")
  ) {
    return false;
  }
  const result = completeReport(logLines(log), kind, true, true, expectedConfig);
  return result !== null && result.length === 0;
}

function completeJobReport(lines, kind, expected) {
  const steps = lines.flatMap((line, index) =>
    line.startsWith(`[ci-static:${kind}:step]`) ? [index] : [],
  );
  if (steps.length < 2) {
    return completeReport(lines, kind) ?? [];
  }
  if (kind !== "oxlint" || !expected) {
    return [];
  }
  const signatures = [];
  let previous = -1;
  let accountedFrames = 0;
  let accountedFailures = 0;
  const ids = new Set();
  for (const [phaseIndex, step] of steps.entries()) {
    const first = lines.findIndex(
      (line, index) => index > previous && index <= step && line.startsWith("[ci-static:"),
    );
    if (first < 0 || first === step) {
      return [];
    }
    const start = lines.lastIndexOf("##[endgroup]", first);
    if (start <= previous) {
      return [];
    }
    let end = step + 1;
    while (end < lines.length && lines[end].trim() === "") {
      end++;
    }
    const failed = /^##\[error\]Process completed with exit code \d+\.$/u.test(lines[end] ?? "");
    if (failed !== (expected[phaseIndex] === "failure")) {
      return [];
    }
    if (failed) {
      accountedFailures++;
      end++;
    }
    const section = lines.slice(start, end);
    const result = completeReport(section, kind, true);
    if (result === null || (failed && result.length === 0)) {
      return [];
    }
    for (const line of section) {
      const frame = /^\[ci-static:\w+:(?:leaf|completion)\] (.+)$/u.exec(line);
      if (frame) {
        const { id } = JSON.parse(frame[1]);
        if (ids.has(id)) {
          return [];
        }
        ids.add(id);
      }
    }
    accountedFrames += section.filter((line) => line.startsWith("[ci-static:")).length;
    signatures.push(...result);
    previous = step;
  }
  if (
    accountedFailures === 0 ||
    accountedFailures !==
      lines.filter((line) => /^##\[error\]Process completed with exit code \d+\.$/u.test(line))
        .length ||
    accountedFrames !== lines.filter((line) => line.startsWith("[ci-static:")).length
  ) {
    return [];
  }
  return signatures;
}

function isRunnerTelemetry(line, kind) {
  return (
    line.trim() === "" ||
    (kind === "tsgo" &&
      /^\[tsgo(?::[\w:.-]+)?\] (?:passed in \d+(?:\.\d+)?s|failed \(exit 2\) in \d+(?:\.\d+)?s|FAILED \(exit 2\))$/u.test(
        line,
      )) ||
    (kind === "oxlint" &&
      (/^\[plugin-sdk boundary dts\] (?:fresh; skipping|emitted [1-9]\d* files)$/u.test(line) ||
        /^(?:\[oxlint\] shard concurrency \d+ \(cpus=\d+, memGB=\d+\)|\[oxlint(?::[\w:./-]+)?\] (?:starting|still running after \d+s|passed|failed \(exit 1\)|FAILED \(exit 1\)))$/u.test(
          line,
        ) ||
        /^\[oxlint:timing\] id=[\w:-]{1,160} native_ms=\d+ parity_ms=\d+$/u.test(line))) ||
    /^> openclaw@[\w.+-]+ (?:tsgo(?::[\w:-]+)?|lint(?::[\w:-]+)?) \S+$/u.test(line) ||
    /^> node (?:--import (?:tsx|\.\/scripts\/tsx\.mjs) )?scripts\/run-(?:tsgo|oxlint)[\w.-]*\.[cm]?[jt]s\b[^\r\n]*$/u.test(
      line,
    ) ||
    /^\s*ELIFECYCLE\s+Command failed with exit code [12]\.$/u.test(line)
  );
}

function legacyReport(lines, kind) {
  const endings = lines.flatMap((line, index) => {
    const match = /^##\[error\]Process completed with exit code (\d+)\.$/u.exec(line);
    return match ? [{ index, code: Number(match[1]) }] : [];
  });
  if (endings.length !== 1 || endings[0].code !== (kind === "tsgo" ? 2 : 1)) {
    return [];
  }
  const end = endings[0].index;
  const start = lines.lastIndexOf("##[endgroup]", end);
  if (start < 0) {
    return [];
  }
  const output = [];
  for (const line of lines.slice(start + 1, end)) {
    if (isRunnerTelemetry(line, kind)) {
      continue;
    }
    output.push(line);
  }
  return parseStaticDiagnostics(output.join("\n"), kind) ?? [];
}

/**
 * Legacy evidence authorizes a fresh CI run, never a gate exemption.
 * @param {string} log
 * @param {"tsgo" | "oxlint"} kind
 * @param {boolean} [requireComplete]
 * @param {ReadonlyArray<"success" | "failure">} [expected]
 * @returns {StaticSignature[]}
 */
export function parseStaticFailureReport(log, kind, requireComplete, expected) {
  if (typeof log !== "string" || log.length > 16 * 1024 * 1024) {
    return [];
  }
  const lines = logLines(log);
  if (kind !== "tsgo" && kind !== "oxlint") {
    return [];
  }
  if (
    expected &&
    (expected.length !== 2 ||
      expected.some((outcome) => outcome !== "success" && outcome !== "failure") ||
      lines.filter((line) => line.startsWith(`[ci-static:${kind}:step]`)).length !==
        expected.length ||
      lines.filter((line) => /^##\[error\]Process completed with exit code \d+\.$/u.test(line))
        .length !== expected.filter((outcome) => outcome === "failure").length)
  ) {
    return [];
  }
  if (requireComplete || lines.some((line) => line.startsWith("[ci-static:"))) {
    return completeJobReport(lines, kind, expected);
  }
  return legacyReport(lines, kind);
}
