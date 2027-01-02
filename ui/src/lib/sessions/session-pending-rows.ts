import type { GatewaySessionRow } from "../../api/types.ts";
import type { SessionPatch, SessionPatchOptions } from "./patch.ts";
import {
  normalizeAgentId,
  parseAgentSessionKey,
  resolveUiConversationIdentity,
  type UiSessionDefaultsHost,
} from "./session-key.ts";

export type PendingRowHost = {
  snapshot: () => UiSessionDefaultsHost;
  findRow: (
    matches: (row: GatewaySessionRow, agentId?: string | null) => boolean,
  ) => GatewaySessionRow | undefined;
  redecorateLists: () => void;
  notifyPendingChange: () => void;
};

type PendingRowCopyHost = PendingRowHost & {
  copyRow: (row: GatewaySessionRow, patch: Partial<GatewaySessionRow>) => GatewaySessionRow;
};

export type SessionPinFields = { pinned: boolean; pinnedAt: number | undefined };
type SessionFastModeFields = Pick<GatewaySessionRow, "fastMode" | "effectiveFastMode">;
export const optimisticSessionRowFields = [
  "hiddenFromInvolvingMe",
  "pinned",
  "pinnedAt",
  "unread",
  "snoozedUntil",
  "category",
  "sidebarRoot",
  "sidebarParentKey",
  "sidebarParentHidden",
  "label",
  "icon",
  "color",
  "archived",
  "archivedAt",
  "archivedBy",
  "archiveReason",
  "thinkingLevel",
  "fastMode",
  "cyberAccessProgram",
  "effectiveFastMode",
  "contextWindow",
] as const;
type SessionReadFields = {
  unread: boolean;
  lastReadAt: number | undefined;
  markedUnreadAt: number | undefined;
};
export type SessionArchiveFields = Pick<
  GatewaySessionRow,
  "archivedAt" | "archivedBy" | "archiveReason"
> & { archived: boolean } & Partial<SessionPinFields>;
export type SessionPatchRowFact = {
  key: string;
  agentId: string;
  sessionId: string;
  updatedAt: number | null;
  readCutoff?: number;
  fields:
    | { label: GatewaySessionRow["label"] }
    | { icon: GatewaySessionRow["icon"] }
    | { color: GatewaySessionRow["color"] }
    | { category: GatewaySessionRow["category"] }
    | Pick<GatewaySessionRow, "sidebarRoot" | "sidebarParentKey" | "sidebarParentHidden">
    | { snoozedUntil: GatewaySessionRow["snoozedUntil"] }
    | Pick<GatewaySessionRow, "hiddenFromInvolvingMe">
    | SessionPinFields
    | { pinned: true }
    | SessionReadFields
    | (SessionPinFields & SessionReadFields)
    | SessionArchiveFields
    | Pick<GatewaySessionRow, "fastMode">
    | Pick<GatewaySessionRow, "cyberAccessProgram">
    | Pick<
        GatewaySessionRow,
        | "model"
        | "modelProvider"
        | "modelOverrideSource"
        | "agentRuntime"
        | "runtimeSelectionLocked"
        | "contextWindow"
        | "contextWindows"
        | "thinkingLevel"
        | "thinkingLevels"
      >
    | { boardPresentation: GatewaySessionRow["boardPresentation"] }
    | { boardFace: GatewaySessionRow["boardFace"] };
};
export type PendingRowTarget = Readonly<{
  identity: string;
  key: string;
  agentId: string;
  sessionId: string;
}>;

type PendingRowPresentationTarget = Omit<PendingRowTarget, "sessionId"> & { sessionId?: string };

export function resolvePendingConversation(
  snapshot: UiSessionDefaultsHost,
  key: string,
  agentId?: string | null,
): Omit<PendingRowTarget, "sessionId"> | null {
  const explicitAgentId = agentId?.trim() ? normalizeAgentId(agentId) : undefined;
  const identity = resolveUiConversationIdentity(snapshot, key, explicitAgentId);
  if (identity.agentId && explicitAgentId && identity.agentId !== explicitAgentId) {
    return null;
  }
  const ownerAgentId = identity.agentId ?? explicitAgentId;
  return identity.sessionKey && ownerAgentId
    ? {
        identity: JSON.stringify([identity.sessionKey, ownerAgentId]),
        key: identity.sessionKey,
        agentId: ownerAgentId,
      }
    : null;
}

