import crypto from "node:crypto";
import fs from "node:fs/promises";
import path from "node:path";
import { safeFileURLToPath } from "@openclaw/fs-safe/advanced";
import { isInboundPathAllowed } from "@openclaw/media-core/inbound-path-policy";
import { normalizeOptionalString } from "@openclaw/normalization-core/string-coerce";
import { sliceUtf16Safe } from "@openclaw/normalization-core/utf16-slice";
import { resolveSessionAgentId } from "../../agents/agent-scope.js";
import { assertSandboxPath } from "../../agents/sandbox-paths.js";
import { resolveSandboxConfigForAgent } from "../../agents/sandbox/config.js";
import {
  prepareSandboxWorkspaceForSession,
  resolveSandboxContext,
} from "../../agents/sandbox/context.js";
import type { SandboxFsBridge } from "../../agents/sandbox/fs-bridge.types.js";
import { slugifySessionKey } from "../../agents/sandbox/shared.js";
import { resolveEffectiveToolFsWorkspaceOnly } from "../../agents/tool-fs-policy.js";
import { getAgentWorkspaceAccess } from "../../agents/workspace-access.js";
import { runWorkspaceFilesystemOperation } from "../../agents/workspace-filesystem.js";
import { captureWorkspaceFilesystemEvidence } from "../../agents/workspace-state-guard.js";
import type { OpenClawConfig } from "../../config/types.openclaw.js";
import { logVerbose } from "../../globals.js";
import { isAbortError } from "../../infra/abort-signal.js";
import { FsSafeError, openLocalFileSafely, readLocalFileSafely } from "../../infra/fs-safe.js";
import { retryAsync } from "../../infra/retry.js";
import { normalizeScpRemoteHost, normalizeScpRemotePath } from "../../infra/scp-host.js";
import { resolvePreferredOpenClawTmpDir } from "../../infra/tmp-openclaw-dir.js";
import { resolveChannelRemoteInboundAttachmentRoots } from "../../media/channel-inbound-roots.js";
import {
  resolveChannelMediaLimit,
  resolveStagedInputMaxBytes,
} from "../../media/configured-max-bytes.js";
import { buildInboundMediaUriFromPath } from "../../media/inbound-media-path.js";
import { isWorkspaceMediaCandidate, normalizeMediaFacts } from "../../media/media-facts.js";
import { parseInboundMediaUri, resolveInboundMediaReference } from "../../media/media-reference.js";
import {
  STAGED_INPUT_GITIGNORE,
  formatRemoteStagingUnavailable,
  stagedInputDirectory,
  stagedInputFileName,
} from "../../media/staged-inputs.js";
import { allocateHostInputRoot, getMediaDir, saveMediaBuffer } from "../../media/store.js";
import { runCommandWithTimeout } from "../../process/exec.js";
import type { SkillSnapshot } from "../../skills/types.js";
import { CONFIG_DIR } from "../../utils.js";
import { getGroupThreadTurn } from "../group-thread-context.js";
import type { RuntimeMsgContext as MsgContext, TemplateContext } from "../templating.js";

const SCP_STDERR_TAIL_CHARS = 16_384;
const DOWNLOAD_ID = /(^input-|---)[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}(?=(?:\.[^.]*)?$)/iu;

export type StageSandboxMediaResult = {
  staged: ReadonlyMap<number, string>;
  unavailable?: ReadonlyMap<number, string>;
};

const EMPTY_STAGE_RESULT: StageSandboxMediaResult = { staged: new Map() };

type StageSandboxMediaParams = {
  ctx: MsgContext;
  sessionCtx: TemplateContext;
  cfg: OpenClawConfig;
  agentId?: string;
  sessionKey?: string;
  workspaceDir: string;
  skillsSnapshot?: SkillSnapshot;
  preparedWorkspace?: NonNullable<Awaited<ReturnType<typeof prepareSandboxWorkspaceForSession>>>;
  preparedBridge?: SandboxFsBridge;
  requireWorkspaceOnly?: boolean;
  turnSettled?: Promise<void>;
  remoteMediaMode?: "sandbox-or-cache" | "cache";
  abortSignal?: AbortSignal;
  assertCurrent?: () => void;
  awaitSessionDiffBaseline?: () => Promise<void>;
};

