import { isUtf8 } from "node:buffer";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { Value } from "typebox/value";
import {
  SKILL_LIBRARY_MAX_BUNDLE_BYTES,
  SKILL_LIBRARY_MAX_FILE_BYTES,
  type SkillLibraryFile,
} from "../../../packages/gateway-protocol/src/schema/skill-library.js";
import {
  SkillResourceDeliverySchema,
  SKILL_RESOURCE_MAX_SKILLS,
  type SkillResourceDelivery,
} from "../../../packages/gateway-protocol/src/schema/skill-resources.js";
import { canonicalizePath } from "../../agents/utils/paths.js";
import {
  getAgentWorkspaceAccess,
  WorkspaceAccessUnavailableError,
} from "../../agents/workspace-access.js";
import { sha256Hex } from "../../infra/crypto-digest.js";
import { isMissingPathError, readErrorCause } from "../../infra/errors.js";
import { acquireFileLock } from "../../infra/file-lock.js";
import { FsSafeError, root } from "../../infra/fs-safe.js";
import { removeTemporaryArtifacts } from "../../infra/temp-artifact-cleanup.js";
import { resolvePreferredOpenClawTmpDir } from "../../infra/tmp-openclaw-dir.js";
import { createSubsystemLogger } from "../../logging/subsystem.js";
import { truncateUtf16WithEllipsis } from "../../shared/text-truncate.js";
import {
  copyExplicitSkillSelectionFileHost,
  resolveExplicitSkillSelectionFileHost,
} from "../discovery/skill-command-provenance.js";
import { normalizeSkillIndexName } from "../discovery/skill-index.js";
import {
  prepareSkillBundle,
  readSkillBundleTree,
  readSkillLibraryManifestTree,
  SkillTreeDirectoryError,
} from "../library/bundle.js";
import { skillLibraryRevisionDir } from "../library/paths.js";
import { readSkillLibrarySelectionManifests } from "../library/selection-read.js";
import {
  captureSkillLibraryPreparation,
  prepareSkillLibrarySelection,
} from "../library/selection.js";
import { CLAWHUB_SKILL_ARCHIVE_ROOT_MARKERS } from "../lifecycle/clawhub-store.js";
import { loadSingleSkillDirectory } from "../loading/local-loader.js";
import { createSyntheticSourceInfo, type Skill } from "../loading/skill-contract.js";
import { readSkillSourceInstall } from "../loading/skill-entry-metadata.js";
import { shouldSyncSkillPath } from "../loading/skill-paths.js";
import { mapSkillsPromptCatalog } from "../loading/skill-prompt-catalog.js";
import { formatSkillsForPromptBounded } from "../loading/skill-prompt-limits.js";
import { recordSkillFileHost, resolveSkillFileHost } from "../skill-file-host.js";
import { SkillLibraryError } from "../skill-library-error.js";
import type { ExplicitSkillSelection, SkillSnapshot, SkillResourceSourceReader } from "../types.js";
import {
  resolveSkillReadPath,
  rewriteSkillInstructionReference,
} from "../workspace-skill-read-path.js";
import {
  allowsShippedSkillHardlinks,
  isStandaloneSkill,
  openSkillReadRoot,
  prepareSkillReadRoot,
  resolveAdmittedSkillInstructionPath,
} from "./resource-root.js";
import { prepareSkillReadIndex, resolveSkillResourceCandidates } from "./skill-read-index.js";

const log = createSubsystemLogger("skills/resources");

function contextualizeSkillResourceError(skill: { name: string; baseDir: string }, error: unknown) {
  const detail = error instanceof Error ? error.message : String(error);
  const message =
    `Failed to prepare skill resources: skill=${JSON.stringify(skill.name)} ` +
    `root=${JSON.stringify(skill.baseDir)} error=${detail}`;
  if (error instanceof SkillLibraryError) {
    return new SkillLibraryError(error.code, message, error.currentRevision, { cause: error });
  }
  return new SkillLibraryError("INVALID_BUNDLE", message, undefined, { cause: error });
}