export function pendingRowIdentity(
  snapshot: UiSessionDefaultsHost,
  row: GatewaySessionRow,
  sourceAgentId?: string | null,
): string | null {
  const ownerAgentId =
    row.agentId?.trim() || parseAgentSessionKey(row.key)?.agentId || sourceAgentId;
  if (!ownerAgentId?.trim()) {
    return null;
  }
  return resolvePendingConversation(snapshot, row.key, ownerAgentId)?.identity ?? null;
}

export function resolvePendingRowTarget(
  host: Pick<PendingRowHost, "findRow">,
  snapshot: UiSessionDefaultsHost,
  conversation: Omit<PendingRowTarget, "sessionId"> | null,
  expectedSessionId?: string,
): PendingRowTarget | null {
  const sessionId = conversation
    ? expectedSessionId !== undefined
      ? expectedSessionId.trim()
      : host
          .findRow(
            (row, sourceAgentId) =>
              pendingRowIdentity(snapshot, row, sourceAgentId) === conversation.identity,
          )
          ?.sessionId?.trim()
    : undefined;
  return conversation && sessionId ? { ...conversation, sessionId } : null;
}

export function capturePendingRowReplacement(
  host: Pick<PendingRowHost, "findRow">,
  snapshot: UiSessionDefaultsHost,
  conversation: Omit<PendingRowTarget, "sessionId"> | null,
  readTarget: () => PendingRowTarget | null,
): () => boolean {
  const readCurrent = () =>
    conversation
      ? host.findRow(
          (row, agentId) => pendingRowIdentity(snapshot, row, agentId) === conversation.identity,
        )
      : undefined;
  const hadRow = Boolean(readCurrent());
  return () => {
    const current = readCurrent();
    const currentId = current?.sessionId?.trim();
    return (hadRow && !current) || Boolean(currentId && currentId !== readTarget()?.sessionId);
  };
}

export function resolvePredecessorRowTarget(
  snapshot: UiSessionDefaultsHost,
  conversation: Omit<PendingRowTarget, "sessionId"> | null,
  current: PendingRowTarget | null,
  options: Pick<SessionPatchOptions, "expectedSessionId" | "predecessorReceipt">,
): PendingRowTarget | null {
  if (!conversation || current || options.expectedSessionId !== undefined) {
    return null;
  }
  const receipt = options.predecessorReceipt?.read();
  const sessionId = receipt?.entry.sessionId?.trim();
  return sessionId &&
    receipt &&
    resolvePendingConversation(snapshot, receipt.key, conversation.agentId)?.identity ===
      conversation.identity
    ? { ...conversation, sessionId }
    : null;
}