function isManagedInboundMedia(fact: { url?: string }): boolean {
  try {
    return Boolean(fact.url && parseInboundMediaUri(fact.url));
  } catch {
    return false;
  }
}

function isManagedInboundPdf(fact: { url?: string; contentType?: string }): boolean {
  const mime = fact.contentType?.trim().toLowerCase();
  return (
    isManagedInboundMedia(fact) &&
    (mime === "application/pdf" ||
      mime?.endsWith("+pdf") === true ||
      path.extname(fact.url!.split(/[?#]/u)[0] ?? "").toLowerCase() === ".pdf")
  );
}

export async function stageSandboxMedia(
  params: StageSandboxMediaParams,
): Promise<StageSandboxMediaResult> {
  try {
    return await stageSandboxMediaIntoWorkspace(params);
  } catch (error) {
    if (isAbortError(error) && !params.abortSignal?.aborted) {
      throw new Error(
        "Attachment workspace preparation was interrupted. Retry the message; if it persists, ask the gateway operator to check the workspace.",
        { cause: error },
      );
    }
    throw error;
  }
}

async function stageSandboxMediaIntoWorkspace(
  params: StageSandboxMediaParams,
): Promise<StageSandboxMediaResult> {
  const { ctx, sessionCtx, cfg, sessionKey, workspaceDir, abortSignal } = params;
  const assertInputCurrent = () => {
    abortSignal?.throwIfAborted();
    params.assertCurrent?.();
  };
  const channel = ctx.Surface ?? ctx.Provider;
  const resolveStagingLimits = () => {
    const stagingMaxBytes = resolveStagedInputMaxBytes(cfg, channel, ctx.AccountId);
    const channelLimit = channel
      ? resolveChannelMediaLimit({ cfg, channel, accountId: ctx.AccountId })
      : undefined;
    return {
      stagingMaxBytes,
      streamedStagingMaxBytes:
        channelLimit && channelLimit.source !== "default"
          ? Math.max(stagingMaxBytes, channelLimit.maxBytes)
          : stagingMaxBytes,
    };
  };
  assertInputCurrent();
  const media = normalizeMediaFacts(ctx.media);
  const pathEntries = media.flatMap((fact, index) =>
    fact.path && isWorkspaceMediaCandidate(fact) ? [{ index, path: fact.path }] : [],
  );
  if (pathEntries.length === 0 || !sessionKey) {
    const missingPaths =
      pathEntries.length === 0 ? media.filter(isWorkspaceMediaCandidate).length : 0;
    if (missingPaths > 0) {
      console.warn(`Staging skipped: ${missingPaths} media fact(s) have no path`);
    }
    return EMPTY_STAGE_RESULT;
  }

  const remoteWorkspace = getAgentWorkspaceAccess(workspaceDir, "prepareTurnAttachments");
  if (remoteWorkspace?.prepareTurnAttachments && !ctx.MediaRemoteHost) {
    return EMPTY_STAGE_RESULT;
  }
  const forceRemoteCache =
    ctx.MediaRemoteHost &&
    (remoteWorkspace?.prepareTurnAttachments || params.remoteMediaMode === "cache");
  await params.awaitSessionDiffBaseline?.();
  assertInputCurrent();
  const sandboxParams = {
    config: cfg,
    agentId: params.agentId,
    sessionKey,
    workspaceDir,
    skillsSnapshot: params.skillsSnapshot,
    abortSignal,
    assertCurrent: assertInputCurrent,
  };
  const agentId =
    params.preparedBridge || forceRemoteCache
      ? undefined
      : resolveSessionAgentId({ sessionKey, config: cfg, agentId: params.agentId });
  const sshSandbox =
    agentId !== undefined && resolveSandboxConfigForAgent(cfg, agentId).backend === "ssh"
      ? await resolveSandboxContext(sandboxParams)
      : null;
  using sandboxLifetime = { [Symbol.dispose]: () => sshSandbox?.[Symbol.dispose]?.() };
  void sandboxLifetime;
  using ownedWorkspace =
    params.preparedWorkspace || forceRemoteCache || sshSandbox
      ? null
      : await prepareSandboxWorkspaceForSession(sandboxParams);
  const preparedWorkspace = params.preparedWorkspace ?? ownedWorkspace;
  const sandbox = sshSandbox ?? preparedWorkspace?.workspace;
  const assertCurrent = () => {
    assertInputCurrent();
    preparedWorkspace?.assertCurrent();
  };
  assertCurrent();
  const remoteBridge = params.preparedBridge ?? sshSandbox?.fsBridge;
  if (sshSandbox && !remoteBridge) {
    throw new Error("SSH sandbox has no filesystem bridge for inbound media staging");
  }

  let hostInputRoot: string | undefined;
  let effectiveWorkspaceDir = sandbox?.workspaceDir;
  if (!sandbox) {
    if (ctx.MediaRemoteHost) {
      effectiveWorkspaceDir = path.join(
        CONFIG_DIR,
        "media",
        "remote-cache",
        slugifySessionKey(sessionKey),
      );
    } else {
      // Native image loading honors the configured root even with full session tool access.
      if (!params.requireWorkspaceOnly && !resolveEffectiveToolFsWorkspaceOnly({ cfg, agentId })) {
        hostInputRoot = allocateHostInputRoot(params.turnSettled);
      }
      effectiveWorkspaceDir = hostInputRoot ?? workspaceDir;
    }
  }
  if (!effectiveWorkspaceDir) {
    console.warn("Inbound media staging skipped: no workspace directory resolved");
    return EMPTY_STAGE_RESULT;
  }

  const messageId =
    normalizeOptionalString(ctx.MessageSidFull) ?? normalizeOptionalString(ctx.MessageSid);
  const groupTurn = getGroupThreadTurn();
  const reuseScope =
    messageId && !remoteBridge && (sandbox || effectiveWorkspaceDir === workspaceDir)
      ? [
          sessionKey,
          ctx.OriginatingChannel ?? channel,
          ctx.AccountId,
          ctx.OriginatingTo ?? ctx.To ?? ctx.From,
          ctx.MessageThreadId,
          ctx.SenderId ?? ctx.From,
          messageId,
          ...(groupTurn && groupTurn.round > 1 ? [groupTurn.messageId] : []),
        ]
      : undefined;
  const inputDirectory = stagedInputDirectory(crypto.randomUUID());
  const staged = new Map<number, string>();
  await using _ = {
    async [Symbol.asyncDispose]() {
      if (hostInputRoot && staged.size === 0) {
        // Cleanup runs after the copy settles, even if its signal was cancelled.
        await runWorkspaceFilesystemOperation({
          kind: "remove-empty-input",
          dir: path.dirname(hostInputRoot),
          directory: path.posix.join(path.basename(hostInputRoot), inputDirectory),
        }).catch(() => {});
      }
    },
  };
  if (!sandbox) {
    assertCurrent();
    await fs.mkdir(effectiveWorkspaceDir, { recursive: true });
  }
  const filesystem = remoteBridge
    ? undefined
    : [await captureWorkspaceFilesystemEvidence(effectiveWorkspaceDir)];
  const remoteAttachmentRoots = ctx.MediaRemoteHost
    ? (resolveChannelRemoteInboundAttachmentRoots({ cfg, ctx }) ?? [])
    : [];

  const usedNames = new Set<string>();
  const unavailable = new Map<number, string>();
  const stagedUrls = new Map<number, string>();
  let stagingReady = false;

  for (const entry of pathEntries) {
    assertCurrent();
    const { stagingMaxBytes, streamedStagingMaxBytes } = resolveStagingLimits();
    const source = await resolveStageableMediaSource(entry.path);
    if (!source) {
      console.warn(`Staging skipped for ${entry.path}: unable to resolve a stageable source`);
      continue;
    }
    const allowed = await isAllowedSourcePath({
      source,
      mediaRemoteHost: ctx.MediaRemoteHost,
      remoteAttachmentRoots,
    });
    if (!allowed) {
      console.warn(`Inbound media staging skipped for ${source}: source path is not allowed`);
      continue;
    }
    const fileName = reuseScope
      ? reusableStagedFileName(source)
      : allocateStagedFileName(source, usedNames);
    const entryDirectory = reuseScope ? stagedInputDirectory(crypto.randomUUID()) : inputDirectory;
    const relativeDest = path.posix.join(entryDirectory, fileName);
    let stagedDest = relativeDest;
    let downloadedMediaUri: string | undefined;
    const stageSource = async (sourcePath: string) => {
      if (!remoteBridge) {
        stagedDest = await runWorkspaceFilesystemOperation(
          {
            kind: "stage-input",
            dir: effectiveWorkspaceDir,
            sourcePath,
            destination: relativeDest,
            prepareDirectory: stagingReady ? undefined : entryDirectory,
            reuseKey: reuseScope && JSON.stringify([...reuseScope, entry.index]),
            maxBytes: streamedStagingMaxBytes,
          },
          { filesystem, assertHost: assertCurrent },
          undefined,
          abortSignal,
        );
        stagingReady = !reuseScope;
        return;
      }
      {
        await using opened = await openLocalFileSafely({ filePath: sourcePath });
        if (opened.stat.size > stagingMaxBytes) {
          throw new FsSafeError(
            "too-large",
            `file exceeds limit of ${stagingMaxBytes} bytes (got ${opened.stat.size})`,
            { details: { sizeBytes: opened.stat.size } },
          );
        }
      }
      const { buffer } = await readLocalFileSafely({
        filePath: sourcePath,
        maxBytes: stagingMaxBytes,
      });
      assertCurrent();
      if (!remoteBridge.createFileExclusive) {
        throw new Error("SSH sandbox filesystem does not support exclusive input staging");
      }
      if (!stagingReady) {
        const created = await remoteBridge.createFileExclusive({
          filePath: `${inputDirectory}/.gitignore`,
          data: STAGED_INPUT_GITIGNORE,
          signal: abortSignal,
        });
        if (created !== "created") {
          throw new Error("Input staging directory is not owned by OpenClaw");
        }
        stagingReady = true;
      }
      assertCurrent();
      const created = await remoteBridge.createFileExclusive({
        filePath: relativeDest,
        data: buffer,
        signal: abortSignal,
      });
      if (created !== "created") {
        throw new Error("Input staging file already exists");
      }
      if (ctx.MediaRemoteHost) {
        const saved = await saveMediaBuffer(
          buffer,
          media[entry.index]?.contentType,
          "inbound",
          stagingMaxBytes,
          path.basename(source),
          undefined,
          { assertCommitAllowed: () => abortSignal?.throwIfAborted() },
        );
        downloadedMediaUri = buildInboundMediaUriFromPath(saved.path);
      }
    };

    try {
      if (ctx.MediaRemoteHost) {
        const safeRemoteHost = normalizeScpRemoteHost(ctx.MediaRemoteHost);
        if (!safeRemoteHost) {
          throw new Error("invalid remote host for SCP");
        }
        const safeRemotePath = normalizeScpRemotePath(source);
        if (!safeRemotePath) {
          throw new Error("invalid remote path for SCP");
        }
        const tmpRoot = resolvePreferredOpenClawTmpDir();
        await fs.mkdir(tmpRoot, { recursive: true });
        const tmpDir = await fs.mkdtemp(path.join(tmpRoot, "stage-sandbox-media-"));
        const tmpPath = path.join(tmpDir, "download");
        try {
          await retryAsync(
            async () => {
              if (abortSignal?.aborted) {
                return;
              }
              const result = await runCommandWithTimeout(
                [
                  "scp",
                  "-o",
                  "BatchMode=yes",
                  "-o",
                  "StrictHostKeyChecking=yes",
                  "--",
                  `${safeRemoteHost}:${safeRemotePath}`,
                  tmpPath,
                ],
                {
                  signal: abortSignal,
                  killProcessTree: true,
                  maxOutputBytes: { stdout: 1, stderr: SCP_STDERR_TAIL_CHARS * 4 },
                },
              );
              if (result.code !== 0) {
                if (
                  result.code === null &&
                  result.termination === "signal" &&
                  abortSignal?.aborted
                ) {
                  return;
                }
                const stderr = sliceUtf16Safe(result.stderr, -SCP_STDERR_TAIL_CHARS).trim();
                throw new Error(`scp failed (${result.code}): ${stderr}`);
              }
            },
            {
              attempts: 3,
              label: "remote inbound media SCP",
              shouldRetry: () => !abortSignal?.aborted,
            },
          );
          assertCurrent();
          await stageSource(tmpPath);
        } finally {
          await fs.rm(tmpDir, { recursive: true, force: true }).catch(() => {});
        }
      } else {
        const copySource = await fs.realpath(source).catch(() => source);
        await stageSource(copySource);
      }
    } catch (err) {
      if (abortSignal?.aborted && err === abortSignal.reason) {
        throw err;
      }
      if (err instanceof FsSafeError && err.code === "too-large") {
        console.warn(`Inbound media staging skipped for ${fileName}: ${err.message}`);
        const sizeBytes = err.details?.sizeBytes;
        if (remoteBridge && typeof sizeBytes === "number") {
          unavailable.set(
            entry.index,
            formatRemoteStagingUnavailable(
              path.basename(media[entry.index]?.fileName?.trim() || source),
              sizeBytes,
              stagingMaxBytes,
            ),
          );
        }
      } else {
        console.warn(`Failed to stage inbound media path ${source}: ${String(err)}`);
      }
      assertCurrent();
      continue;
    }

    const stagedPath = sandbox ? stagedDest : path.join(effectiveWorkspaceDir, stagedDest);
    staged.set(entry.index, stagedPath);
    const originalUrl = media[entry.index]?.url;
    const rewritesUrl = await isUrlAliasForStagedSource({
      url: originalUrl,
      sourcePath: entry.path,
      source,
      mediaRemoteHost: ctx.MediaRemoteHost,
    });
    const inboundUri =
      downloadedMediaUri ??
      (!ctx.MediaRemoteHost && (!originalUrl || rewritesUrl)
        ? buildInboundMediaUriFromPath(source)
        : undefined);
    if (inboundUri || rewritesUrl) {
      stagedUrls.set(entry.index, inboundUri ?? stagedPath);
    }
  }

  assertCurrent();
  if (
    !ctx.MediaRemoteHost &&
    pathEntries.some(
      ({ index }) =>
        isManagedInboundMedia(media[index]!) &&
        !isManagedInboundPdf(media[index]!) &&
        !staged.has(index) &&
        !unavailable.has(index),
    )
  ) {
    throw new Error(
      "Failed to prepare attachments. Retry the message. If the problem persists, ask the gateway operator to check attachment storage.",
    );
  }
  if (unavailable.size > 0) {
    const notes = [...unavailable.values()];
    for (const target of new Set([ctx, sessionCtx])) {
      const existing = target.ChannelPromptContext ?? [];
      target.ChannelPromptContext = [
        ...existing,
        ...notes.filter((note) => !existing.includes(note)),
      ];
    }
  }
  if (staged.size === 0) {
    return { staged, unavailable };
  }

  const nextMedia = [...media];
  for (const [index, stagedPath] of staged) {
    const fact = nextMedia[index];
    if (fact) {
      nextMedia[index] = {
        ...fact,
        path: stagedPath,
        ...(stagedUrls.has(index) ? { url: stagedUrls.get(index) } : {}),
        workspaceDir: effectiveWorkspaceDir,
        staged: true,
      };
    }
  }
  ctx.media = nextMedia;
  if (sessionCtx !== ctx) {
    sessionCtx.media = nextMedia;
  }

  return { staged, unavailable };
}

async function isUrlAliasForStagedSource(params: {
  url?: string;
  sourcePath: string;
  source: string;
  mediaRemoteHost?: string;
}): Promise<boolean> {
  const url = normalizeOptionalString(params.url);
  if (!url) {
    return false;
  }
  if (url === params.sourcePath) {
    return true;
  }
  const sourceAbsolutePath = resolveAbsolutePath(params.sourcePath);
  const urlAbsolutePath = resolveAbsolutePath(url);
  if (
    sourceAbsolutePath &&
    urlAbsolutePath &&
    path.normalize(sourceAbsolutePath) === path.normalize(urlAbsolutePath)
  ) {
    return true;
  }
  if (params.mediaRemoteHost) {
    return false;
  }
  const urlSource = await resolveStageableMediaSource(url);
  if (!urlSource) {
    return false;
  }
  const [sourceIdentity, urlIdentity] = await Promise.all(
    [params.source, urlSource].map((source) =>
      fs.realpath(source).catch(() => path.resolve(source)),
    ),
  );
  return sourceIdentity === urlIdentity;
}

async function resolveStageableMediaSource(value: string): Promise<string | null> {
  const raw = value.trim();
  if (!raw) {
    return null;
  }
  const inboundReference = await resolveInboundMediaReference(raw).catch(() => null);
  return inboundReference?.physicalPath ?? resolveAbsolutePath(raw);
}

function resolveAbsolutePath(value: string): string | null {
  let resolved = value.trim();
  if (!resolved) {
    return null;
  }
  if (/^file:/iu.test(resolved)) {
    try {
      resolved = safeFileURLToPath(resolved);
    } catch {
      return null;
    }
  }
  if (!path.isAbsolute(resolved)) {
    return null;
  }
  return resolved;
}

async function isAllowedSourcePath(params: {
  source: string;
  mediaRemoteHost?: string;
  remoteAttachmentRoots: readonly string[];
}): Promise<boolean> {
  if (params.mediaRemoteHost) {
    if (
      !isInboundPathAllowed({
        filePath: params.source,
        roots: params.remoteAttachmentRoots,
      })
    ) {
      logVerbose(`Blocking remote media staging from disallowed attachment path: ${params.source}`);
      return false;
    }
    return true;
  }
  const inboundReference = await resolveInboundMediaReference(params.source).catch(() => null);
  if (inboundReference) {
    return true;
  }
  const mediaDir = getMediaDir();
  const canonicalMediaDir = await fs.realpath(mediaDir).catch(() => mediaDir);
  if (
    !isInboundPathAllowed({
      filePath: params.source,
      roots: [mediaDir, canonicalMediaDir],
    })
  ) {
    logVerbose(`Blocking attempt to stage media from outside media directory: ${params.source}`);
    return false;
  }
  try {
    const canonicalSource = await fs.realpath(params.source).catch(() => params.source);
    await assertSandboxPath({
      filePath: canonicalSource,
      cwd: canonicalMediaDir,
      root: canonicalMediaDir,
    });
    return true;
  } catch {
    logVerbose(`Blocking attempt to stage media from outside media directory: ${params.source}`);
    return false;
  }
}

function reusableStagedFileName(source: string): string {
  return stagedInputFileName(path.basename(source)).replace(DOWNLOAD_ID, (_, prefix: string) =>
    prefix === "---" ? "" : `${prefix}attachment`,
  );
}

function allocateStagedFileName(source: string, usedNames: Set<string>): string {
  const baseName = stagedInputFileName(path.basename(source));
  const parsed = path.parse(baseName);
  let fileName = baseName;
  let suffix = 1;
  while (usedNames.has(fileName)) {
    fileName = `${parsed.name}-${suffix}${parsed.ext}`;
    suffix += 1;
  }
  usedNames.add(fileName);
  return fileName;
}
