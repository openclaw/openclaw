import { createHash } from "node:crypto";
import type {
  WorkboardCard,
  WorkboardSessionsBoardRead,
  WorkboardSessionsBoardView,
} from "@openclaw/workboard-contract";
import { listAgentIds, resolveAgentConfig } from "openclaw/plugin-sdk/agent-runtime";
import { readStringParam } from "openclaw/plugin-sdk/core";
import { formatErrorMessage } from "openclaw/plugin-sdk/error-runtime";
import {
  captureLocalStateMutationGuard,
  ErrorCodes,
  errorShape,
} from "openclaw/plugin-sdk/gateway-runtime";
import { parseStrictPositiveInteger } from "openclaw/plugin-sdk/number-runtime";
import {
  isRecord,
  asRecord,
  normalizeOptionalString,
} from "openclaw/plugin-sdk/string-coerce-runtime";
import { z } from "zod";
import type { OpenClawPluginApi } from "../api.js";
import { draftWorkboardCard, readCardDraftRequest } from "./card-draft.js";
import { redactClaimToken, redactDispatchResult } from "./card-redaction.js";
import {
  dispatchAndStartWorkboardCards,
  resolveWorkboardMaxDispatchStartFailures,
} from "./dispatcher.js";
import {
  authorizeWorkboardFileAccess,
  type WorkboardFileAccessStore,
  type WorkboardFileRoot,
} from "./file-access.js";
import { WORKBOARD_OPERATOR_MOVER } from "./move-wake.js";
import {
  backfillWorkboardReviewLinks,
  linkAddedAttachmentToOpenReview,
  linkReviewRequestOrigin,
  linkCardTextReferencesToOpenReview,
  type OpenReviewGateway,
} from "./openreview-sync.js";
import {
  presentWorkboardBoard,
  presentWorkboardBoards,
  requireReadableSessionReferences,
  requireReadableWakeSession,
  sessionReferenceKeys,
} from "./sessions-board-references.js";
import type { WorkboardSessionsBoardService } from "./sessions-board.js";
import { resolveWorkboardSqliteWorkerModuleUrl } from "./sqlite-store-paths.js";
import type { WorkboardReviewRequestMutationResult } from "./store-inputs.js";
import { registerWorkboardStoreLifecycle } from "./store-lifecycle.js";
import { assertSupportedMetadataKeys } from "./store-metadata-keys.js";
import { WorkboardCardConflictError, WorkboardStore } from "./store.js";
import {
  assertWorkboardWorkspaceMutationAccess,
  canonicalizeWorkboardWorkspaceAccess,
  resolveAgentWorkboardWorkspaceRuntime,
  resolveConfiguredWorkboardWorkspaceAccess,
  resolveWorkboardAgentWorkspace,
  type WorkboardWorkspaceAccess,
  containsWorkboardWorkspaceMutation,
  withWorkboardDecomposeWorkspaceAccess,
  withWorkboardWorkspaceAccess,
  withoutWorkboardWorkspaceAccess,
} from "./workspace-access.js";

type GatewayMethodContext = Parameters<
  Parameters<OpenClawPluginApi["registerGatewayMethod"]>[1]
>[0];

type GatewayRespond = GatewayMethodContext["respond"];

class WorkboardUploadsDisabledError extends Error {
  constructor() {
    super("File and image uploads are disabled by gateway.uploads.enabled");
    this.name = "WorkboardUploadsDisabledError";
  }
}

function respondError(respond: GatewayRespond, error: unknown) {
  if (error instanceof WorkboardUploadsDisabledError) {
    respond(
      false,
      undefined,
      errorShape(ErrorCodes.FORBIDDEN, error.message, { details: { code: "UPLOADS_DISABLED" } }),
    );
    return;
  }
  if (error instanceof WorkboardCardConflictError) {
    respond(false, undefined, {
      code: "workboard_conflict",
      message: error.message,
      details: {
        type: "workboard_card_conflict",
        card: redactClaimToken(error.current),
      },
    });
    return;
  }
  respond(false, undefined, {
    code: "workboard_error",
    message: formatErrorMessage(error),
  });
}

function readExpectedUpdatedAt(params: Record<string, unknown>): number | undefined {
  const value = params.expectedUpdatedAt;
  if (value !== undefined && (typeof value !== "number" || !Number.isFinite(value))) {
    throw new Error("expectedUpdatedAt must be a finite number.");
  }
  return value;
}

