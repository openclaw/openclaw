import assert from "node:assert/strict";
import { stripVTControlCharacters } from "node:util";
import { isObservationDependencyPath, isObservationPath } from "./ci-test-observation-paths.mts";

export { isObservationDependencyPath, isObservationPath };

const auditCliConfig = "test/vitest/vitest.cli-process.config.ts";
const auditMethodsConfig = "test/vitest/vitest.gateway-methods.config.ts";
const auditDatabaseConfig = "test/vitest/vitest.gateway-database-workers.config.ts";
/** @type {Array<[string[], string]>} */
const auditConfigGroups = [
  [[auditCliConfig], auditCliConfig],
  [[auditMethodsConfig], auditMethodsConfig],
  [[auditDatabaseConfig], auditDatabaseConfig],
  [
    [auditMethodsConfig, "test/vitest/vitest.gateway-methods-isolated.config.ts"],
    auditMethodsConfig,
  ],
  [
    ["test/vitest/vitest.gateway-server-isolated.config.ts", auditDatabaseConfig],
    auditDatabaseConfig,
  ],
];

export function resolveCiTestAuditConfig(configs) {
  return auditConfigGroups.find(
    ([expected]) =>
      Array.isArray(configs) &&
      configs.length === expected.length &&
      configs.every((config, index) => config === expected[index]),
  )?.[1];
}

const digest = /^[a-f0-9]{64}$/iu;
export const maxDependencyEdges = 8 * 1024 * 1024;
const maxDirectDependencyListLength = 4096;
const object = (value) => value !== null && typeof value === "object" && !Array.isArray(value);
export const observationFileId = ({ project, pool, file }) => JSON.stringify([project, pool, file]);
export const dependencyUnavailableReasons = Object.freeze([
  "record-unavailable",
  "project-unavailable",
  "file-unavailable",
  "invalid-record",
  "compiled-worker",
  "ambiguous-runtime",
  "export-limit",
]);

export function observationFile(value) {
  assert(object(value) && isObservationPath(value.file), "Invalid observation file path");
  assert(
    typeof value.project === "string" && typeof value.pool === "string",
    "Missing project/pool",
  );
  return { file: value.file, project: value.project, pool: value.pool };
}

export function observationContext(context) {
  assert(object(context), "Missing CI context");
  assert(/^[\w.-]+\/[\w.-]+$/u.test(context.repository), "Invalid repository");
  for (const name of ["revision", "tree"]) {
    assert(
      typeof context[name] === "string" && /^[a-f0-9]{40}$/iu.test(context[name]),
      `Invalid ${name}`,
    );
  }
  for (const name of ["configDigest", "lockDigest", "environmentDigest"]) {
    assert(typeof context[name] === "string" && digest.test(context[name]), `Invalid ${name}`);
  }
  return {
    repository: context.repository,
    revision: context.revision,
    tree: context.tree,
    configDigest: context.configDigest,
    lockDigest: context.lockDigest,
    environmentDigest: context.environmentDigest,
  };
}

function dependenciesFor(record, file, root, projection) {
  if (record == null) {
    return { dependencies: null, dependencyReason: "record-unavailable" };
  }
  if (!object(record) || record.version !== 1 || !object(record.projects)) {
    return { dependencies: null, dependencyReason: "invalid-record" };
  }
  if (!Object.hasOwn(record.projects, file.project)) {
    return { dependencies: null, dependencyReason: "project-unavailable" };
  }
  const project = record.projects[file.project];
  if (!object(project) || !Array.isArray(project.modules) || !object(project.files)) {
    return { dependencies: null, dependencyReason: "invalid-record" };
  }
  const nativeFile = root
    ? file.file.startsWith(`${root}/`)
      ? file.file.slice(root.length + 1)
      : null
    : file.file;
  if (!nativeFile || !Object.hasOwn(project.files, nativeFile)) {
    return { dependencies: null, dependencyReason: "file-unavailable" };
  }
  const fileIndexes = project.files[nativeFile];
  const setupIndexes = project.globalSetup ?? [];
  if (!Array.isArray(fileIndexes) || !Array.isArray(setupIndexes)) {
    return { dependencies: null, dependencyReason: "invalid-record" };
  }
  const indexes = [...fileIndexes, ...setupIndexes];
  const paths = indexes.map((index) =>
    Number.isSafeInteger(index) && index >= 0 ? project.modules[index] : undefined,
  );
  if (!paths.every(isObservationPath)) {
    return { dependencies: null, dependencyReason: "invalid-record" };
  }
  let dependencies = [file.file, ...paths.map((entry) => (root ? `${root}/${entry}` : entry))];
  if (projection && dependencies.some((entry) => projection.outputs.has(entry))) {
    dependencies = dependencies.filter((entry) => !projection.outputs.has(entry));
    if (dependencies.every(isObservationDependencyPath)) {
      return { dependencies: [...new Set(dependencies)], projected: true };
    }
  }
  return dependencies.every(isObservationDependencyPath)
    ? {
        dependencies: [...new Set(dependencies)].toSorted((a, b) => a.localeCompare(b)),
        dependencyReason: undefined,
      }
    : { dependencies: null, dependencyReason: "compiled-worker" };
}

