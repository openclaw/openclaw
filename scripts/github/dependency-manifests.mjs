import { isDeepStrictEqual } from "node:util";
import { validRange } from "semver";
import { parseDocument } from "yaml";
import { pnpmLockfileDocuments } from "../lib/pnpm-lockfile-documents.mjs";
import { parseReleaseVersion } from "../lib/release-version.mjs";
import { GitHubDiffDataError } from "./guard-shared.mjs";
import { loadSecurityReviewPolicy } from "./security-review-policy.mjs";

/**
 * @typedef {{ path: string, fields: string[], previousPath?: string, maintainerUpdateOnly?: boolean }} DependencyManifestChange
 */

const dependencyDeclarationFields = [
  "dependencies",
  "devDependencies",
  "optionalDependencies",
  "peerDependencies",
];

const dependencyManifestFields = [
  ...dependencyDeclarationFields,
  "peerDependenciesMeta",
  "bundleDependencies",
  "bundledDependencies",
  "dependenciesMeta",
  "overrides",
  "resolutions",
  "packageManager",
  "workspaces",
  "pnpm",
  "name",
  "version",
  "engines",
  "os",
  "cpu",
  "libc",
];

export function dependencyFieldChanges(baseManifest, headManifest) {
  const changes = [];
  for (const field of dependencyManifestFields) {
    if (stableJson(baseManifest?.[field] ?? null) !== stableJson(headManifest?.[field] ?? null)) {
      changes.push(field);
    }
  }
  return changes;
}

function stableJson(value) {
  if (value === null || typeof value !== "object" || Array.isArray(value)) {
    return JSON.stringify(value);
  }
  const sorted = {};
  for (const key of Object.keys(value).toSorted((left, right) => left.localeCompare(right))) {
    sorted[key] = value[key];
  }
  return JSON.stringify(sorted);
}

function registryDependencySource(specifier) {
  if (typeof specifier !== "string") {
    return null;
  }
  const alias = /^npm:((?:@[^/@]+\/)?[^/@]+)@(.+)$/u.exec(specifier);
  return validRange(alias ? alias[2] : specifier) === null
    ? null
    : alias
      ? `npm:${alias[1]}`
      : "registry";
}

async function isDependencyUpdateOrRemoval(base = {}, head = {}, isExistingDependency = null) {
  if (
    !base ||
    typeof base !== "object" ||
    Array.isArray(base) ||
    !head ||
    typeof head !== "object" ||
    Array.isArray(head)
  ) {
    return false;
  }
  for (const [name, version] of Object.entries(head)) {
    if (!Object.hasOwn(base, name)) {
      if (!isExistingDependency || !(await isExistingDependency(name, version))) {
        return false;
      }
      continue;
    }
    if (base[name] === version) {
      continue;
    }
    const source = registryDependencySource(base[name]);
    if (source === null || source !== registryDependencySource(version)) {
      return false;
    }
  }
  return true;
}

async function isMaintainerUpdateOnly(
  path,
  baseManifest,
  headManifest,
  fields,
  isExistingDependency,
) {
  const { isReleaseManifest } = loadSecurityReviewPolicy();
  if (!baseManifest || !headManifest) {
    return false;
  }
  for (const field of fields) {
    const base = baseManifest[field];
    const head = headManifest[field];
    if (field === "version") {
      if (
        !isReleaseManifest(path) ||
        typeof base !== "string" ||
        typeof head !== "string" ||
        parseReleaseVersion(base) === null ||
        parseReleaseVersion(head) === null
      ) {
        return false;
      }
      continue;
    }
    if (!dependencyDeclarationFields.includes(field)) {
      return false;
    }
    if (!(await isDependencyUpdateOrRemoval(base, head, isExistingDependency))) {
      return false;
    }
  }
  return true;
}

function parseYamlMapping(text) {
  if (!text) {
    return null;
  }
  const document = parseDocument(text);
  if (document.errors.length > 0 || document.warnings.length > 0) {
    return null;
  }
  try {
    const value = document.toJS({ maxAliasCount: 0 });
    return value && typeof value === "object" && !Array.isArray(value) ? value : null;
  } catch {
    return null;
  }
}