function readId(params: Record<string, unknown>): string {
  const value = params.id;
  if (typeof value === "string" && value.trim()) {
    return value.trim();
  }
  throw new Error("id is required.");
}

/**
 * Card id for the review-request methods. Named `cardId` because those params carry an
 * entry `id` of their own, so the flat card-mutation `id` convention cannot be read.
 */
function readCardIdParam(params: Record<string, unknown>): string {
  const value = params.cardId;
  if (typeof value === "string" && value.trim()) {
    return value.trim();
  }
  throw new Error("cardId is required.");
}

function readOptionalPositiveInteger(value: unknown, fieldName: string): number | undefined {
  if (value === undefined) {
    return undefined;
  }
  const parsed = parseStrictPositiveInteger(value);
  if (typeof value !== "number" || parsed === undefined) {
    throw new Error(`${fieldName} must be a positive integer.`);
  }
  return parsed;
}

function readPatch(params: Record<string, unknown>): Record<string, unknown> {
  return isRecord(params.patch) ? params.patch : params;
}

function assertNoCursorAdvance(params: Record<string, unknown>) {
  if (params.advance === true) {
    throw new Error("notification cursor advancement requires workboard.notifications.advance.");
  }
}

function resolveGatewayWorkboardWorkspaceAccess(params: {
  context: GatewayMethodContext["context"];
  client: GatewayMethodContext["client"];
}): WorkboardWorkspaceAccess {
  // In-process plugin dispatch has no remote client and already runs with host
  // authority. Connected write-scope clients stay within configured workspaces.
  if (!params.client) {
    return { unrestricted: true };
  }
  const scopes = Array.isArray(params.client?.connect?.scopes) ? params.client.connect.scopes : [];
  if (scopes.includes("operator.admin")) {
    return { unrestricted: true };
  }
  return resolveConfiguredWorkboardWorkspaceAccess({
    config: params.context.getRuntimeConfig(),
    unrestricted: false,
  });
}

async function resolveGatewayWorkspaceMutationAccess(
  request: GatewayMethodContext,
  value: unknown,
): Promise<WorkboardWorkspaceAccess> {
  const access = await canonicalizeWorkboardWorkspaceAccess(
    resolveGatewayWorkboardWorkspaceAccess(request),
  );
  await assertWorkboardWorkspaceMutationAccess(value, access);
  return access;
}

const READ_SCOPE = "operator.read" as const;
const WRITE_SCOPE = "operator.write" as const;
const cardsListFilterSchema = z.object({
  sessionKey: z.string().trim().min(1).optional(),
  after: z
    .object({
      position: z.number().finite(),
      createdAt: z.number().finite(),
      id: z.string().min(1),
    })
    .optional(),
});
const CLI_OWNER_METHODS = new Set([
  "workboard.cards.list",
  "workboard.cards.create",
  "workboard.cards.update",
  "workboard.cards.move",
  "workboard.cards.dispatch",
  "workboard.cards.dispatchWithOptions",
]);

function sessionsBoardView(input: Record<string, unknown>): WorkboardSessionsBoardView | undefined {
  const unknownParam = Object.keys(input).find(
    (key) => key !== "boardId" && key !== "view" && key !== "sinceRevision" && key !== "after",
  );
  if (unknownParam) {
    throw new Error(`Unknown Sessions board read field: ${unknownParam}.`);
  }
  if (input.view === undefined) {
    return undefined;
  }
  if (!isRecord(input.view)) {
    throw new Error("view must be an object.");
  }
  const view: WorkboardSessionsBoardView = {};
  for (const [key, value] of Object.entries(input.view)) {
    switch (key) {
      case "agentId":
        if (typeof value !== "string" || !value.trim()) {
          throw new Error("view.agentId must be a non-empty string.");
        }
        view.agentId = value.trim();
        break;
      case "involvingMe":
      case "includePeople":
        if (typeof value !== "boolean") {
          throw new Error(`view.${key} must be a boolean.`);
        }
        view[key] = value;
        break;
      case "involvingProfileId":
        if (typeof value !== "string") {
          throw new Error("view.involvingProfileId must be a string.");
        }
        view.involvingProfileId = value;
        break;
      default:
        throw new Error(`Unknown Sessions board view field: ${key}.`);
    }
  }
  return view;
}