function isMissingDiscoveredSkillRoot(
  error: unknown,
  hasAdmittedRoot: boolean,
): error is SkillTreeDirectoryError {
  return (
    error instanceof SkillTreeDirectoryError &&
    path.resolve(error.failedPath) === path.resolve(error.rootPath) &&
    (isMissingPathError(error.cause) ||
      (hasAdmittedRoot && isMissingPathError(readErrorCause(error.cause))))
  );
}

export async function resolveExplicitSkillResource(
  selection: ExplicitSkillSelection,
): Promise<Skill | null> {
  const skillDir = path.dirname(selection.path);
  const rootRealPath = await fs.realpath(skillDir);
  const fileName = path.basename(selection.path);
  const source = "openclaw-resources";
  const skill = loadSingleSkillDirectory({
    skillDir,
    rootRealPath,
    fileName,
    fallbackName: selection.name,
    source,
    maxBytes: SKILL_LIBRARY_MAX_FILE_BYTES,
    rejectHardlinks: !allowsShippedSkillHardlinks({ source }, rootRealPath),
  })?.skill;
  return skill ? { ...skill, name: readSkillSourceInstall(skillDir)?.name ?? skill.name } : null;
}

export async function readSkillResourceFiles(
  skill: Skill,
  options: {
    allowMissingRoot: boolean;
    assertFileAccess?: (requestedPath: string, canonicalPath: string) => void;
  },
): Promise<SkillLibraryFile[] | null> {
  const fileName = path.basename(skill.filePath);
  try {
    if (isStandaloneSkill(skill)) {
      if (!shouldSyncSkillPath(skill.filePath)) {
        return [];
      }
      const owner = await (
        skill.resourceRootIdentity !== undefined
          ? openSkillReadRoot(prepareSkillReadRoot(skill.baseDir, skill.resourceRootIdentity))
          : root(skill.baseDir)
      ).catch((error: unknown) => {
        throw new SkillTreeDirectoryError(skill.baseDir, skill.baseDir, error);
      });
      const read = await owner.read(fileName, {
        symlinks: "reject",
        hardlinks: allowsShippedSkillHardlinks(skill, owner.rootReal) ? "allow" : "reject",
        maxBytes: SKILL_LIBRARY_MAX_FILE_BYTES,
      });
      options.assertFileAccess?.(skill.filePath, read.realPath);
      return [
        {
          path: fileName,
          content: read.buffer.toString("base64"),
          encoding: "base64",
          executable: (read.stat.mode & 0o111) !== 0,
        },
      ];
    }
    return await readSkillBundleTree(skill.baseDir, shouldSyncSkillPath, {
      symlinks: "follow-within-root",
      allowHardlinks: (rootRealPath) => allowsShippedSkillHardlinks(skill, rootRealPath),
      assertFileAccess: options.assertFileAccess,
    });
  } catch (error) {
    if (isStandaloneSkill(skill) && error instanceof FsSafeError && error.code === "too-large") {
      if (options.allowMissingRoot) {
        log.warn("Skipping optional skill instructions that exceed the worker file limit.", {
          skill: skill.name,
          path: skill.filePath,
          maxBytes: SKILL_LIBRARY_MAX_FILE_BYTES,
        });
        return null;
      }
      throw new SkillLibraryError(
        "INVALID_BUNDLE",
        "Skill instructions exceed the 1 MiB worker file limit. Reduce the instruction file to 1 MiB or less and retry.",
        undefined,
        { cause: error },
      );
    }
    const missingPath = isMissingDiscoveredSkillRoot(
      error,
      isStandaloneSkill(skill) && skill.resourceRootIdentity !== undefined,
    )
      ? error.failedPath
      : isStandaloneSkill(skill) && isMissingPathError(error)
        ? skill.filePath
        : undefined;
    if (options.allowMissingRoot && missingPath) {
      log.warn("Skipping stale discovered skill during worker resource preparation.", {
        skill: skill.name,
        root: skill.baseDir,
        failedPath: missingPath,
        error: error instanceof Error ? error.message : String(error),
      });
      return null;
    }
    throw error;
  }
}

const localSkillResourceReader: SkillResourceSourceReader = {
  readInstructions: (filePath, options) => fs.readFile(filePath, { ...options, encoding: "utf8" }),
  resolveExplicitSkill: resolveExplicitSkillResource,
  readSkillFiles: readSkillResourceFiles,
};

