import {
  readSessionProjectionResidencyMessages,
  reduceSessionProjection,
  type SessionProjectionState,
} from "@openclaw/gateway-client/browser";
import {
  nativeHistoryMessageSourceIdentity,
  nativeHistoryMessageSourceId,
} from "../../lib/chat/history-message-identity.ts";
import { prepareChatHistoryAdmission } from "./chat-history-admission.ts";
import {
  CHAT_RESIDENT_ENTRY_TARGET,
  CHAT_RESIDENT_WEIGHT_TARGET,
  messageWeight,
  sourceGroups,
  intrinsicGroup,
  intrinsicChatHistorySource,
  ordinaryChatSendMessages,
} from "./chat-history-cost.ts";
import {
  sameChatHistoryPagination,
  type ChatHistoryCursor,
  type ChatHistoryPagination,
  type ChatHistorySegment,
  type ChatTranscriptReaderSnapshot,
} from "./chat-history-pagination.ts";
import {
  CHAT_HISTORY_REQUEST_LIMIT,
  CHAT_HISTORY_REQUEST_MAX_BYTES,
} from "./chat-history-request-params.ts";

export const MAX_RESIDENT_SEGMENTS = 8;

/** Body mutations revoke wire provenance without changing coverage or opaque edges. */
export function invalidateChatHistoryPacketSources(
  pagination: ChatHistoryPagination,
  sources: ReadonlySet<string>,
): ChatHistoryPagination {
  let changed = false;
  const segments = pagination.segments?.map((segment) => {
    if (!segment.boundedPacket || !segment.sources.some((source) => sources.has(source))) {
      return segment;
    }
    changed = true;
    return { ...segment, boundedPacket: undefined };
  });
  return changed ? { ...pagination, segments } : pagination;
}

function admitResidentLiveSources(
  initialPagination: ChatHistoryPagination,
  projection: SessionProjectionState,
  detachedLiveEntries: Set<number>,
): ChatHistoryPagination {
  if (!initialPagination.segments?.length) {
    return initialPagination;
  }
  const liveSources = new Set<string>();
  const entrySources = projection.entries.map((entry) => {
    const source = nativeHistoryMessageSourceIdentity(entry.message);
    if (source && (entry.live || entry.pending)) {
      liveSources.add(source);
    }
    return source;
  });
  // A source can gain fragments or replace its body without changing its name.
  // Revoke every overlapping packet, without turning flag-only changes into repartitioning.
  const pagination = invalidateChatHistoryPacketSources(initialPagination, liveSources);
  const segments = [...pagination.segments!];
  const owners = new Map(
    segments.flatMap((segment, index) => segment.sources.map((source) => [source, index] as const)),
  );
  const firstHeld = entrySources.findIndex((source) => source !== null && owners.has(source));
  const lastHeld = entrySources.findLastIndex((source) => source !== null && owners.has(source));
  let previousSource: string | null = null;
  let changed = false;
  for (const [index, entry] of projection.entries.entries()) {
    const source = entrySources[index];
    if (source && owners.has(source)) {
      previousSource = source;
      continue;
    }
    const olderGap = segments[0]!.hasOlder && firstHeld >= 0 && index < firstHeld;
    const newerGap = Boolean(pagination.hasNewer && (lastHeld < 0 || index > lastHeld));
    if (entry.live && !olderGap && newerGap) {
      detachedLiveEntries.add(index);
    }
    // Live receipts can precede a stale tail. Admit only inside its certified
    // coverage; an evicted prefix or detached newer gap still needs a server page.
    if (!entry.live || !source || olderGap || newerGap) {
      continue;
    }
    const owner = previousSource === null ? 0 : owners.get(previousSource)!;
    const segment = segments[owner]!;
    const sources = [...segment.sources];
    const insertion = previousSource === null ? 0 : sources.indexOf(previousSource) + 1;
    sources.splice(insertion, 0, source);
    segments[owner] = {
      ...segment,
      sources,
      boundedPacket: undefined,
      ...(segment.hasNewer && insertion === segment.sources.length
        ? { newerCursor: undefined }
        : {}),
    };
    owners.set(source, owner);
    previousSource = source;
    changed = true;
  }
  if (!changed) {
    return pagination;
  }
  const groups = sourceGroups(projection.messages);
  return {
    ...pagination,
    segments: segments.flatMap((segment, index) => {
      if (segment === pagination.segments![index]) {
        return [segment];
      }
      const chunks: string[][] = [[]];
      let count = 0;
      let weight = 1;
      for (const source of segment.sources) {
        const group = groups.get(source);
        if (
          chunks.at(-1)!.length &&
          (count + (group?.count ?? 0) > CHAT_HISTORY_REQUEST_LIMIT ||
            weight + (group?.weight ?? 0) > CHAT_HISTORY_REQUEST_MAX_BYTES)
        ) {
          chunks.push([]);
          count = 0;
          weight = 1;
        }
        chunks.at(-1)!.push(source);
        count += group?.count ?? 0;
        weight += group?.weight ?? 0;
      }
      return chunks.map((sources, chunk) => {
        const page: ChatHistorySegment = {
          sources,
          hasOlder: chunk === 0 ? segment.hasOlder : true,
          hasNewer: chunk === chunks.length - 1 ? segment.hasNewer : true,
        };
        if (chunk === 0 && segment.olderCursor) {
          page.olderCursor = segment.olderCursor;
        }
        if (chunk === chunks.length - 1 && segment.newerCursor) {
          page.newerCursor = segment.newerCursor;
        }
        return page;
      });
    }),
  };
}