function sessionsBoardPage(
  result: WorkboardSessionsBoardRead,
  after?: string,
): WorkboardSessionsBoardRead {
  const previous =
    after === undefined ? -1 : result.sessions.findIndex((session) => session.key === after);
  if (after !== undefined && previous < 0) {
    throw new Error("This Sessions board page has changed. Refresh the board to continue.");
  }
  const start = previous + 1;
  const sessions = result.sessions.slice(start, start + 100);
  return {
    ...result,
    sessions,
    total: result.sessions.length,
    ...(start + sessions.length < result.sessions.length
      ? { nextCursor: sessions.at(-1)!.key }
      : {}),
  };
}

/**
 * Interactive Sessions-board writes wait in the store's mutation queue. Keep
 * the request lifetime and session fences immediately before the SQLite write.
 */
function sessionsBoardCaller(
  context: Pick<
    GatewayMethodContext,
    | "sessionMutationAuthorization"
    | "sessionAccessAuthority"
    | "sessionMutationCommitGuard"
    | "signal"
  >,
) {
  return {
    assertCurrent() {
      context.signal?.throwIfAborted();
      context.sessionAccessAuthority?.assertCurrent();
      context.sessionMutationAuthorization?.assertCurrent();
      context.sessionMutationCommitGuard?.();
    },
  };
}

function redactDiagnosticsRows(result: Awaited<ReturnType<WorkboardStore["diagnostics"]>>) {
  return {
    ...result,
    diagnostics: result.diagnostics.map((row) => ({
      ...row,
      card: redactClaimToken(row.card),
    })),
  };
}

async function redactCardResult(card: Promise<WorkboardCard>) {
  return { card: redactClaimToken(await card) };
}