function mergeProjectionDependencies(native, inputs) {
  const nativePaths = new Set(native);
  const sortedNative = native.toSorted((a, b) => a.localeCompare(b));
  const dependencies = [];
  let index = 0;
  for (const input of inputs) {
    while (index < sortedNative.length && sortedNative[index].localeCompare(input) <= 0) {
      dependencies.push(sortedNative[index++]);
    }
    if (!nativePaths.has(input)) {
      dependencies.push(input);
    }
  }
  while (index < sortedNative.length) {
    dependencies.push(sortedNative[index++]);
  }
  return dependencies;
}

/**
 * Convert native reporter events to a content-only exchange artifact, never admission evidence.
 * @param {string} log
 * @param {unknown} context
 * @param {unknown} [dependencyRecord]
 * @param {unknown} [sourceDependencies]
 */
export function collectTestObservations(
  log,
  context,
  dependencyRecord = null,
  sourceDependencies = null,
) {
  const identity = observationContext(context);
  const projection =
    object(sourceDependencies) &&
    Array.isArray(sourceDependencies.inputs) &&
    sourceDependencies.inputs.length > 0 &&
    sourceDependencies.inputs.every(isObservationDependencyPath) &&
    Array.isArray(sourceDependencies.outputs) &&
    sourceDependencies.outputs.every(
      (entry) => isObservationPath(entry) && entry.startsWith(".artifacts/vitest-workers/"),
    )
      ? {
          inputs: new Set(sourceDependencies.inputs),
          outputs: new Set(sourceDependencies.outputs),
        }
      : null;
  const invocations = new Map();
  for (const raw of stripVTControlCharacters(log).split("\n")) {
    const line = raw.replace(/^\d{4}-\d{2}-\d{2}T\S+\s+/u, "").replace(/^\[shard:[^\]]+\]\s*/u, "");
    const match = /^\[vitest:(inventory|module|run)\] (\{.*\})\s*$/u.exec(line);
    if (!match) {
      continue;
    }
    const event = JSON.parse(match[2]);
    if (typeof event.invocation !== "string" || !event.invocation) {
      continue;
    }
    if (match[1] === "inventory") {
      assert(
        event.version === 1 && !invocations.has(event.invocation),
        "Duplicate/unknown inventory",
      );
      assert(["node", "bun"].includes(event.runtime), "Unknown runtime");
      assert(
        typeof event.runtimeVersion === "string" && event.runtimeVersion.length > 0,
        "Missing runtime version",
      );
      assert(
        typeof event.platform === "string" && typeof event.arch === "string",
        "Missing platform identity",
      );
      assert(
        event.dependencyRoot === "" || isObservationPath(event.dependencyRoot),
        "Invalid dependency root",
      );
      assert(Array.isArray(event.files), "Missing inventory");
      const files = event.files.map(observationFile);
      const fileIds = new Set(files.map(observationFileId));
      assert(fileIds.size === files.length, "Duplicate inventory file");
      invocations.set(event.invocation, { event, files, fileIds, outcomes: new Map(), end: null });
    } else {
      const invocation = invocations.get(event.invocation);
      assert(invocation, "Outcome without inventory");
      if (match[1] === "run") {
        assert(!invocation.end, "Duplicate run completion");
        invocation.end = event;
      } else {
        assert(!invocation.end, "Outcome after run completion");
        const file = observationFile({ ...event, file: event.observationFile });
        const id = observationFileId(file);
        assert(invocation.fileIds.has(id), "Unknown outcome file");
        assert(!invocation.outcomes.has(id), "Duplicate outcome file");
        invocation.outcomes.set(id, event);
      }
    }
  }
  assert(invocations.size > 0, "No versioned Vitest inventories; use the resource reporter");
  const cacheBindings = new Map();
  for (const { event, files } of invocations.values()) {
    for (const file of files) {
      const key = JSON.stringify([file.project, file.file]);
      const bindings = cacheBindings.get(key) ?? new Set();
      bindings.add(
        JSON.stringify([
          file.pool,
          event.runtime,
          event.runtimeVersion,
          event.platform,
          event.arch,
          event.dependencyRoot,
        ]),
      );
      cacheBindings.set(key, bindings);
    }
  }
  const preparedDependencies = new Map();
  let nativeEdges = 0;
  for (const { event, files } of invocations.values()) {
    for (const file of files) {
      const unambiguous = cacheBindings.get(JSON.stringify([file.project, file.file])).size === 1;
      const dependency = unambiguous
        ? dependenciesFor(dependencyRecord, file, event.dependencyRoot, projection)
        : { dependencies: null, dependencyReason: "ambiguous-runtime" };
      preparedDependencies.set(file, dependency);
      if (!dependency.projected) {
        nativeEdges += dependency.dependencies?.length ?? 0;
      }
    }
  }
  let remainingEdges = Math.max(0, maxDependencyEdges - nativeEdges);
  let sortedInputs;
  return {
    version: 1,
    context: identity,
    invocations: [...invocations].map(([id, { event, files, outcomes, end }]) => {
      const ended = Boolean(
        end &&
        ["passed", "failed"].includes(end.reason) &&
        end.unhandledErrors === 0 &&
        end.files === files.length,
      );
      const observations = files.map((file) => {
        const outcome = outcomes.get(observationFileId(file));
        const counts = outcome?.cases;
        const validCounts =
          object(counts) &&
          ["passed", "failed", "skipped", "pending"].every(
            (key) => Number.isSafeInteger(counts[key]) && counts[key] >= 0,
          );
        const complete =
          ended &&
          validCounts &&
          counts.passed + counts.failed > 0 &&
          counts.skipped === 0 &&
          counts.pending === 0 &&
          ["passed", "failed"].includes(outcome.state) &&
          (outcome.state === "failed") === counts.failed > 0;
        const prepared = preparedDependencies.get(file);
        let dependency = prepared;
        if (prepared.projected) {
          const edges =
            projection.inputs.size +
            prepared.dependencies.filter((entry) => !projection.inputs.has(entry)).length;
          if (edges > remainingEdges) {
            dependency = { dependencies: null, dependencyReason: "export-limit" };
          } else {
            remainingEdges -= edges;
            dependency = {
              dependencies: mergeProjectionDependencies(
                prepared.dependencies,
                (sortedInputs ??= [...projection.inputs].toSorted((a, b) => a.localeCompare(b))),
              ),
              dependencyReason: undefined,
            };
          }
        }
        return {
          ...file,
          complete,
          outcome: complete ? outcome.state : "unknown",
          cases: validCounts
            ? {
                passed: counts.passed,
                failed: counts.failed,
                skipped: counts.skipped,
                pending: counts.pending,
              }
            : null,
          durationMs:
            Number.isFinite(outcome?.diagnostic?.duration) && outcome.diagnostic.duration >= 0
              ? outcome.diagnostic.duration
              : null,
          ...dependency,
          dependencyReason: end ? dependency.dependencyReason : undefined,
        };
      });
      return {
        id,
        dependencyRoot: event.dependencyRoot,
        runtime: event.runtime,
        runtimeVersion: event.runtimeVersion,
        platform: event.platform,
        arch: event.arch,
        complete: observations.length > 0 && observations.every((file) => file.complete),
        elapsedMs: Number.isFinite(end?.elapsedMs) && end.elapsedMs >= 0 ? end.elapsedMs : null,
        files: observations,
      };
    }),
  };
}