export function prepareChatHistorySegment(
  messages: readonly unknown[],
  pagination: ChatHistoryPagination,
  newerCursor?: string,
): ChatHistorySegment {
  return {
    sources: [
      ...new Set(
        messages.flatMap((message) => {
          const source = nativeHistoryMessageSourceIdentity(message);
          // Prepare immutable body weights at admission, not on every stream delta.
          messageWeight(message);
          return source ? [source] : [];
        }),
      ),
    ],
    ...(pagination.hasMore && pagination.olderCursor
      ? { olderCursor: pagination.olderCursor }
      : {}),
    ...(newerCursor ? { newerCursor } : {}),
    hasOlder: pagination.hasMore,
    hasNewer: Boolean(pagination.hasNewer || newerCursor),
  };
}

/** Prepare immutable wire facts once, before tentative batch admission reuses them. */
export function prepareChatHistoryPacket(
  messages: readonly unknown[],
  pagination: ChatHistoryPagination,
  newerCursor?: string,
): ChatHistorySegment {
  const page = prepareChatHistorySegment(messages, pagination, newerCursor);
  if (
    page.sources.length <= CHAT_HISTORY_REQUEST_LIMIT &&
    new TextEncoder().encode(JSON.stringify(messages)).byteLength <= CHAT_HISTORY_REQUEST_MAX_BYTES
  ) {
    page.boundedPacket = true;
  }
  return page;
}

/** A fresh authoritative tail starts one packet; retained continuity belongs to page preparation. */
export function prepareChatHistoryTail(
  incoming: readonly unknown[],
  pagination: ChatHistoryPagination,
  newerCursor?: string,
  preparedPacket?: ChatHistorySegment,
): ChatHistoryPagination {
  const page = preparedPacket ?? prepareChatHistorySegment(incoming, pagination, newerCursor);
  const intrinsicSource = intrinsicChatHistorySource(incoming);
  return { ...pagination, ...(intrinsicSource ? { intrinsicSource } : {}), segments: [page] };
}

export type ChatHistoryResidencyAdmission = {
  pages: readonly ChatHistorySegment[];
  protectedSources: ReadonlySet<string>;
  pinCost: {
    count: number;
    weight: number;
    covered: ReadonlyMap<string, { count: number; weight: number }>;
  };
};

/** Resolve coverage once; a pane without pages or local outcomes needs no admission work. */
export function prepareChatHistoryResidencySegments(
  messages: readonly unknown[],
  pagination: ChatHistoryPagination,
  localOutputs: readonly unknown[],
  ordinaryMessages: readonly unknown[] = [],
): readonly ChatHistorySegment[] | null {
  if (!pagination.segments?.length && !localOutputs.length && !ordinaryMessages.length) {
    return null;
  }
  return pagination.segments?.length
    ? pagination.segments
    : [prepareChatHistorySegment(messages, pagination, pagination.newerCursor)];
}