function decodeContentFile(payload) {
  if (!payload || payload.type !== "file" || typeof payload.content !== "string") {
    return null;
  }
  return Buffer.from(payload.content, payload.encoding ?? "base64").toString("utf8");
}

async function readJsonFileAtRef(api, options) {
  const payload = await readContentFileMetadataAtRef(api, options);
  const text = decodeContentFile(payload);
  return text ? JSON.parse(text) : null;
}

async function readContentFileMetadataAtRef(api, { owner, repo, path, ref }) {
  if (!ref) {
    return null;
  }
  const encodedPath = path.split("/").map(encodeURIComponent).join("/");
  return api
    .request(`/repos/${owner}/${repo}/contents/${encodedPath}?ref=${encodeURIComponent(ref)}`)
    .catch((error) => {
      if (error?.status === 404) {
        return null;
      }
      throw error;
    });
}

export async function readBase64FileAtRef(api, { owner, repo, path, ref }) {
  const file = await readContentFileMetadataAtRef(api, { owner, repo, path, ref });
  if (!file) {
    return null;
  }
  if (file.encoding === "base64" && typeof file.content === "string" && file.content.length > 0) {
    return file.content.replace(/\s+/gu, "");
  }
  if (typeof file.sha === "string" && file.sha.length > 0) {
    const blob = await api.request(`/repos/${owner}/${repo}/git/blobs/${file.sha}`);
    if (blob.encoding === "base64" && typeof blob.content === "string" && blob.content.length > 0) {
      return blob.content.replace(/\s+/gu, "");
    }
  }
  throw new Error(`Unable to read base64 file contents for ${path}`);
}

export async function readDependencyMergeBase(api, { owner, repo, pullRequest }) {
  // Match the PR diff, not unrelated updates on the target branch. Page two
  // omits file patches; only the comparison metadata is needed.
  const baseSha = pullRequest.base?.sha;
  const comparison = await api.request(
    `/repos/${owner}/${repo}/compare/${baseSha}...${pullRequest.head?.sha}?per_page=1&page=2`,
  );
  if (
    comparison?.base_commit?.sha !== baseSha ||
    !/^[a-f0-9]{40}$/u.test(comparison?.merge_base_commit?.sha ?? "")
  ) {
    throw new GitHubDiffDataError("GitHub returned an invalid dependency merge base.");
  }
  return comparison.merge_base_commit.sha;
}

export async function collectDependencyManifestChanges(api, { owner, repo, pullRequest, files }) {
  const { isDependencyManifest } = loadSecurityReviewPolicy();
  /** @type {DependencyManifestChange[]} */
  const changes = [];
  let mergeBaseSha;
  const baseManifests = new Map();
  let importers;
  async function readBaseManifest(path) {
    if (!baseManifests.has(path)) {
      baseManifests.set(
        path,
        await readJsonFileAtRef(api, { owner, repo, path, ref: mergeBaseSha }),
      );
    }
    return baseManifests.get(path);
  }
  async function isExistingDependency(name, version) {
    const source = registryDependencySource(version);
    const workspaceRange =
      typeof version === "string" ? /^workspace:(.*)$/u.exec(version)?.[1] : undefined;
    const workspace =
      workspaceRange !== undefined &&
      (workspaceRange === "^" || workspaceRange === "~" || validRange(workspaceRange) !== null);
    if (source === null && !workspace) {
      return false;
    }
    const matches = (manifest) =>
      dependencyDeclarationFields.some((field) =>
        workspace
          ? manifest?.[field]?.[name] === version
          : registryDependencySource(manifest?.[field]?.[name]) === source,
      );
    if ([...baseManifests.values()].some(matches)) {
      return true;
    }
    if (!importers) {
      const contents = await readBase64FileAtRef(api, {
        owner,
        repo,
        path: "pnpm-lock.yaml",
        ref: mergeBaseSha,
      });
      try {
        const { dependencies } = pnpmLockfileDocuments(
          Buffer.from(contents ?? "", "base64").toString("utf8"),
        );
        importers = parseYamlMapping(dependencies)?.importers ?? {};
      } catch {
        importers = {};
      }
    }
    for (const [importer, dependencies] of Object.entries(importers)) {
      const path = importer === "." ? "package.json" : `${importer}/package.json`;
      if (
        !isDependencyManifest(path) ||
        !dependencyDeclarationFields.some((field) => dependencies?.[field]?.[name])
      ) {
        continue;
      }
      if (matches(await readBaseManifest(path))) {
        return true;
      }
    }
    return false;
  }
  for (const file of files) {
    const basePath = file.previous_filename ?? file.filename;
    const headPath = file.filename;
    if (!isDependencyManifest(basePath) && !isDependencyManifest(headPath)) {
      continue;
    }
    if (!mergeBaseSha) {
      mergeBaseSha = await readDependencyMergeBase(api, { owner, repo, pullRequest });
    }
    const baseManifest = isDependencyManifest(basePath) ? await readBaseManifest(basePath) : null;
    const headManifest = isDependencyManifest(headPath)
      ? await readJsonFileAtRef(api, { owner, repo, path: headPath, ref: pullRequest.head?.sha })
      : null;
    const fields = dependencyFieldChanges(baseManifest, headManifest);
    if (fields.length > 0 || basePath !== headPath) {
      changes.push({
        path: headPath,
        fields,
        maintainerUpdateOnly:
          basePath === headPath &&
          (await isMaintainerUpdateOnly(
            headPath,
            baseManifest,
            headManifest,
            fields,
            isExistingDependency,
          )),
        ...(basePath !== headPath ? { previousPath: basePath } : {}),
      });
    }
  }
  return changes;
}