function matchesExplicitSelection(skill: Skill, selection: ExplicitSkillSelection): boolean {
  const selectionHost = resolveExplicitSkillSelectionFileHost(selection);
  return (
    (skill.filePath === selection.path ||
      resolveAdmittedSkillInstructionPath(skill) === selection.path) &&
    (selectionHost === undefined || resolveSkillFileHost(skill) === selectionHost)
  );
}

export async function prepareSkillResourceDelivery(
  inputSnapshot: SkillSnapshot | undefined,
  assertCurrent: () => void,
  inputExplicitSelections: readonly ExplicitSkillSelection[] = [],
  workspaceDir?: string,
  onDeliveredSkill?: (skill: Skill) => void,
): Promise<SkillResourceDelivery | undefined> {
  if (!inputSnapshot) {
    return undefined;
  }
  assertCurrent();
  if (
    !inputSnapshot.resolvedSkills?.length &&
    !inputSnapshot.discoverySkills?.length &&
    !inputSnapshot.librarySelections?.length &&
    !inputExplicitSelections.length
  ) {
    return undefined;
  }
  const library = captureSkillLibraryPreparation(
    inputSnapshot.librarySelections ?? [],
    assertCurrent,
  );
  const snapshot = {
    ...inputSnapshot,
    librarySelections: library.librarySelections,
    skills: inputSnapshot.skills.map((skill) => ({ ...skill })),
    resolvedSkills: inputSnapshot.resolvedSkills?.map((skill) => ({ ...skill })),
    skillRoots: inputSnapshot.skillRoots && { ...inputSnapshot.skillRoots },
  };
  const explicitSelections = inputExplicitSelections.map((selection) =>
    copyExplicitSkillSelectionFileHost(selection, { ...selection }),
  );
  let sourceReader: SkillResourceSourceReader | undefined;
  const getSourceReader = (skill?: Skill) => {
    if (skill && resolveSkillFileHost(skill) === "gateway") {
      return localSkillResourceReader;
    }
    if (!sourceReader) {
      const sourceWorkspace = snapshot.skillRoots?.agentWorkspaceDir ?? workspaceDir;
      const access = sourceWorkspace
        ? getAgentWorkspaceAccess(sourceWorkspace, "loadSkills")
        : undefined;
      if (access?.loadSkills && !access.skillResources) {
        throw new WorkspaceAccessUnavailableError(
          "Remote workspace skill resources are unavailable",
        );
      }
      sourceReader =
        (access?.loadSkills ? access.skillResources : undefined) ?? localSkillResourceReader;
    }
    return sourceReader;
  };
  const skills: SkillResourceDelivery["skills"] = [];
  let total = 0;
  const libraryOptions = { env: library.libraryContext?.environment };
  const libraryEntries = library.libraryContext
    ? await prepareSkillLibrarySelection(
        snapshot.librarySelections ?? [],
        libraryOptions,
        library.assertCurrent,
      )
    : [];
  library.assertCurrent();
  const candidates = resolveSkillResourceCandidates(snapshot, libraryEntries);
  for (const selected of explicitSelections) {
    if (
      selected.path.startsWith("node://") ||
      candidates.some((skill) => matchesExplicitSelection(skill, selected))
    ) {
      continue;
    }
    const pathSyntax =
      !selected.path.startsWith("/") && path.win32.isAbsolute(selected.path)
        ? path.win32
        : path.posix;
    const skillDir = pathSyntax.dirname(selected.path);
    const selectedFileHost = resolveExplicitSkillSelectionFileHost(selected);
    const catalogSources = snapshot.skills.flatMap((entry) => {
      const sourcePath = entry.gatewayFilePath ?? entry.source?.filePath;
      return sourcePath !== undefined &&
        (entry.source === undefined ||
          entry.source.fileHost === selectedFileHost ||
          (entry.source.fileHost === "gateway" &&
            selectedFileHost === undefined &&
            entry.gatewayFilePath !== undefined)) &&
        (selectedFileHost === "workspace"
          ? entry.gatewayFilePath === undefined
          : selectedFileHost !== "gateway" || entry.gatewayFilePath !== undefined)
        ? [{ entry, sourcePath }]
        : [];
    });
    const preparedCatalog = (
      catalogSources.find((source) => source.sourcePath === selected.path) ??
      (selectedFileHost !== "workspace"
        ? catalogSources.find((source) => canonicalizePath(source.sourcePath) === selected.path)
        : undefined)
    )?.entry;
    let fileHost =
      selectedFileHost ??
      (preparedCatalog ? (preparedCatalog.source?.fileHost ?? "gateway") : undefined);
    if (!fileHost) {
      const sourceWorkspace = snapshot.skillRoots?.agentWorkspaceDir ?? workspaceDir;
      const hasRemoteWorkspace = sourceWorkspace
        ? Boolean(getAgentWorkspaceAccess(sourceWorkspace, "loadSkills")?.loadSkills)
        : false;
      fileHost = hasRemoteWorkspace ? "workspace" : "gateway";
    }
    const catalogCandidates = preparedCatalog
      ? [preparedCatalog]
      : snapshot.skills.filter(
          (skill) =>
            skill.source === undefined &&
            (fileHost === "gateway"
              ? skill.gatewayFilePath === selected.path ||
                (selectedFileHost === undefined && skill.gatewayFilePath === undefined)
              : skill.gatewayFilePath === undefined),
        );
    const namingPath =
      preparedCatalog?.source?.filePath ?? preparedCatalog?.gatewayFilePath ?? selected.path;
    const fileName = pathSyntax.basename(namingPath);
    const directoryMarker = CLAWHUB_SKILL_ARCHIVE_ROOT_MARKERS.some(
      (marker) => marker === fileName,
    );
    const readSelection = copyExplicitSkillSelectionFileHost(selected, {
      ...selected,
      name:
        preparedCatalog?.source?.resourceScope !== "file" && directoryMarker
          ? pathSyntax.basename(pathSyntax.dirname(namingPath)).trim()
          : pathSyntax.basename(fileName, pathSyntax.extname(fileName)),
    });
    let loaded: Skill | null = null;
    try {
      if (catalogCandidates.length > 0) {
        loaded = await (
          fileHost === "gateway" ? localSkillResourceReader : getSourceReader()
        ).resolveExplicitSkill(readSelection);
        if (loaded) {
          loaded = recordSkillFileHost({ ...loaded }, fileHost);
        }
      }
    } catch (error) {
      throw contextualizeSkillResourceError({ name: selected.name, baseDir: skillDir }, error);
    }
    library.assertCurrent();
    const admitted = catalogCandidates.find((skill) => skill.name === loaded?.name);
    if (
      !loaded ||
      loaded.filePath !== selected.path ||
      !admitted ||
      candidates.some((skill) => skill.name === loaded.name)
    ) {
      const error = new Error(
        `Explicit skill no longer matches the prepared catalog: skill=${JSON.stringify(selected.name)} ` +
          `root=${JSON.stringify(skillDir)} path=${JSON.stringify(selected.path)}. ` +
          "Refresh skill selection and retry.",
      );
      throw catalogCandidates.length === 0
        ? contextualizeSkillResourceError({ name: selected.name, baseDir: skillDir }, error)
        : error;
    }
    loaded.resourceScope =
      admitted.source === undefined && !directoryMarker ? "file" : admitted.source?.resourceScope;
    candidates.push(loaded);
  }
  const pins = [
    ...new Set(
      candidates.flatMap((skill) => {
        const pin =
          !skill.filePath.startsWith("node://") &&
          snapshot.librarySelections?.find((selection) => selection.name === skill.name);
        return pin ? [pin] : [];
      }),
    ),
  ];
  const required: Skill[] = [];
  const discovery: Skill[] = [];
  for (const skill of candidates) {
    if (!skill.filePath.startsWith("node://")) {
      const selected =
        snapshot.resolvedSkills?.some((entry) => entry.filePath === skill.filePath) ||
        explicitSelections.some((selection) => matchesExplicitSelection(skill, selection)) ||
        pins.some((selection) => selection.name === skill.name);
      (selected ? required : discovery).push(skill);
    }
  }
  const deliveredCandidates = [...required, ...discovery];
  const deliverySlots = Math.max(SKILL_RESOURCE_MAX_SKILLS, required.length);
  let manifests: Awaited<ReturnType<typeof readSkillLibrarySelectionManifests>>;
  for (const [index, skill] of deliveredCandidates.entries()) {
    if (skills.length === deliverySlots) {
      break;
    }
    const pin = snapshot.librarySelections?.find((selection) => selection.name === skill.name);
    const explicitlySelected = explicitSelections.some((selection) =>
      matchesExplicitSelection(skill, selection),
    );
    let files: SkillLibraryFile[] | null;
    try {
      if (pin) {
        library.assertCurrent();
        if (!manifests) {
          manifests = await readSkillLibrarySelectionManifests(pins, libraryOptions);
          library.assertCurrent();
        }
        const manifest = manifests?.[pins.indexOf(pin)];
        if (!manifest) {
          throw new SkillLibraryError("NOT_FOUND", "Selected skill revision is unavailable.");
        }
        files = await readSkillLibraryManifestTree(
          skillLibraryRevisionDir(pin.skillId, pin.revision, library.libraryContext?.environment),
          manifest.files_json,
          pin.revision,
        );
      } else {
        files = await getSourceReader(skill).readSkillFiles(skill, {
          allowMissingRoot: !explicitlySelected,
        });
      }
    } catch (error) {
      throw contextualizeSkillResourceError(skill, error);
    }
    library.assertCurrent();
    if (files === null) {
      if (explicitlySelected) {
        throw contextualizeSkillResourceError(
          skill,
          new Error("Explicit skill root is unavailable"),
        );
      }
      continue;
    }
    const marker = path.win32.basename(skill.filePath);
    if (marker !== "SKILL.md" || !files.some((file) => file.path === "SKILL.md")) {
      const normalized: SkillLibraryFile[] = [];
      for (const file of files) {
        if (file.path === "SKILL.md") {
          continue;
        }
        normalized.push(
          (marker === "SKILL.md" ? file.path.toLowerCase() === "skill.md" : file.path === marker)
            ? { ...file, path: "SKILL.md" }
            : file,
        );
      }
      files = normalized;
    }
    let bundle: ReturnType<typeof prepareSkillBundle>;
    try {
      bundle = prepareSkillBundle(files);
    } catch (error) {
      throw contextualizeSkillResourceError(skill, error);
    }
    let bundleBytes = bundle.files.reduce((sum, file) => sum + file.sizeBytes, 0);
    const remaining =
      SKILL_LIBRARY_MAX_BUNDLE_BYTES -
      total -
      Math.min(deliveredCandidates.length - index - 1, deliverySlots - skills.length - 1) * 1024;
    if (bundleBytes > remaining) {
      const instructions = bundle.files.find((file) => file.path === "SKILL.md")!;
      const note =
        "\n\n## Worker resource delivery\n\nSupporting files were omitted to keep this turn within the 8 MiB worker delivery limit. " +
        "Do not run commands that depend on missing files. Continue with available tools; if a missing resource is needed, explain which one and ask for that resource or a narrower skill selection.\n";
      const keepInstructions =
        instructions.sizeBytes + Buffer.byteLength(note) <=
        Math.min(remaining, SKILL_LIBRARY_MAX_FILE_BYTES);
      const content = keepInstructions
        ? instructions.bytes.toString("utf8") + note
        : "# Skill unavailable in this worker turn\n\nThe complete instructions could not fit and were not delivered." +
          note;
      const largest = bundle.files.reduce((a, b) => (a.sizeBytes >= b.sizeBytes ? a : b));
      log.warn("Skill resource delivery reduced to fit the worker limit.", {
        skill: skill.name,
        root: skill.baseDir,
        bundleBytes,
        remainingBytes: remaining,
        omittedFiles: bundle.files.length - (keepInstructions ? 1 : 0),
        largestFile: largest.path,
        largestFileBytes: largest.sizeBytes,
      });
      files = [{ path: "SKILL.md", content, encoding: "utf8" }];
      bundle = prepareSkillBundle(files);
      bundleBytes = bundle.files[0]!.sizeBytes;
    }
    total += bundleBytes;
    const sourcePath =
      resolveSkillFileHost(skill) === "workspace" &&
      candidates.some(
        (candidate) =>
          candidate !== skill &&
          candidate.filePath === skill.filePath &&
          resolveSkillFileHost(candidate) === "gateway",
      )
        ? resolveSkillReadPath(skill)
        : skill.filePath;
    skills.push({
      name: skill.name,
      sourcePath,
      modelVisible:
        (snapshot.resolvedSkills?.some((selected) => selected.filePath === skill.filePath) ??
          false) ||
        explicitlySelected,
      ...(skill.displayName ? { displayName: skill.displayName } : {}),
      description: isStandaloneSkill(skill)
        ? truncateUtf16WithEllipsis(skill.description, 1024)
        : skill.description,
      revision: bundle.revision,
      files: bundle.files.map(({ path: filePath, bytes, executable }) => {
        const text = isUtf8(bytes) && !bytes.includes(0) ? bytes.toString("utf8") : undefined;
        const file: SkillLibraryFile =
          text !== undefined &&
          Buffer.byteLength(JSON.stringify(JSON.stringify(text))) <=
            Math.ceil(bytes.length / 3) * 4 + 6
            ? { path: filePath, content: text }
            : { path: filePath, content: bytes.toString("base64"), encoding: "base64" };
        if (executable) {
          file.executable = true;
        }
        return file;
      }),
    });
    onDeliveredSkill?.(skill);
  }
  const delivery = {
    version: 1 as const,
    skills,
  };
  if (!Value.Check(SkillResourceDeliverySchema, delivery)) {
    throw new Error("Selected skill catalog exceeds the worker resource contract.");
  }
  return delivery;
}