/** Bound the reloadable portion, then let the reducer preserve exact live pins. */
export function selectChatHistoryResidency(
  messages: readonly unknown[],
  pagination: ChatHistoryPagination,
  direction: "older" | "newer" | "tail" = "tail",
  readerSource?: string | null,
  localOutputs: readonly unknown[] = [],
  admission?: ChatHistoryResidencyAdmission,
  ordinaryMessages: readonly unknown[] = [],
): { messages: readonly unknown[]; pagination: ChatHistoryPagination; withinBudget: boolean } {
  const pages =
    admission?.pages ??
    prepareChatHistoryResidencySegments(messages, pagination, localOutputs, ordinaryMessages);
  if (!pages) {
    return { messages, pagination, withinBudget: true };
  }
  const protectedSource = (source: string) =>
    source === readerSource || admission?.protectedSources.has(source) === true;
  const ranges = pages.map((segment) => ({
    segment,
    start: 0,
    end: segment.sources.length,
    firstProtected: segment.sources.findIndex(protectedSource),
    lastProtected: segment.sources.findLastIndex(protectedSource),
    leftBlocked: false,
    rightBlocked: false,
  }));
  let firstRange = 0;
  let lastRange = ranges.length - 1;
  const protectsReader = (range: (typeof ranges)[number]) => range.firstProtected >= 0;
  const groups = sourceGroups(messages);
  const newestOutput = localOutputs.at(-1);
  const localCount = localOutputs.length ? 1 : 0;
  const localWeight = localOutputs.length ? messageWeight(newestOutput) : 0;
  const readerGroup = groups.get(readerSource ?? "");
  const intrinsicLocalPair = (source: string | null | undefined) => {
    const group = groups.get(source ?? "");
    return Boolean(
      localCount &&
      group &&
      (group.count + localCount > CHAT_RESIDENT_ENTRY_TARGET ||
        group.weight + localWeight + 1 > CHAT_RESIDENT_WEIGHT_TARGET),
    );
  };
  // One actual indivisible reader source can coexist with the newest charged
  // local outcome. Neither grants neighboring rows or older outputs a pin.
  const readerException = intrinsicGroup(readerGroup) || intrinsicLocalPair(readerSource);
  const intrinsicSource = intrinsicGroup(groups.get(pagination.intrinsicSource ?? ""))
    ? pagination.intrinsicSource
    : undefined;
  const readerPacket = ranges.find(
    ({ segment }) =>
      readerSource != null &&
      segment.sources.includes(readerSource) &&
      segment.boundedPacket &&
      !groups.get(readerSource)?.reopenable,
  );
  // Ordinary packets remain charged. Only the unavoidable over-budget packet
  // containing an unkeyed reader may retain its original opaque boundaries.
  const packetCost = readerPacket?.segment.sources.reduce(
    (cost, source) => {
      const group = groups.get(source);
      if (source !== intrinsicSource && !(source === readerSource && readerException)) {
        cost.count += group?.count ?? 0;
        cost.weight += group?.weight ?? 0;
      }
      return cost;
    },
    { count: 0, weight: 1 },
  );
  const packetException =
    packetCost &&
    (packetCost.count + localCount > CHAT_RESIDENT_ENTRY_TARGET ||
      packetCost.weight + localWeight > CHAT_RESIDENT_WEIGHT_TARGET)
      ? new Set(readerPacket!.segment.sources)
      : null;
  const memberships = new Map<string, number>();
  for (const page of pages) {
    for (const source of page.sources) {
      memberships.set(source, (memberships.get(source) ?? 0) + 1);
    }
  }
  const pinCost = admission?.pinCost;
  const cost = {
    count: localCount + (pinCost?.count ?? 0),
    weight: 1 + localWeight + (pinCost?.weight ?? 0),
  };
  let localOutputSource: string | undefined;
  const chargedGroup = (source: string) =>
    source === intrinsicSource ||
    source === localOutputSource ||
    (source === readerSource && readerException) ||
    packetException?.has(source)
      ? undefined
      : groups.get(source);
  const changeMembershipCost = (source: string, multiplier: number) => {
    const group = chargedGroup(source);
    const credit = pinCost?.covered.get(source);
    cost.count += multiplier * ((group?.count ?? 0) - (credit?.count ?? 0));
    cost.weight += multiplier * ((group?.weight ?? 0) - (credit?.weight ?? 0));
  };
  for (const source of memberships.keys()) {
    changeMembershipCost(source, 1);
  }
  const release = (range: (typeof ranges)[number], start: number, end: number) => {
    for (let index = start; index < end; index++) {
      const source = range.segment.sources[index]!;
      const remaining = memberships.get(source)! - 1;
      if (remaining) {
        memberships.set(source, remaining);
      } else {
        memberships.delete(source);
        // Last coverage loss uncovers its pins; this can increase total cost.
        changeMembershipCost(source, -1);
      }
    }
  };
  const withinBudget = () =>
    lastRange - firstRange + 1 <= MAX_RESIDENT_SEGMENTS &&
    cost.count <= CHAT_RESIDENT_ENTRY_TARGET &&
    cost.weight <= CHAT_RESIDENT_WEIGHT_TARGET;
  let trimmed = false;
  let recoveryMessageId = pagination.recoveryMessageId;
  const trimEnd = (fromRight: boolean) => {
    if (!memberships.size) {
      return false;
    }
    const range = ranges[fromRight ? lastRange : firstRange]!;
    const segment = range.segment;
    if (lastRange > firstRange && !protectsReader(range)) {
      release(range, range.start, range.end);
      const neighbor = ranges[fromRight ? --lastRange : ++firstRange]!;
      // Boundary-only changes preserve the stable reader-packet range and array.
      neighbor.segment = {
        ...neighbor.segment,
        ...(fromRight ? { hasNewer: true } : { hasOlder: true }),
      };
      return true;
    }
    const source = segment.sources[range.start];
    const group = source ? chargedGroup(source) : undefined;
    const credit = source ? pinCost?.covered.get(source) : undefined;
    if (
      range.end - range.start === 1 &&
      source &&
      group &&
      !intrinsicGroup(group) &&
      !protectedSource(source) &&
      source !== intrinsicSource &&
      !intrinsicLocalPair(source) &&
      ((cost.count > CHAT_RESIDENT_ENTRY_TARGET && group.count - (credit?.count ?? 0) > 0) ||
        (cost.weight > CHAT_RESIDENT_WEIGHT_TARGET && group.weight - (credit?.weight ?? 0) > 0))
    ) {
      const messageId = nativeHistoryMessageSourceId(
        messages.find((message) => nativeHistoryMessageSourceIdentity(message) === source),
      );
      if (messageId) {
        // Outer cursors exclude this source. Keep its inclusive ID, never its
        // body, so pin pressure can empty the window without losing recovery.
        recoveryMessageId ??= messageId;
        release(range, range.start, range.end);
        range.start = range.end;
        range.segment = { sources: [], hasOlder: true, hasNewer: true };
        return true;
      }
    }
    if (range === readerPacket || (fromRight ? range.rightBlocked : range.leftBlocked)) {
      return false;
    }
    // Ranges only shrink and protected sources cannot leave. A failed end stays
    // blocked; successful scans and releases visit each source a bounded number of times.
    let cut = fromRight ? range.end - 2 : range.start + 1;
    for (; fromRight ? cut >= range.start : cut < range.end; cut += fromRight ? -1 : 1) {
      if (
        fromRight
          ? cut < range.lastProtected
          : range.firstProtected >= 0 && cut > range.firstProtected
      ) {
        break;
      }
      if (!groups.get(segment.sources[cut]!)?.reopenable) {
        continue;
      }
      if (fromRight) {
        release(range, cut + 1, range.end);
        range.end = cut + 1;
        range.segment = {
          ...segment,
          boundedPacket: undefined,
          hasNewer: true,
          newerCursor: undefined,
        };
      } else {
        release(range, range.start, cut);
        range.start = cut;
        range.segment = {
          ...segment,
          boundedPacket: undefined,
          hasOlder: true,
          olderCursor: undefined,
        };
      }
      return true;
    }
    if (fromRight) {
      range.rightBlocked = true;
    } else {
      range.leftBlocked = true;
    }
    return false;
  };
  while (!withinBudget()) {
    const fromRight =
      direction === "older" || (direction === "tail" && protectsReader(ranges[firstRange]!));
    if (!trimEnd(fromRight) && !trimEnd(!fromRight)) {
      // Only group charge is exempted for the final local pair. Its covered-pin
      // credit still applies, including when that contribution is negative.
      if (
        !localOutputSource &&
        memberships.size === 1 &&
        intrinsicLocalPair(memberships.keys().next().value)
      ) {
        const source = memberships.keys().next().value!;
        const group = chargedGroup(source);
        cost.count -= group?.count ?? 0;
        cost.weight -= group?.weight ?? 0;
        localOutputSource = source;
        continue;
      }
      break;
    }
    trimmed = true;
  }
  const segments = ranges
    .slice(firstRange, lastRange + 1)
    .map(({ segment, start, end }) =>
      start === 0 && end === segment.sources.length
        ? segment
        : Object.assign({}, segment, { sources: segment.sources.slice(start, end) }),
    );
  const first = segments[0]!;
  const last = segments[segments.length - 1]!;
  const retained = memberships;
  const admittedOccurrences = new Set<number>();
  if (localOutputs.length) {
    admittedOccurrences.add(messages.lastIndexOf(newestOutput));
  }
  const outputCost = { ...cost };
  const localPair = Boolean(
    localOutputSource ||
    (readerException && !intrinsicGroup(readerGroup)) ||
    (packetException &&
      packetCost!.count <= CHAT_RESIDENT_ENTRY_TARGET &&
      packetCost!.weight <= CHAT_RESIDENT_WEIGHT_TARGET),
  );
  // Older outcomes and cached send copies use only spare ordinary capacity.
  // Count occurrences, not identities: a repeated object cannot borrow a slot.
  if (!localPair) {
    const candidates = new Map<unknown, number>();
    for (const message of [...localOutputs.slice(0, -1), ...ordinaryMessages]) {
      candidates.set(message, (candidates.get(message) ?? 0) + 1);
    }
    for (let index = messages.length - 1; index >= 0; index--) {
      const message = messages[index];
      const count = candidates.get(message) ?? 0;
      if (!count || admittedOccurrences.has(index)) {
        continue;
      }
      candidates.set(message, count - 1);
      const weight = messageWeight(message);
      if (
        outputCost.count + 1 > CHAT_RESIDENT_ENTRY_TARGET ||
        outputCost.weight + weight > CHAT_RESIDENT_WEIGHT_TARGET
      ) {
        continue;
      }
      admittedOccurrences.add(index);
      outputCost.count += 1;
      outputCost.weight += weight;
    }
  }
  const admitted = messages.filter((message, index) => {
    const source = nativeHistoryMessageSourceIdentity(message);
    return admittedOccurrences.has(index) || (source !== null && retained.has(source));
  });
  if (!retained.size && recoveryMessageId) {
    return {
      messages: admitted,
      pagination: {
        hasMore: true,
        hasNewer: true,
        needsBoundary: true,
        needsNewerBoundary: true,
        recoveryMessageId,
        ...(pagination.totalMessages !== undefined
          ? { totalMessages: pagination.totalMessages }
          : {}),
        segments: [{ sources: [], hasOlder: true, hasNewer: true }],
      },
      withinBudget: withinBudget(),
    };
  }
  // Retain traversed edges only while their original outer source boundary survives.
  // A real cut/eviction instead reopens the surviving packet's own boundary.
  const older =
    firstRange === 0 && ranges[0]!.start === 0
      ? pagination
      : first.hasOlder
        ? {
            hasMore: true as const,
            olderCursor: first.olderCursor,
            needsBoundary: first.olderCursor ? undefined : (true as const),
          }
        : { hasMore: false as const };
  const newer =
    lastRange === pages.length - 1 && ranges[lastRange]!.end === pages[lastRange]!.sources.length
      ? pagination
      : {
          hasNewer: last.hasNewer ? (true as const) : undefined,
          newerCursor: last.newerCursor,
          needsNewerBoundary: last.hasNewer && !last.newerCursor ? (true as const) : undefined,
        };
  const nextPagination: ChatHistoryPagination = {
    ...(older.hasMore
      ? {
          hasMore: true as const,
          olderCursor: older.olderCursor,
          needsBoundary: older.needsBoundary,
        }
      : { hasMore: false as const }),
    ...(pagination.totalMessages !== undefined ? { totalMessages: pagination.totalMessages } : {}),
    ...(!trimmed &&
    !first.hasOlder &&
    !last.hasNewer &&
    !pagination.hasMore &&
    pagination.completeSnapshot
      ? { completeSnapshot: true as const }
      : {}),
    ...(!trimmed && pagination.hasMore && pagination.nextOffset !== undefined
      ? { nextOffset: pagination.nextOffset }
      : {}),
    ...(newer.hasNewer
      ? {
          hasNewer: true as const,
          newerCursor: newer.newerCursor,
          needsNewerBoundary: newer.needsNewerBoundary,
        }
      : {}),
    ...(intrinsicSource && retained.has(intrinsicSource) ? { intrinsicSource } : {}),
    segments,
    ...(recoveryMessageId &&
    !admitted.some((message) => nativeHistoryMessageSourceId(message) === recoveryMessageId)
      ? { recoveryMessageId }
      : {}),
  };
  return {
    messages: admitted,
    pagination: nextPagination,
    withinBudget: withinBudget(),
  };
}

