import { isDeepStrictEqual } from "node:util";
import { validRange } from "semver";
import { parseDocument } from "yaml";
import { parseReleaseVersion } from "../lib/release-version.mjs";
import { GitHubDiffDataError } from "./guard-shared.mjs";
import { loadSecurityReviewPolicy } from "./security-review-policy.mjs";

/**
 * @typedef {{ path: string, fields: string[], previousPath?: string, maintainerUpdateOnly?: boolean }} DependencyManifestChange
 */

const dependencyManifestFields = [
  "dependencies",
  "devDependencies",
  "optionalDependencies",
  "peerDependencies",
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

function isDependencyUpdateOrRemoval(base = {}, head = {}) {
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
  return Object.entries(head).every(([name, version]) => {
    if (!Object.hasOwn(base, name)) {
      return false;
    }
    if (base[name] === version) {
      return true;
    }
    const source = registryDependencySource(base[name]);
    return source !== null && source === registryDependencySource(version);
  });
}

function isMaintainerUpdateOnly(path, baseManifest, headManifest, fields) {
  const { isReleaseManifest } = loadSecurityReviewPolicy();
  if (!baseManifest || !headManifest) {
    return false;
  }
  return fields.every((field) => {
    const base = baseManifest[field];
    const head = headManifest[field];
    if (field === "version") {
      return (
        isReleaseManifest(path) &&
        typeof base === "string" &&
        typeof head === "string" &&
        parseReleaseVersion(base) !== null &&
        parseReleaseVersion(head) !== null
      );
    }
    if (
      ["dependencies", "devDependencies", "optionalDependencies", "peerDependencies"].includes(
        field,
      )
    ) {
      return isDependencyUpdateOrRemoval(base, head);
    }
    return false;
  });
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
  for (const file of files) {
    const basePath = file.previous_filename ?? file.filename;
    const headPath = file.filename;
    if (!isDependencyManifest(basePath) && !isDependencyManifest(headPath)) {
      continue;
    }
    if (!mergeBaseSha) {
      mergeBaseSha = await readDependencyMergeBase(api, { owner, repo, pullRequest });
    }
    const baseManifest = isDependencyManifest(basePath)
      ? await readJsonFileAtRef(api, { owner, repo, path: basePath, ref: mergeBaseSha })
      : null;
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
          isMaintainerUpdateOnly(headPath, baseManifest, headManifest, fields),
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
      if (!text) {
        return null;
      }
      const document = parseDocument(text);
      if (document.errors.length > 0 || document.warnings.length > 0) {
        return null;
      }
      try {
        return document.toJS({ maxAliasCount: 0 });
      } catch {
        return null;
      }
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
    !isDependencyUpdateOrRemoval(baseOverrides, headOverrides) ||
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