export async function collectDependencyWorkspaceChanges(api, { owner, repo, pullRequest, files }) {
  const workspacePath = "pnpm-workspace.yaml";
  if (
    !files.some(
      (file) =>
        file.filename === workspacePath && file.status === "modified" && !file.previous_filename,
    )
  ) {
    return null;
  }
  const mergeBase = await readDependencyMergeBase(api, { owner, repo, pullRequest });
  const workspaces = await Promise.all(
    [mergeBase, pullRequest.head?.sha].map(async (ref) => {
      const text = decodeContentFile(
        await readContentFileMetadataAtRef(api, { owner, repo, path: workspacePath, ref }),
      );
      return parseYamlMapping(text);
    }),
  );
  if (workspaces.some((value) => !value || typeof value !== "object" || Array.isArray(value))) {
    return null;
  }
  const [base, head] = workspaces;
  const {
    patchedDependencies: basePatches = {},
    overrides: baseOverrides = {},
    ...basePolicy
  } = base;
  const {
    patchedDependencies: headPatches = {},
    overrides: headOverrides = {},
    ...headPolicy
  } = head;
  if (
    !isDeepStrictEqual(basePolicy, headPolicy) ||
    !(await isDependencyUpdateOrRemoval(baseOverrides, headOverrides)) ||
    Object.keys(baseOverrides).length !== Object.keys(headOverrides).length ||
    [basePatches, headPatches].some(
      (value) => !value || typeof value !== "object" || Array.isArray(value),
    ) ||
    Object.entries(basePatches).some(
      ([, path]) =>
        typeof path !== "string" || !path.startsWith("patches/") || !path.endsWith(".patch"),
    ) ||
    Object.entries(headPatches).some(
      ([name, path]) => !Object.hasOwn(basePatches, name) || basePatches[name] !== path,
    )
  ) {
    return null;
  }
  const removed = Object.entries(basePatches)
    .filter(([name]) => !Object.hasOwn(headPatches, name))
    .map(([specifier, path]) => ({ specifier, path }));
  const removedPaths = new Set(removed.map(({ path }) => path));
  const retainedPaths = new Set(Object.values(headPatches));
  if (
    files.some(
      (file) =>
        [file.filename, file.previous_filename].some((path) => path?.startsWith("patches/")) &&
        (file.status !== "removed" ||
          file.previous_filename ||
          !removedPaths.has(file.filename) ||
          retainedPaths.has(file.filename)),
    )
  ) {
    return null;
  }
  return removed.length > 0 || !isDeepStrictEqual(baseOverrides, headOverrides)
    ? { patchRemovals: removed }
    : null;
}