export function createOptimisticRowPatches<T>(
  host: PendingRowHost,
  fields: {
    read: (row: GatewaySessionRow | undefined) => T;
    canonical?: (previous: T, next: T) => T;
    write: (row: GatewaySessionRow, next: T) => GatewaySessionRow;
    observe: (previous: T, row: GatewaySessionRow, names: readonly string[]) => T;
  },
) {
  const pending = new Map<
    string,
    {
      token: symbol;
      order: number;
      sessionId: string | undefined;
      hasProjectedRow: boolean;
      isCurrent?: () => boolean;
      previous: T;
      next: T;
      canonical: T;
    }
  >();
  let nextOrder = 0;
  const owns = (target: PendingRowPresentationTarget, token: symbol): boolean => {
    const current = pending.get(target.identity);
    return current?.token === token && current.sessionId === target.sessionId;
  };
  const notify = (hasProjectedRow: boolean) => {
    if (!hasProjectedRow) {
      host.notifyPendingChange();
    } else {
      host.redecorateLists();
    }
  };
  const prepare = (
    nextValue: (row: GatewaySessionRow | undefined) => T,
    isCurrent?: () => boolean,
  ) => {
    const token = Symbol("session-row-patch");
    const order = ++nextOrder;
    return (target: PendingRowPresentationTarget): symbol | null => {
      const snapshot = host.snapshot();
      const row = host.findRow(
        (candidate, sourceAgentId) =>
          candidate.sessionId === target.sessionId &&
          pendingRowIdentity(snapshot, candidate, sourceAgentId) === target.identity,
      );
      const current = pending.get(target.identity);
      if (!row && target.sessionId !== undefined) {
        if (current?.token !== token || current.sessionId !== undefined) {
          return null;
        }
        current.sessionId = target.sessionId;
        return token;
      }
      if (
        current &&
        (current.sessionId === undefined || current.sessionId === target.sessionId) &&
        current.order > order
      ) {
        return null;
      }
      const next = nextValue(row);
      const previous =
        current && current.sessionId === target.sessionId ? current.previous : fields.read(row);
      const hasProjectedRow = target.sessionId !== undefined;
      pending.set(target.identity, {
        token,
        order,
        sessionId: target.sessionId,
        hasProjectedRow,
        isCurrent,
        previous,
        next,
        canonical: fields.canonical ? fields.canonical(previous, next) : next,
      });
      notify(hasProjectedRow);
      return token;
    };
  };
  return {
    prepare,
    owns,
    read(
      identity: string,
    ): { readonly next: T; readonly sessionId: string | undefined } | undefined {
      const current = pending.get(identity);
      return current && current.isCurrent?.() !== false ? current : undefined;
    },
    update(identity: string, nextValue: (current: T) => T): boolean {
      const current = pending.get(identity);
      if (!current || current.isCurrent?.() === false) {
        return false;
      }
      const next = nextValue(current.next);
      if (next === current.next) {
        return false;
      }
      current.next = next;
      return true;
    },
    observe(row: GatewaySessionRow, names: readonly string[], identity: string | null): void {
      const current = identity ? pending.get(identity) : undefined;
      if (!current || current.sessionId !== row.sessionId) {
        return;
      }
      current.canonical = fields.observe(current.canonical, row, names);
      current.previous = fields.observe(current.previous, row, names);
    },
    settle(
      target: PendingRowPresentationTarget,
      token: symbol,
      completed: boolean,
      publishOutcome: boolean,
    ): void {
      const current = pending.get(target.identity);
      if (!current || current.token !== token || current.sessionId !== target.sessionId) {
        return;
      }
      if (!current.hasProjectedRow) {
        pending.delete(target.identity);
      } else if (publishOutcome) {
        current.next = completed ? current.canonical : current.previous;
        current.previous = current.next;
      }
      if (publishOutcome) {
        notify(current.hasProjectedRow);
      }
      if (pending.get(target.identity) === current) {
        pending.delete(target.identity);
      }
    },
    applyRow(row: GatewaySessionRow, identity: string | null): GatewaySessionRow {
      const patch = identity ? pending.get(identity) : undefined;
      if (!patch || patch.sessionId === undefined || row.sessionId !== patch.sessionId) {
        return row;
      }
      patch.hasProjectedRow = true;
      return fields.write(row, patch.next);
    },
    hasPending: (identity?: string) =>
      identity === undefined ? pending.size > 0 : pending.has(identity),
    /** Identity and presented value of every current patch. */
    current: () =>
      [...pending].flatMap(([identity, patch]) =>
        patch.isCurrent?.() === false ? [] : [[identity, patch.next] as const],
      ),
    clear: () => pending.clear(),
  };
}

export function createOptimisticRowField<
  Field extends
    | "hiddenFromInvolvingMe"
    | "label"
    | "icon"
    | "color"
    | "category"
    | "unread"
    | "snoozedUntil"
    | "thinkingLevel"
    | "cyberAccessProgram"
    | "contextWindow",
>(host: PendingRowCopyHost, field: Field) {
  return createOptimisticRowPatches(host, {
    read: (row) => row?.[field],
    write: (row, next) => (row[field] === next ? row : host.copyRow(row, { [field]: next })),
    observe: (previous, row, names) => (names.includes(field) ? row[field] : previous),
  });
}

export function createOptimisticCategoryPatches(host: PendingRowCopyHost) {
  const patches = createOptimisticRowPatches<{
    category: string | undefined;
    pinnedMove: boolean;
  }>(host, {
    read: (row) => ({ category: row?.category, pinnedMove: false }),
    canonical: (_previous, next) => ({ category: next.category, pinnedMove: false }),
    write: (row, next) =>
      row.category === next.category ? row : host.copyRow(row, { category: next.category }),
    observe: (previous, row, names) =>
      names.includes("category") ? { ...previous, category: row.category } : previous,
  });
  return {
    ...patches,
    start(target: PendingRowTarget, category: string | undefined, pinnedMove: boolean) {
      const token = patches.prepare(() => ({ category, pinnedMove }))(target);
      if (token && pinnedMove) {
        host.notifyPendingChange();
      }
      return token;
    },
    settle(
      target: PendingRowPresentationTarget,
      token: symbol,
      completed: boolean,
      publishOutcome: boolean,
    ) {
      const wasPinnedMove =
        patches.owns(target, token) && patches.read(target.identity)?.next.pinnedMove === true;
      patches.settle(target, token, completed, publishOutcome);
      if (wasPinnedMove && publishOutcome) {
        host.notifyPendingChange();
      }
    },
    retirePinnedMove(identity: string) {
      if (
        patches.update(identity, (next) =>
          next.pinnedMove ? { ...next, pinnedMove: false } : next,
        )
      ) {
        host.notifyPendingChange();
      }
    },
    facts: () =>
      patches.current().flatMap(([identity, next]) => {
        if (!next.pinnedMove) {
          return [];
        }
        return [`pin-move\0${identity}\0${patches.read(identity)?.sessionId ?? ""}`];
      }),
  };
}