export function registerWorkboardGatewayMethods(params: {
  api: OpenClawPluginApi;
  store?: WorkboardStore;
  sessionsBoard?: Pick<WorkboardSessionsBoardService, "read" | "update" | "move">;
  /** Path-artifact access; the roots are operator configuration, never card metadata. */
  fileAccess?: {
    store: WorkboardFileAccessStore;
    roots: () => readonly WorkboardFileRoot[];
  };
  /**
   * Whether the automatic OpenReview linking runs. Operator configuration read live, so
   * a config reload applies to the next add without a plugin restart. Default on.
   */
  openReview?: { enabled: () => boolean };
}) {
  const { api } = params;
  const openReview = params.openReview;
  const assertUploadsAllowed = (client: GatewayMethodContext["client"]) => {
    if (
      !client?.internal?.syntheticClient &&
      !client?.internal?.agentRuntimeIdentity &&
      api.runtime.config.current().gateway?.uploads?.enabled === false
    ) {
      throw new WorkboardUploadsDisabledError();
    }
  };
  const store =
    params.store ??
    WorkboardStore.openSqlite(resolveWorkboardSqliteWorkerModuleUrl(api.runtimeSource));
  if (!params.store) {
    registerWorkboardStoreLifecycle(api, store);
  }
  const register = (
    method: string,
    scope: typeof READ_SCOPE | typeof WRITE_SCOPE,
    handler: (request: GatewayMethodContext) => unknown,
  ) => {
    const requestHandler: Parameters<OpenClawPluginApi["registerGatewayMethod"]>[1] = async (
      initialRequest,
    ) => {
      let request = initialRequest;
      let assertOwnerCurrent: (() => void) | undefined;
      if (request.params?.expectedOwnerId !== undefined) {
        try {
          const expectedOwnerId = readStringParam(request.params, "expectedOwnerId", {
            required: true,
          });
          assertOwnerCurrent = captureLocalStateMutationGuard(expectedOwnerId, request);
        } catch (error) {
          request.respond(false, undefined, {
            code: "UNAVAILABLE",
            message: String(error),
            details: { mutationAccepted: false },
          });
          return;
        }
        const { expectedOwnerId: _expectedOwnerId, ...input } = request.params;
        const previousGuard = request.sessionMutationCommitGuard;
        request = {
          ...request,
          params: input,
          sessionMutationCommitGuard: () => {
            previousGuard?.();
            assertOwnerCurrent?.();
          },
        };
      }
      try {
        await store.runOperation(async () => {
          assertOwnerCurrent?.();
          if (method === "workboard.cards.attachments.add") {
            assertUploadsAllowed(request.client);
          }
          request.respond(true, await handler(request));
        });
      } catch (error) {
        respondError(request.respond, error);
      }
    };
    api.registerGatewayMethod(method, requestHandler, { scope });
    if (CLI_OWNER_METHODS.has(method)) {
      api.registerGatewayMethod(
        `${method}.owner`,
        async (request) => {
          if (
            typeof request.params?.expectedOwnerId !== "string" ||
            !request.params.expectedOwnerId.trim()
          ) {
            request.respond(false, undefined, {
              code: "INVALID_REQUEST",
              message: "expectedOwnerId is required",
              details: { mutationAccepted: false },
            });
            return;
          }
          await requestHandler(request);
        },
        { scope },
      );
    }
  };
  const cardMutation = (
    method: string,
    mutate: (id: string, input: Record<string, unknown>) => Promise<WorkboardCard>,
  ) =>
    register(`workboard.cards.${method}`, WRITE_SCOPE, ({ params: input }) =>
      redactCardResult(mutate(readId(input), input)),
    );
  const prepareWorkspaceInput = async (
    request: GatewayMethodContext,
    value: unknown,
    kind: "create" | "patch" | "decompose",
  ) => {
    const input = withoutWorkboardWorkspaceAccess(value);
    const access = await resolveGatewayWorkspaceMutationAccess(request, input);
    return kind === "decompose"
      ? withWorkboardDecomposeWorkspaceAccess(input, access)
      : kind === "create" || containsWorkboardWorkspaceMutation(input)
        ? withWorkboardWorkspaceAccess(input, access)
        : input;
  };
  const dispatchCards = async (
    { params: requestParams, client, context, sessionMutationCommitGuard }: GatewayMethodContext,
    options: { supportsMaxStarts: boolean; directCard?: boolean },
  ) => {
    const cardId = options.directCard ? readId(requestParams) : undefined;
    const { boardId, maxStarts: rawMaxStarts } = asRecord(requestParams);
    if (!options.supportsMaxStarts && rawMaxStarts !== undefined) {
      throw new Error("maxStarts requires workboard.cards.dispatchWithOptions.");
    }
    const maxStarts = options.supportsMaxStarts
      ? readOptionalPositiveInteger(rawMaxStarts, "maxStarts")
      : undefined;
    const provider = options.directCard
      ? normalizeOptionalString(requestParams.provider)
      : undefined;
    const model = options.directCard ? normalizeOptionalString(requestParams.model) : undefined;
    const result = await dispatchAndStartWorkboardCards({
      store,
      subagent: api.runtime.subagent,
      worktrees: api.runtime.worktrees,
      options: {
        ...(cardId ? { cardId, maxStarts: 1 } : {}),
        boardId: typeof boardId === "string" ? boardId : undefined,
        ...(maxStarts !== undefined ? { maxStarts } : {}),
        ...(provider ? { provider } : {}),
        ...(model ? { model } : {}),
        materializeWorktree: true,
        maxStartFailures: resolveWorkboardMaxDispatchStartFailures(api.pluginConfig),
        assertOwnerCurrent: sessionMutationCommitGuard,
        resolveAgentWorkspace: (agentId) =>
          resolveWorkboardAgentWorkspace(context.getRuntimeConfig(), agentId),
        resolveAgentWorkspaceRuntime: (
          agentId,
          sessionKey,
          workspaceDir,
          modelProvider,
          modelId,
        ) => {
          const config = context.getRuntimeConfig();
          return resolveAgentWorkboardWorkspaceRuntime({
            config,
            agentId,
            sessionKey,
            workspaceDir,
            modelProvider,
            modelId,
            prepareSandboxWorkspaceAuthority: api.runtime.sandbox.prepareWorkspaceAuthority,
          });
        },
        workspaceAccess: resolveGatewayWorkboardWorkspaceAccess({ context, client }),
      },
    });
    if (cardId) {
      const started = result.started[0];
      if (!started?.card) {
        const queued = result.skipped.find((entry) => entry.cardId === cardId);
        throw new Error(
          queued
            ? `Card is queued: ${queued.ownerId} already has active Workboard work, and each lane runs one card at a time unless cards opt into parallel slots. Start it again once that slot frees.`
            : (result.startFailures[0]?.error ?? "Workboard card did not start."),
        );
      }
      return { ...started, card: redactClaimToken(started.card) };
    }
    return redactDispatchResult(result);
  };

  register("workboard.cards.list", READ_SCOPE, async ({ params: input }) => {
    const { sessionKey, after } = cardsListFilterSchema.parse(input);
    const result = await store.listCards(input.boardId, sessionKey, after);
    const since = input.sinceRevision;
    const boards = await presentWorkboardBoards(api.runtime.gateway, result.boards);
    // Session grants can change independently of the card-store revision, so the
    // revision also includes a hash of the caller's readable board references.
    const references = boards.some((board) => sessionReferenceKeys(board).length)
      ? createHash("sha256")
          .update(JSON.stringify(boards.map(({ id, sessions }) => [id, sessions?.scope])))
          .digest("base64url")
      : undefined;
    const revision = references ? { ...result.revision, references } : result.revision;
    return after === undefined &&
      isRecord(since) &&
      since.epoch === revision.epoch &&
      since.revision === revision.revision &&
      since.boardId === revision.boardId &&
      since.sessionKey === revision.sessionKey &&
      since.references === references
      ? { unchanged: true, revision }
      : boards === result.boards
        ? result
        : { ...result, boards, revision };
  });
  for (const method of ["create", "captureSession"] as const) {
    register(`workboard.cards.${method}`, WRITE_SCOPE, async (request) => {
      const prepared = await prepareWorkspaceInput(request, request.params, "create");
      assertSupportedMetadataKeys(prepared.metadata);
      await requireReadableWakeSession(api.runtime.gateway, prepared.wakeSessionKey);
      return redactCardResult(
        method === "create"
          ? store.create(prepared, undefined, request.sessionMutationCommitGuard)
          : store.captureSession(prepared),
      );
    });
  }
  // Spends model tokens, so write scope; it only reads the palette and roster and stores nothing.
  register("workboard.cards.draft", WRITE_SCOPE, async ({ params: input, context, signal }) => {
    const { voiceText, boardId } = readCardDraftRequest(input);
    const config = context.getRuntimeConfig();
    return await draftWorkboardCard({
      llm: api.runtime.llm,
      voiceText,
      palette: await store.readClassifications(boardId),
      agents: listAgentIds(config).map((id) => ({
        id,
        name: resolveAgentConfig(config, id)?.name,
      })),
      signal,
    });
  });
  register("workboard.cards.update", WRITE_SCOPE, async (request) => {
    const patch = await prepareWorkspaceInput(request, readPatch(request.params), "patch");
    assertSupportedMetadataKeys(patch.metadata);
    await requireReadableWakeSession(api.runtime.gateway, patch.wakeSessionKey);
    const expectedUpdatedAt = readExpectedUpdatedAt(request.params);
    const card = await store.update(readId(request.params), patch, {
      expectedUpdatedAt,
      mover: WORKBOARD_OPERATOR_MOVER,
    });
    // A notes edit can add or change document references: rescan them after the write.
    if (openReview?.enabled() ?? true) {
      await linkCardTextReferencesToOpenReview({
        store,
        gateway: api.runtime.gateway,
        card,
        cardId: card.id,
        controlUiBasePath: api.config?.gateway?.controlUi?.basePath,
      });
    }
    return redactCardResult(Promise.resolve(card));
  });
  register("workboard.cards.start", WRITE_SCOPE, (request) =>
    dispatchCards(request, { supportsMaxStarts: false, directCard: true }),
  );
  register("workboard.cards.move", WRITE_SCOPE, ({ params: input, sessionMutationCommitGuard }) =>
    redactCardResult(
      store.move(readId(input), input.status, input.position, undefined, {
        expectedUpdatedAt: readExpectedUpdatedAt(input),
        assertOwnerCurrent: sessionMutationCommitGuard,
        labelsRemove: input.labelsRemove,
        mover: WORKBOARD_OPERATOR_MOVER,
      }),
    ),
  );
  register("workboard.cards.delete", WRITE_SCOPE, ({ params: input }) =>
    store.delete(readId(input), { expectedUpdatedAt: readExpectedUpdatedAt(input) }),
  );
  // One reference scan per stored comment: a comment body can name documents, so the
  // automatic OpenReview linking runs over the card's notes and comments after the write
  // (see openreview-sync.ts). The comment write itself never fails for a review problem.
  register("workboard.cards.comment", WRITE_SCOPE, async ({ params: input }) => {
    const card = await store.addComment(readId(input), input);
    if (openReview?.enabled() ?? true) {
      await linkCardTextReferencesToOpenReview({
        store,
        gateway: api.runtime.gateway,
        card,
        cardId: card.id,
        controlUiBasePath: api.config?.gateway?.controlUi?.basePath,
      });
    }
    return redactCardResult(Promise.resolve(card));
  });
  cardMutation("link", (id, input) => store.addLink(id, input));
  register("workboard.cards.linkDependency", WRITE_SCOPE, ({ params: input }) => {
    const { parentId, childId } = input;
    if (typeof parentId !== "string" || typeof childId !== "string") {
      throw new Error("parentId and childId are required.");
    }
    return redactCardResult(store.linkCards(parentId, childId));
  });
  register("workboard.cards.unlinkDependency", WRITE_SCOPE, ({ params: input }) => {
    const { parentId, childId } = input;
    if (typeof parentId !== "string" || typeof childId !== "string") {
      throw new Error("parentId and childId are required.");
    }
    return redactCardResult(store.unlinkCards(parentId, childId));
  });
  cardMutation("proof", (id, input) => store.addProof(id, input));
  cardMutation("artifact", (id, input) => store.addArtifact(id, input));
  const operator = { mover: WORKBOARD_OPERATOR_MOVER };
  register("workboard.cards.claim", WRITE_SCOPE, async ({ params: input }) => {
    const claimed = await store.claim(readId(input), input, operator);
    return { ...claimed, card: redactClaimToken(claimed.card) };
  });
  cardMutation("heartbeat", (id, input) => store.heartbeat(id, input));
  cardMutation("release", (id, input) => store.releaseClaim(id, input, null, operator));
  cardMutation("promote", (id, input) => store.promote(id, input, null, operator));
  cardMutation("reassign", (id, input) => store.reassign(id, input, null, operator));
  cardMutation("reclaim", (id, input) => store.reclaim(id, input, null, operator));
  cardMutation("complete", (id, input) => store.complete(id, input, null, operator));
  cardMutation("block", (id, input) => store.block(id, input, null, operator));
  cardMutation("unblock", (id) => store.unblock(id, undefined, operator));
  register("workboard.cards.bulk", WRITE_SCOPE, async (request) => {
    const input = withoutWorkboardWorkspaceAccess(request.params);
    const patch = await prepareWorkspaceInput(request, readPatch(request.params), "patch");
    await requireReadableWakeSession(api.runtime.gateway, patch.wakeSessionKey);
    const result = await store.bulkUpdate({ ...input, patch });
    return { cards: result.cards.map(redactClaimToken) };
  });
  register("workboard.cards.diagnostics", READ_SCOPE, async () =>
    redactDiagnosticsRows(await store.diagnostics()),
  );
  register("workboard.cards.diagnostics.refresh", WRITE_SCOPE, async () =>
    redactDiagnosticsRows(await store.refreshDiagnostics()),
  );
  register("workboard.cards.dispatch", WRITE_SCOPE, (request) =>
    dispatchCards(request, { supportsMaxStarts: false }),
  );
  register("workboard.cards.dispatchWithOptions", WRITE_SCOPE, (request) =>
    dispatchCards(request, { supportsMaxStarts: true }),
  );
  register("workboard.boards.list", READ_SCOPE, async () => ({
    boards: await presentWorkboardBoards(api.runtime.gateway, (await store.listBoards()).boards),
  }));
  register("workboard.boards.upsert", WRITE_SCOPE, async (request) => {
    await resolveGatewayWorkspaceMutationAccess(request, request.params);
    return {
      board: await presentWorkboardBoard(
        api.runtime.gateway,
        await store.upsertBoard(request.params, (keys) =>
          requireReadableSessionReferences(api.runtime.gateway, keys),
        ),
      ),
    };
  });
  // The label editor's palette write: replaces the whole list; never rewrites card labels.
  register("workboard.boards.classifications", WRITE_SCOPE, async (request) => {
    const boardId = readStringParam(request.params, "boardId", { required: true });
    if (!Array.isArray(request.params?.classifications)) {
      throw new Error("classifications must be an array.");
    }
    return {
      classifications: await store.setClassifications(boardId, request.params.classifications),
    };
  });
  const sessionsBoard = () => {
    if (!params.sessionsBoard) {
      throw new Error("Sessions board service is unavailable.");
    }
    return params.sessionsBoard;
  };
  register("workboard.sessionsBoard.read", READ_SCOPE, async (request) => {
    const after =
      request.params.after === undefined
        ? undefined
        : readStringParam(request.params, "after", { required: true });
    const result = await sessionsBoard().read(
      readStringParam(request.params, "boardId", { required: true }),
      sessionsBoardView(request.params),
      sessionsBoardCaller(request),
    );
    const since = request.params.sinceRevision;
    return after === undefined &&
      isRecord(since) &&
      result.revision &&
      since.epoch === result.revision.epoch &&
      since.revision === result.revision.revision &&
      since.boardId === result.revision.boardId &&
      since.scope === result.revision.scope
      ? { unchanged: true, revision: result.revision }
      : sessionsBoardPage(result, after);
  });
  register("workboard.sessionsBoard.update", WRITE_SCOPE, async (request) => {
    const input = request.params;
    const boardId = readStringParam(input, "boardId", { required: true });
    if (!isRecord(input.patch)) {
      throw new Error("patch must be an object.");
    }
    return {
      board: await sessionsBoard().update(boardId, input.patch, sessionsBoardCaller(request)),
    };
  });
  register("workboard.sessionsBoard.move", WRITE_SCOPE, async (request) => {
    const boardId = readStringParam(request.params, "boardId", { required: true });
    const sessionKey = readStringParam(request.params, "sessionKey", { required: true });
    const columnId = readStringParam(request.params, "columnId", { required: true });
    const { placement, ...result } = await sessionsBoard().move(
      boardId,
      sessionKey,
      columnId,
      sessionsBoardCaller(request),
    );
    const page = sessionsBoardPage(result);
    return placement ? { ...page, placement } : page;
  });
  register("workboard.boards.archive", WRITE_SCOPE, async ({ params: input }) => ({
    board: await presentWorkboardBoard(
      api.runtime.gateway,
      await store.archiveBoard(input.id, input.archived),
    ),
  }));
  register("workboard.boards.delete", WRITE_SCOPE, ({ params: input }) =>
    store.deleteBoard(input.id),
  );
  register("workboard.cards.stats", READ_SCOPE, ({ params: input }) =>
    store.stats({ boardId: input.boardId }),
  );
  register("workboard.cards.runs", READ_SCOPE, async ({ params: input }) => {
    const result = await store.runs(readId(input));
    return { ...result, card: redactClaimToken(result.card) };
  });
  register("workboard.cards.specify", WRITE_SCOPE, async (request) => {
    return redactCardResult(
      store.specify(
        readId(request.params),
        await prepareWorkspaceInput(request, request.params, "patch"),
        null,
        operator,
      ),
    );
  });
  register("workboard.cards.decompose", WRITE_SCOPE, async (request) => {
    const result = await store.decompose(
      readId(request.params),
      await prepareWorkspaceInput(request, request.params, "decompose"),
      null,
      operator,
    );
    return {
      parent: redactClaimToken(result.parent),
      children: result.children.map(redactClaimToken),
    };
  });
  register("workboard.notifications.subscribe", WRITE_SCOPE, async ({ params: input }) => ({
    subscription: await store.subscribeNotifications(input),
  }));
  register("workboard.notifications.list", READ_SCOPE, ({ params: input }) =>
    store.listNotificationSubscriptions(input),
  );
  register("workboard.notifications.delete", WRITE_SCOPE, ({ params: input }) =>
    store.deleteNotificationSubscription(readId(input)),
  );
  register("workboard.notifications.events", READ_SCOPE, ({ params: input }) => {
    assertNoCursorAdvance(input);
    return store.notificationEvents(input);
  });
  register("workboard.notifications.advance", WRITE_SCOPE, ({ params: input }) =>
    store.advanceNotificationEvents(input),
  );
  register("workboard.cards.attachments.list", READ_SCOPE, async ({ params: input }) => {
    const result = await store.listAttachments(readId(input));
    return { ...result, card: redactClaimToken(result.card) };
  });
  register("workboard.cards.attachments.get", READ_SCOPE, async ({ params: input }) => {
    const attachment = await store.getAttachment(readId(input));
    if (!attachment) {
      throw new Error(`attachment not found: ${readId(input)}`);
    }
    return attachment;
  });
  register("workboard.cards.attachments.add", WRITE_SCOPE, async ({ params: input, client }) => {
    const cardId = readId(input);
    const card = await store.addAttachment(cardId, input, undefined, () =>
      assertUploadsAllowed(client),
    );
    // One review attempt per stored attachment: the invisible part (which formats the
    // reviewer can open) is decided by OpenReview's own sniffer, and whatever it
    // decides is recorded on the attachment as a named state. The add call itself
    // never fails for a review problem — the file is already stored. The operator can
    // switch the whole linking off (default on); then the attachment simply keeps no
    // review state and the add behaves as before.
    if (openReview?.enabled() ?? true) {
      await linkAddedAttachmentToOpenReview({
        store,
        gateway: api.runtime.gateway,
        card,
        cardId,
        controlUiBasePath: api.config?.gateway?.controlUi?.basePath,
      });
    }
    return { card: redactClaimToken(card) };
  });
  const fileAccess = params.fileAccess;
  register("workboard.artifacts.fileAccess", READ_SCOPE, async ({ params: input, client }) => {
    if (!fileAccess) {
      return { files: {} };
    }
    // The card owns the paths; the request only names the card.
    const cardId = readStringParam(input, "cardId", { required: true });
    const card = await store.get(cardId);
    if (!card) {
      throw new Error(`card not found: ${cardId}`);
    }
    return {
      files: await authorizeWorkboardFileAccess({
        store: fileAccess.store,
        artifacts: card.metadata?.artifacts ?? [],
        roots: fileAccess.roots(),
        connection: client
          ? { connId: client.connId, connectionSignal: client.connectionSignal }
          : null,
      }),
    };
  });
  register("workboard.cards.attachments.delete", WRITE_SCOPE, ({ params: input }) => {
    const attachmentId = input.attachmentId;
    if (typeof attachmentId !== "string" || !attachmentId.trim()) {
      throw new Error("attachmentId is required.");
    }
    return redactCardResult(store.deleteAttachment(readId(input), attachmentId.trim()));
  });
  cardMutation("workerLog", (id, input) => store.addWorkerLog(id, input));
  cardMutation("protocolViolation", (id, input) => store.recordProtocolViolation(id, input));
  // The review-request family runs behind its own namespace: those params carry an entry
  // `id` of their own, so the flat `workboard.cards.*` reading of `id` cannot apply. The
  // card is `cardId` here, matching the workboard_review_request tools.
  const reviewRequestMutation = (
    method: string,
    mutate: (
      id: string,
      input: Record<string, unknown>,
    ) => Promise<WorkboardReviewRequestMutationResult>,
  ) =>
    register(`workboard.reviewRequests.${method}`, WRITE_SCOPE, async ({ params: input }) => {
      const result = await mutate(readCardIdParam(input), input);
      if (method === "upsert") {
        await linkReviewRequestOrigin(api.runtime.gateway, result.card, result.entry?.documentId);
      }
      return {
        card: redactClaimToken(result.card),
        ...(result.entry ? { entry: result.entry } : {}),
        changed: result.changed,
      };
    });
  reviewRequestMutation("upsert", (id, input) =>
    store.upsertReviewRequest(id, input, undefined, api.config?.gateway?.controlUi?.basePath),
  );
  reviewRequestMutation("resolve", (id, input) => store.resolveReviewRequest(id, input));
  // Operator-invoked backfill over every card's attachments and path artifacts. The
  // run is idempotent and reports created/skipped/error per file; it never changes a
  // card's own status (see openreview-sync.ts).
  register("workboard.reviewRequests.backfill", WRITE_SCOPE, async () => {
    const gateway: OpenReviewGateway | undefined = api.runtime.gateway;
    if (!gateway) {
      throw new Error(
        "The OpenReview backfill needs the Gateway plugin runtime; retry from a running Gateway.",
      );
    }
    const basePath = api.config?.gateway?.controlUi?.basePath;
    return await backfillWorkboardReviewLinks({
      store,
      gateway,
      ...(basePath === undefined ? {} : { controlUiBasePath: basePath }),
    });
  });
  register("workboard.cards.archive", WRITE_SCOPE, ({ params: input }) =>
    redactCardResult(
      store.archive(readId(input), input.archived, {
        expectedUpdatedAt: readExpectedUpdatedAt(input),
      }),
    ),
  );
  register("workboard.cards.export", READ_SCOPE, async () => {
    const exported = await store.exportCards();
    return { ...exported, cards: exported.cards.map(redactClaimToken) };
  });
}