export async function materializeSkillResources(
  delivery: SkillResourceDelivery,
  assertCurrent: () => void,
  scope?: {
    sessionId: string;
    workspaceDir: string;
    onPhase?: (phase: "lock-start" | "lock-ready" | "files-start" | "files-ready") => void;
  },
) {
  if (!Value.Check(SkillResourceDeliverySchema, delivery)) {
    throw new Error("Invalid skill resource delivery.");
  }
  const bundles = delivery.skills
    .map((skill) => ({ skill, bundle: prepareSkillBundle(skill.files) }))
    .toSorted((left, right) => {
      const a = JSON.stringify([left.skill.name, left.skill.sourcePath, left.bundle.revision]);
      const b = JSON.stringify([right.skill.name, right.skill.sourcePath, right.bundle.revision]);
      return a < b ? -1 : a > b ? 1 : 0;
    });
  if (
    bundles.some(({ skill, bundle }) => skill.revision !== bundle.revision) ||
    bundles.reduce(
      (sum, { bundle }) => sum + bundle.files.reduce((bytes, file) => bytes + file.sizeBytes, 0),
      0,
    ) > SKILL_LIBRARY_MAX_BUNDLE_BYTES
  ) {
    throw new Error("Skill resource integrity or delivery limit check failed.");
  }
  assertCurrent();
  const directory = scope
    ? path.join(
        resolvePreferredOpenClawTmpDir(),
        `skill-resources-${sha256Hex(JSON.stringify([scope.sessionId, scope.workspaceDir])).slice(0, 16)}`,
      )
    : await fs.mkdtemp(path.join(os.tmpdir(), "openclaw-skill-resources-"));
  scope?.onPhase?.("lock-start");
  const lock = scope
    ? await acquireFileLock(directory, {
        retries: { retries: 0, factor: 1, minTimeout: 0, maxTimeout: 0 },
        stale: 0,
        staleRecovery: "remove-if-definitely-stale",
      })
    : undefined;
  scope?.onPhase?.("lock-ready");
  let cleanupPromise: Promise<void> | undefined;
  const cleanup = () =>
    (cleanupPromise ??= (async () => {
      try {
        await removeTemporaryArtifacts(directory, "Materialized skill");
      } finally {
        await lock?.release();
      }
    })());
  try {
    scope?.onPhase?.("files-start");
    if (scope) {
      assertCurrent();
      await fs.rm(directory, { recursive: true, force: true });
      assertCurrent();
      await fs.mkdir(directory, { mode: 0o700 });
    }
    const pathMappings: [source: string, target: string, name?: string][] = [];
    const resolvedSkills: NonNullable<SkillSnapshot["resolvedSkills"]> = [];
    for (const { skill, bundle } of bundles) {
      const name = normalizeSkillIndexName(skill.name).slice(0, 40) || "skill";
      const baseDir = path.join(
        directory,
        `${name}-${sha256Hex(JSON.stringify([skill.name, skill.sourcePath, bundle.revision])).slice(0, 12)}`,
      );
      for (const file of bundle.files) {
        assertCurrent();
        const target = path.join(baseDir, file.path);
        await fs.mkdir(path.dirname(target), { recursive: true, mode: 0o700 });
        assertCurrent();
        await fs.writeFile(target, file.bytes, {
          mode: file.executable ? 0o500 : 0o400,
          flag: "wx",
        });
      }
      const filePath = path.join(baseDir, "SKILL.md");
      const sourceFileName = path.win32.basename(skill.sourcePath ?? "");
      const exactAgentReferences =
        skill.sourcePath !== undefined &&
        (path.posix.isAbsolute(skill.sourcePath) || path.win32.isAbsolute(skill.sourcePath)) &&
        path.win32.basename(path.win32.dirname(skill.sourcePath)).toLowerCase() === "agents" &&
        path.win32.extname(sourceFileName).toLowerCase() === ".md" &&
        !/^skills?\.md$/i.test(sourceFileName);
      const virtualPath = resolveSkillReadPath(
        { name: skill.name, filePath: skill.sourcePath ?? filePath },
        "workspace",
      );
      for (const source of skill.sourcePath ? [virtualPath, skill.sourcePath] : [virtualPath]) {
        pathMappings.push([source, filePath, skill.name]);
        if (!exactAgentReferences) {
          pathMappings.push([
            source.slice(0, -path.win32.basename(source).length),
            `${baseDir}${path.sep}`,
          ]);
        }
      }
      resolvedSkills.push({
        name: skill.name,
        displayName: skill.displayName,
        description: skill.description,
        contentHash: bundle.revision,
        filePath,
        baseDir,
        source: "openclaw-resources",
        sourceInfo: createSyntheticSourceInfo(filePath, { source: "openclaw-resources", baseDir }),
        disableModelInvocation: skill.modelVisible === false,
      });
    }
    scope?.onPhase?.("files-ready");
    assertCurrent();
    pathMappings.sort((left, right) => Number(Boolean(right[2])) - Number(Boolean(left[2])));
    const rewritePaths = (text: string) =>
      pathMappings.reduce(
        (rewritten, [source, target, name]) =>
          name
            ? rewriteSkillInstructionReference(rewritten, source, target)
            : rewritten.replaceAll(source, target),
        text,
      );
    const snapshot = {
      skills: resolvedSkills.map((skill) => ({ name: skill.name, skillKey: skill.name })),
      resolvedSkills,
      discoverySkills: resolvedSkills.filter((skill) => !skill.disableModelInvocation),
      prompt: formatSkillsForPromptBounded({
        skills: resolvedSkills.filter((skill) => !skill.disableModelInvocation),
        preserveOrder: true,
      }),
    };
    prepareSkillReadIndex(snapshot);
    return {
      directory,
      snapshot,
      rewriteReferences: (text: string) => {
        const mapped = mapSkillsPromptCatalog(
          text,
          (name, location) => {
            const named = pathMappings.filter((mapping) => mapping[2] === name);
            const exact = named.filter(([source]) => source === location);
            const candidates = exact.length ? exact : location.startsWith("~/") ? named : [];
            const targets = [...new Set(candidates.map(([, target]) => target))];
            return targets.length === 1 ? { location: targets[0]! } : undefined;
          },
          rewritePaths,
        );
        if (mapped === undefined && `\n${text}\n`.split("\n<available_skills>\n").length > 2) {
          log.warn(
            "Skill catalog locations not moved: the prompt holds more than one <available_skills> block (a workspace file likely contains a catalog-shaped example). Remove it so skills can be read.",
          );
        }
        return mapped ?? rewritePaths(text);
      },
      cleanup,
    };
  } catch (error) {
    await cleanup();
    throw error;
  }
}