export function createOptimisticPinPatches(host: PendingRowCopyHost) {
  const patches = createOptimisticRowPatches(host, {
    read: (row): SessionPinFields => ({ pinned: row?.pinned === true, pinnedAt: row?.pinnedAt }),
    write: (row, next) => ((row.pinned === true) === next.pinned ? row : host.copyRow(row, next)),
    observe: (previous, row, names) => ({
      pinned: names.includes("pinned") ? row.pinned === true : previous.pinned,
      pinnedAt: names.includes("pinnedAt") ? row.pinnedAt : previous.pinnedAt,
    }),
  });
  return {
    ...patches,
    start(target: PendingRowTarget, pinned: boolean) {
      return patches.prepare((row) =>
        pinned
          ? { pinned: true, pinnedAt: row?.pinnedAt ?? Date.now() }
          : { pinned: false, pinnedAt: undefined },
      )(target);
    },
  };
}

export function createOptimisticSettingsPatches(host: PendingRowCopyHost) {
  const thinking = createOptimisticRowField(host, "thinkingLevel");
  const accessProgram = createOptimisticRowField(host, "cyberAccessProgram");
  const fastMode = createOptimisticRowPatches(host, {
    read: (row): SessionFastModeFields => ({
      fastMode: row?.fastMode,
      effectiveFastMode: row?.effectiveFastMode,
    }),
    canonical: (previous, next) => ({ ...previous, fastMode: next.fastMode }),
    write: (row, next) =>
      row.fastMode === next.fastMode && row.effectiveFastMode === next.effectiveFastMode
        ? row
        : host.copyRow(row, next),
    observe: (previous, row, names) => ({
      fastMode: names.includes("fastMode") ? row.fastMode : previous.fastMode,
      effectiveFastMode: names.includes("effectiveFastMode")
        ? row.effectiveFastMode
        : previous.effectiveFastMode,
    }),
  });
  const contextWindow = createOptimisticRowField(host, "contextWindow");
  return {
    owners: [thinking, fastMode, contextWindow, accessProgram] as const,
    read(identity: string) {
      const thinkingValue = thinking.read(identity);
      const speedValue = fastMode.read(identity);
      const contextValue = contextWindow.read(identity);
      const accessProgramValue = accessProgram.read(identity);
      return thinkingValue || speedValue || contextValue || accessProgramValue
        ? {
            ...(thinkingValue ? { thinkingLevel: thinkingValue.next } : {}),
            ...speedValue?.next,
            ...(accessProgramValue ? { cyberAccessProgram: accessProgramValue.next } : {}),
            ...(contextValue ? { contextWindow: contextValue.next } : {}),
          }
        : undefined;
    },
    prepare(
      patch: Pick<
        SessionPatch,
        "thinkingLevel" | "fastMode" | "contextWindow" | "cyberAccessProgram"
      >,
      isCurrent: () => boolean,
    ) {
      const starts: Array<
        readonly [Pick<typeof thinking, "settle" | "owns">, ReturnType<typeof thinking.prepare>]
      > = [];
      if (patch.cyberAccessProgram !== undefined) {
        starts.push([
          accessProgram,
          accessProgram.prepare(() => patch.cyberAccessProgram ?? undefined, isCurrent),
        ]);
      }
      if (patch.thinkingLevel !== undefined) {
        starts.push([
          thinking,
          thinking.prepare(() => patch.thinkingLevel?.trim() || undefined, isCurrent),
        ]);
      }
      if (patch.fastMode !== undefined) {
        starts.push([
          fastMode,
          fastMode.prepare(
            () => ({
              fastMode: patch.fastMode ?? undefined,
              effectiveFastMode: patch.fastMode ?? undefined,
            }),
            isCurrent,
          ),
        ]);
      }
      if (patch.contextWindow !== undefined) {
        starts.push([
          contextWindow,
          contextWindow.prepare(() => patch.contextWindow?.trim() || undefined, isCurrent),
        ]);
      }
      return starts.length === 0
        ? null
        : (target: PendingRowPresentationTarget | null) =>
            target ? starts.map(([owner, start]) => [owner, start(target)] as const) : [];
    },
  };
}