export function compactTestObservations(observations) {
  const indexes = new Map();
  const dependencyPaths = [];
  const compact = {
    ...observations,
    version: 2,
    dependencyPaths,
    invocations: observations.invocations.map((invocation) => ({
      ...invocation,
      files: invocation.files.map((file) => ({
        ...file,
        dependencies:
          file.dependencies?.map((dependency) => {
            if (!indexes.has(dependency)) {
              indexes.set(dependency, dependencyPaths.length);
              dependencyPaths.push(dependency);
            }
            return indexes.get(dependency);
          }) ?? null,
      })),
    })),
  };
  const lists = compact.invocations.flatMap((invocation) =>
    invocation.files.flatMap((file) => (file.dependencies === null ? [] : [file.dependencies])),
  );
  if (lists.reduce((total, list) => total + list.length, 0) > maxDependencyEdges) {
    return compact;
  }
  const compareLists = (left, right) => {
    for (let index = 0; index < Math.min(left.length, right.length); index++) {
      if (left[index] !== right[index]) {
        return left[index] - right[index];
      }
    }
    return left.length - right.length;
  };
  const uniqueByContent = new Map();
  const canonicalLists = new Map();
  for (const list of lists) {
    const large = list.length > maxDirectDependencyListLength;
    let key;
    if (large) {
      let hash = 0x811c9dc5;
      for (const index of list) {
        hash = Math.imul(hash ^ index, 0x01000193);
      }
      key = `${list.length}:${hash >>> 0}`;
    } else {
      key = JSON.stringify(list);
    }
    let canonical = uniqueByContent.get(key);
    if (large && canonical && compareLists(canonical, list) !== 0) {
      key = JSON.stringify(list);
      canonical = uniqueByContent.get(key);
    }
    canonical ??= list;
    uniqueByContent.set(key, canonical);
    canonicalLists.set(list, canonical);
  }
  const unique = [...uniqueByContent.values()].toSorted(compareLists);
  const references = new Map(unique.map((list, index) => [list, index]));
  let previous = [];
  const dependencySets = unique.map((list) => {
    let prefix = 0;
    while (prefix < Math.min(previous.length, list.length) && previous[prefix] === list[prefix]) {
      prefix++;
    }
    let suffix = 0;
    while (
      suffix < Math.min(previous.length, list.length) - prefix &&
      previous[previous.length - suffix - 1] === list[list.length - suffix - 1]
    ) {
      suffix++;
    }
    previous = list;
    return [prefix, suffix].concat(list.slice(prefix, list.length - suffix));
  });
  const shared = {
    ...compact,
    dependencySets,
    invocations: compact.invocations.map((invocation) => ({
      ...invocation,
      files: invocation.files.map((file) =>
        file.dependencies === null
          ? file
          : {
              ...file,
              dependencies: null,
              dependencySet: references.get(canonicalLists.get(file.dependencies)),
            },
      ),
    })),
  };
  return JSON.stringify(shared).length < JSON.stringify(compact).length ? shared : compact;
}