/** Live/reader pins are not reloadable coverage and cannot lend a page edge. */
export function chatHistoryWindowBoundary(
  messages: readonly unknown[],
  pagination: ChatHistoryPagination,
  direction: "older" | "newer",
): unknown {
  const segment = direction === "older" ? pagination.segments?.[0] : pagination.segments?.at(-1);
  const source = direction === "older" ? segment?.sources[0] : segment?.sources.at(-1);
  return source
    ? messages.find((message) => nativeHistoryMessageSourceIdentity(message) === source)
    : direction === "older"
      ? messages.find((message) => nativeHistoryMessageSourceId(message) !== null)
      : messages.findLast((message) => nativeHistoryMessageSourceId(message) !== null);
}

/** Publication shares the page admission policy while retaining live/run pins. */
export function projectResidentChatHistory(
  projection: SessionProjectionState,
  pagination: ChatHistoryPagination,
  readerSource: string | null | undefined,
  pinnedRunId?: string | null,
) {
  const detachedLiveEntries = new Set<number>();
  const coverage = admitResidentLiveSources(pagination, projection, detachedLiveEntries);
  const localOutputs = projection.entries
    .filter((entry) => entry.localOutput)
    .map((entry) => entry.message);
  const ordinaryMessages = ordinaryChatSendMessages(projection.entries);
  const pages = prepareChatHistoryResidencySegments(
    projection.messages,
    coverage,
    localOutputs,
    ordinaryMessages,
  );
  const pinnedRunIds = pinnedRunId ? [pinnedRunId] : [];
  // Reserve the same lifecycle occurrences the final reducer will retain;
  // publication must not restore uncharged pins after fitting ordinary pages.
  const pins = pages ? readSessionProjectionResidencyMessages(projection, pinnedRunIds) : [];
  if (pages) {
    const remainingPins = new Map<unknown, number>();
    for (const message of pins) {
      remainingPins.set(message, (remainingPins.get(message) ?? 0) + 1);
    }
    // A delivery beyond a detached newer edge owns display, not page coverage.
    // Offer only spare capacity; lifecycle pins have already been charged.
    for (let index = projection.entries.length - 1; index >= 0; index--) {
      const entry = projection.entries[index]!;
      const pinCount = remainingPins.get(entry.message) ?? 0;
      if (pinCount) {
        remainingPins.set(entry.message, pinCount - 1);
      } else if (detachedLiveEntries.has(index) && !entry.pending && !entry.localOutput) {
        ordinaryMessages.push(entry.message);
      }
    }
  }
  const admitted = selectChatHistoryResidency(
    projection.messages,
    coverage,
    "tail",
    readerSource,
    localOutputs,
    pages ? prepareChatHistoryAdmission(projection.messages, pages, [], pins) : undefined,
    ordinaryMessages,
  );
  return {
    projection: reduceSessionProjection(projection, {
      type: "residencyChanged",
      messages: admitted.messages,
      pinnedRunIds,
    }),
    // Run-body accounting must not invalidate the pane when its window is unchanged.
    pagination: sameChatHistoryPagination(pagination, admitted.pagination)
      ? pagination
      : admitted.pagination,
  };
}

/** Retire secondary sources in the same synchronous publication as the visible array. */
export function publishResidentChatMessages(
  owner: {
    chatMessages: unknown[];
    transcriptMessagesRetired?: (messages: readonly unknown[]) => void;
  },
  previous: SessionProjectionState | undefined,
  projection: SessionProjectionState,
): void {
  if (
    owner.chatMessages.length !== projection.messages.length ||
    owner.chatMessages.some((message, index) => message !== projection.messages[index])
  ) {
    owner.chatMessages = [...projection.messages];
    // Dormant search, reply and attachment projections may still own old rows.
    // Retire their sources synchronously, even while their pane is hidden.
    const retained = new Set(projection.messages);
    const retired = previous?.messages.filter((message) => !retained.has(message));
    if (retired?.length) {
      owner.transcriptMessagesRetired?.(retired);
    }
  }
}

export type ChatHistoryResidencyOwner = {
  chatHistoryCursor?: ChatHistoryCursor;
  chatHistoryPagination?: ChatHistoryPagination;
  lastLocalTerminalReconcile?: { runId: string | null } | null;
  transcriptMessagesRetired?: (messages: readonly unknown[]) => void;
  readTranscriptReaderSnapshot?: () => ChatTranscriptReaderSnapshot | null;
};