/** @returns {ReturnType<typeof collectTestObservations>} */
export function decodeTestObservations(observations) {
  assert(object(observations), "Missing observations");
  if (observations.version === 1) {
    return observations;
  }
  assert(observations.version === 2, "Unsupported observation version");
  const paths = observations.dependencyPaths;
  assert(
    Array.isArray(paths) && paths.every(isObservationPath) && new Set(paths).size === paths.length,
    "Invalid dependency path table",
  );
  assert(Array.isArray(observations.invocations), "Missing observation invocations");
  let setEdges = 0;
  let fileEdges = 0;
  const sets = [];
  if (observations.dependencySets !== undefined) {
    assert(Array.isArray(observations.dependencySets), "Invalid dependency sets");
    for (const encoded of observations.dependencySets) {
      const previous = sets.at(-1) ?? [];
      assert(
        Array.isArray(encoded) &&
          encoded.length >= 2 &&
          Number.isSafeInteger(encoded[0]) &&
          encoded[0] >= 0 &&
          Number.isSafeInteger(encoded[1]) &&
          encoded[1] >= 0 &&
          encoded[0] + encoded[1] <= previous.length &&
          encoded
            .slice(2)
            .every((index) => Number.isSafeInteger(index) && index >= 0 && index < paths.length),
        "Invalid dependency set",
      );
      setEdges += encoded[0] + encoded[1] + encoded.length - 2;
      assert(setEdges <= maxDependencyEdges, "Dependency expansion exceeds limit");
      sets.push([
        ...previous.slice(0, encoded[0]),
        ...encoded.slice(2),
        ...previous.slice(previous.length - encoded[1]),
      ]);
    }
  }
  return {
    version: 1,
    context: observations.context,
    invocations: observations.invocations.map((invocation) => {
      assert(object(invocation) && Array.isArray(invocation.files), "Missing observation files");
      return {
        ...invocation,
        files: invocation.files.map((file) => {
          assert(object(file), "Invalid observation file");
          const { dependencySet, ...rest } = file;
          let indexes = file.dependencies;
          if (dependencySet !== undefined) {
            assert(
              indexes === null &&
                Number.isSafeInteger(dependencySet) &&
                dependencySet >= 0 &&
                dependencySet < sets.length,
              "Invalid dependency set reference",
            );
            indexes = sets[dependencySet];
          }
          assert(
            indexes === null ||
              (Array.isArray(indexes) &&
                indexes.every(
                  (index) => Number.isSafeInteger(index) && index >= 0 && index < paths.length,
                )),
            "Invalid dependency path index",
          );
          fileEdges += indexes?.length ?? 0;
          assert(fileEdges <= maxDependencyEdges, "Dependency expansion exceeds limit");
          return { ...rest, dependencies: indexes?.map((index) => paths[index]) ?? null };
        }),
      };
    }),
  };
}
