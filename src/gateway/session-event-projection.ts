import { randomUUID } from "node:crypto";
import { isDeepStrictEqual } from "node:util";
import { isRecord } from "@openclaw/normalization-core/record-coerce";
import {
  GATEWAY_CLIENT_CAPS,
  isControlUiClient,
  hasGatewayClientCap,
} from "../../packages/gateway-protocol/src/client-info.js";
import type { SessionRow } from "../../packages/gateway-protocol/src/schema/sessions-row.js";
import { parseAgentSessionKey } from "../routing/session-key.js";
import { compactEventEnvelope } from "./compact-event-envelope.js";
import { readGatewayAccessRevision } from "./gateway-access-revision.js";
import type {
  PrepareSessionEventProjection,
  SessionEventProjection,
} from "./server-broadcast-types.js";
import type { GatewayClient } from "./server-methods/client-types.js";
import {
  prepareSessionAncestor,
  type ConnectionSessionRows,
} from "./session-ancestor-references.js";
import { buildGatewaySessionSnapshot } from "./session-event-payload.js";
import { receivesLegacySessionPins } from "./session-pin-compatibility.js";
import {
  createSessionRowDeltaDiffer,
  type SessionRowDeltaFields,
} from "./session-row-delta-fields.js";
import { sessionRowId } from "./session-row-identity.js";
import type { SessionRowReadView } from "./session-row-prepared-read.js";
import { prepareSessionRowPublication } from "./session-row-presentation.js";
import type { SessionRowProjection } from "./session-row-projection.js";
import { serializeSessionRow } from "./session-row-serialization.js";
import type { GatewaySessionRow } from "./session-utils.types.js";

type PublicationEnvelope = {
  payload: Record<string, unknown>;
  variants: Array<
    | {
        payload: Record<string, unknown>;
        serialize?: ReturnType<typeof prepareEnvelopeSerialization>;
      }
    | undefined
  >;
  fieldRefs?: { indices: number[]; omitted: Uint8Array };
};

type PublicationDelivery = {
  variants: Array<SessionEventProjection | undefined>;
  envelope: PublicationEnvelope;
  plan: ReturnType<ConnectionSessionRows["prepareDelivery"]>;
  serializeSession: () => Buffer;
  delivered: (client: GatewayClient) => void;
};

function deliveredAncestors(plan: PublicationDelivery["plan"]) {
  return plan.ancestor
    ? plan.rows
      ? plan.rows.wire.slice(1)
      : plan.ancestor.ancestorSessions
    : undefined;
}

function serializeDeliveredRow(
  row: SessionRow,
  rows: PublicationDelivery["plan"]["rows"],
  index: number,
): string {
  const wire = rows?.wire[index];
  return (
    rows?.encoded[index] ??
    (wire
      ? `${JSON.stringify({ key: wire.key, agentId: wire.agentId, version: wire.version }).slice(0, -1)},"full":${serializeSessionRow(row)}${"retain" in wire ? ',"retain":false' : ""}}`
      : serializeSessionRow(row))
  );
}

/** Stable producer fields retain their order around the two history-owned ancestor fields. */
function prepareEnvelopeSerialization(
  payload: Record<string, unknown>,
  separateMessage: boolean,
  fields: [string, unknown][],
  hasAncestors: boolean,
) {
  const segments: Array<{ prefix: Buffer; field: "ancestorSessions" | "ancestorSessionRefs" }> = [];
  const entries: [string, unknown][] = [];
  const flush = () => {
    if (entries.length === 0) {
      return "";
    }
    const encoded = JSON.stringify(Object.fromEntries(entries)).slice(1, -1);
    entries.length = 0;
    return encoded ? `${encoded},` : "";
  };
  let prefix = ',"payload":{';
  for (const field of Object.keys(payload)) {
    if (field === "session" || (field === "message" && separateMessage)) {
      continue;
    }
    if (hasAncestors && (field === "ancestorSessions" || field === "ancestorSessionRefs")) {
      segments.push({ prefix: Buffer.from(prefix + flush()), field });
      prefix = "";
    } else {
      const entry = (fields[entries.length] ??= [field, undefined]);
      entry[0] = field;
      entry[1] = payload[field];
      entries.push(entry);
    }
  }
  const suffix = Buffer.from(prefix + flush());
  const stableBytes = segments.reduce(
    (bytes, segment) => bytes + segment.prefix.length,
    suffix.length,
  );
  let lastAncestors: string | undefined;
  let lastReferences: string | undefined;
  let envelope = suffix;
  return (
    plan: PublicationDelivery["plan"],
    serializeSession: () => Buffer,
    serializeMessage?: () => Buffer,
  ): ReturnType<NonNullable<SessionEventProjection["serializePayload"]>> => {
    if (segments.length > 0) {
      let ancestors = plan.ancestor ? '"ancestorSessions":[' : "";
      if (plan.ancestor) {
        const rows = plan.ancestor.ancestorSessions;
        for (let index = 0; index < rows.length; index++) {
          ancestors +=
            (index ? "," : "") + serializeDeliveredRow(rows[index]!, plan.rows, index + 1);
        }
        ancestors += "],";
      }
      const refs = plan.ancestor?.ancestorSessionRefs;
      const references = refs ? `"ancestorSessionRefs":${JSON.stringify(refs)},` : "";
      if (ancestors !== lastAncestors || references !== lastReferences) {
        let size = stableBytes;
        for (const { field } of segments) {
          size += Buffer.byteLength(field === "ancestorSessions" ? ancestors : references);
        }
        const bytes = Buffer.allocUnsafe(size);
        let offset = 0;
        for (const { field, prefix: stablePrefix } of segments) {
          offset += stablePrefix.copy(bytes, offset);
          offset += bytes.write(field === "ancestorSessions" ? ancestors : references, offset);
        }
        suffix.copy(bytes, offset);
        lastAncestors = ancestors;
        lastReferences = references;
        envelope = bytes;
      }
    }
    return serializeMessage
      ? [envelope, serializeMessage(), serializeSession()]
      : [envelope, serializeSession()];
  };
}

/** Bind prepared rows without exposing their implementation to transport contracts. */
export function prepareSessionEventProjection(
  projection: SessionRowProjection,
  read?: SessionRowReadView,
  prepared?: {
    /** Omission resolves lazily; explicit undefined means ancestry could not be certified. */
    ancestors?: ReturnType<SessionRowProjection["ancestorRows"]>;
    /** The transcript publisher owns the message graph for synchronous fanout. */
    encodeMessage?: true;
    /** The producer owns a plain envelope with stable fields throughout synchronous fanout. */
    reuseEnvelope?: true;
    /** Rechecked per recipient after row projection; exact interest always wins. */
    omitMessage?: (client: GatewayClient) => boolean;
    compactEnvelope?: (client: GatewayClient) => boolean;
    controlUiOnly?: boolean;
  },
): PrepareSessionEventProjection {
  return (event, payload, eventScope, connection) => {
    if (!connection.isCurrentProjection(projection)) {
      return () => undefined;
    }
    if ((event !== "sessions.changed" && event !== "session.message") || !isRecord(payload)) {
      return undefined;
    }
    const source = payload;
    if (source.reason === "delete" || typeof source.sessionKey !== "string") {
      connection.forgetAncestors(
        typeof source.sessionKey === "string" ? source.sessionKey : undefined,
      );
      return undefined;
    }
    const scope = connection.resolveAgentScope(
      source.sessionKey,
      typeof source.agentId === "string" ? source.agentId : eventScope.agentId,
    );
    if (!scope?.[1] || (!scope[0] && !scope[2] && !parseAgentSessionKey(source.sessionKey))) {
      return undefined;
    }
    const query = { key: source.sessionKey, agentId: scope[1] };
    const rows = read ?? projection;
    const record = rows.describe(query);
    if (
      !record ||
      (typeof source.sessionId === "string" && source.sessionId !== record.entry.sessionId)
    ) {
      return () => undefined;
    }
    const base = isRecord(source.session)
      ? source
      : {
          ...buildGatewaySessionSnapshot({
            sessionRow: rows.present(record),
            agentId: scope[0],
          }),
          ...source,
        };
    const sourceRow = base.session;
    if (
      !isRecord(sourceRow) ||
      sourceRow.sessionId !== record.entry.sessionId ||
      (sourceRow.lifecycleRevision !== undefined &&
        sourceRow.lifecycleRevision !== record.entry.lifecycleRevision)
    ) {
      return () => undefined;
    }
    // Transcript producers publish one message; only the recipient envelope varies.
    let messageBytes: Buffer | undefined;
    const serializeMessage =
      event === "session.message" && prepared?.encodeMessage
        ? () => {
            if (!messageBytes) {
              const field = JSON.stringify({ message: base.message }).slice(1, -1);
              messageBytes = Buffer.from(field ? `${field},` : "");
            }
            return messageBytes;
          }
        : undefined;
    const presentRecipient = prepareSessionRowPublication(
      projection,
      Date.now(),
      rows,
      receivesLegacySessionPins,
    );
    const ancestors =
      prepared && "ancestors" in prepared
        ? prepared.ancestors
        : projection.ancestorRows(record, read);
    const enrichment = { includeDerivedTitles: true, includeLastMessage: true };
    const reuseEnvelope = prepared?.reuseEnvelope && !eventScope.singleRecipient;
    const ancestorRevision = randomUUID();
    const contentAudiences = new Map<
      string,
      {
        row: GatewaySessionRow;
        rowFields?: string[];
        rowFieldIndices?: Map<string, number>;
        envelope?: PublicationEnvelope;
        ancestors:
          | (ReturnType<typeof prepareSessionAncestor> & { presentedRow: GatewaySessionRow })[]
          | undefined;
        hiddenAncestors: Array<{ key: string; histories: Map<object, object> }>;
        ancestorInvalidations: Map<object, object> | undefined;
        deliveries: [WeakMap<object, PublicationDelivery>, WeakMap<object, PublicationDelivery>];
        sessionEncodings: Map<string, Buffer>;
      }
    >();
    const audiences: Array<typeof contentAudiences | undefined> = [];
    const diff = createSessionRowDeltaDiffer();
    const deltaFields = {
      identity: record.materialized.publicationIdentity,
      rows: new WeakMap<SessionRow, SessionRowDeltaFields>(),
    };
    const envelopeFields: [string, unknown][] = [];
    let revision = projection.state.revision;
    let accessRevision = readGatewayAccessRevision();
    let factsRevision: number | undefined;
    // Run display facts belong to this synchronous publication; recipient authority stays live.
    const runProjector = connection.createRunProjector();
    return (client) => {
      // Check before audience payload/encoding caches: equal sharing scopes do not imply equal UI.
      if (prepared?.controlUiOnly && !isControlUiClient(client.connect.client)) {
        return undefined;
      }
      if (!connection.isCurrentProjection(projection) || !projection.isCurrent(record)) {
        return undefined;
      }
      const currentAccessRevision = readGatewayAccessRevision();
      const recipient = presentRecipient(client, runProjector);
      if (
        revision !== projection.state.revision ||
        accessRevision !== currentAccessRevision ||
        factsRevision !== recipient.factsRevision
      ) {
        audiences.length = 0;
        contentAudiences.clear();
        revision = projection.state.revision;
        accessRevision = currentAccessRevision;
        factsRevision = recipient.factsRevision;
      }
      const displayAudiences = (audiences[recipient.displayVariant] ??= new Map());
      const audienceKey = recipient.getAudienceKey();
      let audience = displayAudiences.get(audienceKey);
      if (!audience) {
        const presentation = recipient.getPresentation();
        const row = presentation.present(record, enrichment);
        if (!row) {
          return undefined;
        }
        const hiddenAncestors: Array<{ key: string; histories: Map<object, object> }> = [];
        const ancestorRowIds: number[] | undefined = reuseEnvelope ? [] : undefined;
        const ancestorRows = ancestors?.every((ancestor) => projection.isCurrent(ancestor))
          ? ancestors.flatMap((ancestor) => {
              const presented = presentation.present(ancestor, enrichment, "readable");
              if (!presented) {
                hiddenAncestors.push({ key: ancestor.key, histories: new Map() });
                return [];
              }
              ancestorRowIds?.push(sessionRowId(presented));
              return [{ ...prepareSessionAncestor(presented), presentedRow: presented }];
            })
          : undefined;
        // Different identities can receive identical immutable rows. Share delivery work
        // only after current disclosure, including every visible and hidden ancestor.
        const contentKey = reuseEnvelope
          ? JSON.stringify([
              sessionRowId(row),
              ancestorRows && ancestorRowIds,
              hiddenAncestors.map((ancestor) => ancestor.key),
            ])
          : undefined;
        audience = (contentKey === undefined ? undefined : contentAudiences.get(contentKey)) ?? {
          row,
          ancestors: ancestorRows,
          hiddenAncestors,
          ancestorInvalidations: ancestorRows ? undefined : new Map(),
          deliveries: [new WeakMap(), new WeakMap()],
          sessionEncodings: new Map(),
        };
        if (contentKey !== undefined) {
          contentAudiences.set(contentKey, audience);
        }
        displayAudiences.set(audienceKey, audience);
      }
      const watched = event === "sessions.changed" ? client.eventSessionKeys : undefined;
      if (
        watched &&
        !watched.has(audience.row.key) &&
        !audience.ancestors?.some(({ row }) => watched.has(row.key))
      ) {
        return undefined;
      }
      const rowDeltas = hasGatewayClientCap(
        client.connect.caps,
        GATEWAY_CLIENT_CAPS.SESSION_ROW_DELTAS,
      );
      const references = connection.references(client);
      for (const hidden of audience.hiddenAncestors) {
        references.forget(hidden.key, hidden.histories);
      }
      if (!audience.ancestors) {
        references.clearAncestors(audience.ancestorInvalidations);
      }
      if (event === "session.message" && prepared?.compactEnvelope?.(client)) {
        // Presentation authorized this row. No row crosses the wire, so no delivery receipt.
        return { payload: compactEventEnvelope(event, base, prepared.omitMessage?.(client)) };
      }
      if (watched && !watched.has(audience.row.key)) {
        // Only rows already presented to this recipient can satisfy ancestor interest.
        // Never reuse the child's reason, run id, tombstones, or delivery receipt.
        const [first, ...rest] = (audience.ancestors ?? []).filter(({ row }) =>
          watched.has(row.key),
        );
        if (!first) return undefined;
        const row = first.presentedRow;
        const snapshot = buildGatewaySessionSnapshot({ sessionRow: row, agentId: row.agentId });
        // This early return bypasses the shared envelope projector below. Apply the
        // same negotiated field references to the authorized parent, never the child.
        if (
          rowDeltas &&
          hasGatewayClientCap(client.connect.caps, GATEWAY_CLIENT_CAPS.SESSION_EVENT_FIELD_REFS)
        ) {
          const indices: number[] = [];
          const fields = Object.keys(row)
            .filter((key) => Reflect.get(row, key) !== undefined)
            .toSorted();
          for (const [index, field] of fields.entries()) {
            if (
              field !== "agentId" &&
              field !== "key" &&
              Object.hasOwn(snapshot, field) &&
              isDeepStrictEqual(snapshot[field], Reflect.get(row, field))
            ) {
              delete snapshot[field];
              indices.push(index);
            }
          }
          snapshot.sessionFieldRefs = indices;
        }
        const plan = references.prepareDelivery(
          row,
          rest,
          ancestorRevision,
          rowDeltas ? diff : undefined,
        );
        return {
          payload: {
            ...snapshot,
            sessionKey: row.key,
            agentId: row.agentId,
            ts: source.ts,
            session: plan.rows?.wire[0] ?? row,
            ancestorSessions: deliveredAncestors(plan),
            ancestorSessionRefs: plan.ancestor?.ancestorSessionRefs,
          },
          delivered: (viewer) => connection.references(viewer).deliver(plan),
        };
      }
      const deliveries = audience.deliveries[rowDeltas ? 1 : 0];
      let delivery = deliveries.get(references.history);
      if (!delivery) {
        const { row } = audience;
        const plan = references.prepareDelivery(
          row,
          audience.ancestors,
          ancestorRevision,
          rowDeltas ? diff : undefined,
          // Rosters skip recaps, so a full recap row cannot certify a later reference.
          event !== "sessions.changed" || source.reason !== "activity-summary",
          deltaFields,
        );
        const envelope: PublicationEnvelope = audience.envelope ?? {
          variants: [],
          payload: {
            ...base,
            // Restore only slots owned by this producer; compact message envelopes never had pin fields.
            pinned: Object.hasOwn(base, "pinned") ? row.pinned : undefined,
            pinnedAt:
              Object.hasOwn(base, "pinnedAt") && row.pinned !== undefined
                ? (row.pinnedAt ?? null)
                : undefined,
            session: plan.rows ? plan.rows.wire[0] : row,
            cyberAccessProgram: row.cyberAccessProgram ?? null,
            fastMode: row.fastMode,
            effectiveFastMode: row.effectiveFastMode,
            ancestorSessions: deliveredAncestors(plan),
            ancestorSessionRefs: plan.ancestor?.ancestorSessionRefs,
            visibility: row.visibility,
            sharingRole: row.sharingRole,
            ...(isRecord(base.activitySummary) && row.activitySummary
              ? {
                  activitySummary: {
                    ...base.activitySummary,
                    canEnsure: row.activitySummary.canEnsure,
                  },
                }
              : {}),
          },
        };
        if (Object.hasOwn(envelope.payload, "childSessions")) {
          envelope.payload.childSessions = row.childSessions;
        }
        if (reuseEnvelope) {
          audience.envelope = envelope;
        }
        let sessionBytes: Buffer | undefined;
        delivery = {
          variants: [],
          envelope,
          plan,
          serializeSession: () => {
            if (!sessionBytes) {
              const sessionJSON = serializeDeliveredRow(row, plan.rows, 0);
              // Different roster histories can deliver identical bytes in this audience.
              sessionBytes = audience.sessionEncodings.get(sessionJSON);
              if (!sessionBytes) {
                sessionBytes = Buffer.from(`"session":${sessionJSON}}`);
                audience.sessionEncodings.set(sessionJSON, sessionBytes);
              }
            }
            return sessionBytes;
          },
          delivered: (viewer: GatewayClient) => connection.references(viewer).deliver(plan),
        };
        deliveries.set(references.history, delivery);
      }
      const fieldRefs =
        rowDeltas &&
        hasGatewayClientCap(client.connect.caps, GATEWAY_CLIENT_CAPS.SESSION_EVENT_FIELD_REFS);
      const omitMessage = event === "session.message" && prepared?.omitMessage?.(client);
      const variant = Number(fieldRefs) + (omitMessage ? 2 : 0);
      let projected = delivery.variants[variant];
      if (!projected) {
        const { row } = audience;
        const envelope = delivery.envelope;
        let template = envelope.variants[variant];
        if (!template) {
          let refs = fieldRefs ? envelope.fieldRefs : undefined;
          if (fieldRefs && !refs) {
            // Names index the immutable full row; values need no per-audience entry tuples.
            // oxlint-disable-next-line unicorn/no-array-sort -- Object.keys creates a private array.
            const fields = (audience.rowFields ??= Object.keys(row).sort());
            if (!audience.rowFieldIndices) {
              audience.rowFieldIndices = new Map();
              for (let index = 0; index < fields.length; index++) {
                audience.rowFieldIndices.set(fields[index]!, index);
              }
            }
            refs = { indices: [], omitted: new Uint8Array(fields.length) };
            for (let index = 0; index < fields.length; index++) {
              const field = fields[index]!;
              if (
                field !== "key" &&
                field !== "agentId" &&
                Object.hasOwn(envelope.payload, field) &&
                isDeepStrictEqual(envelope.payload[field], Reflect.get(row, field))
              ) {
                refs.indices.push(index);
                refs.omitted[index] = 1;
              }
            }
            envelope.fieldRefs = refs;
          }
          let wirePayload = envelope.payload;
          if (refs || omitMessage) {
            // fromEntries consumes these scratch tuples synchronously; only the envelope escapes.
            let count = 0;
            const keys = Object.keys(envelope.payload);
            // oxlint-disable-next-line typescript/prefer-for-of -- Keep the measured indexed traversal in this hot path.
            for (let i = 0; i < keys.length; i++) {
              const field = keys[i]!;
              if (
                (omitMessage && field === "message") ||
                refs?.omitted[audience.rowFieldIndices!.get(field) ?? -1]
              ) {
                continue;
              }
              const entry = (envelopeFields[count++] ??= [field, undefined]);
              entry[0] = field;
              entry[1] = envelope.payload[field];
            }
            envelopeFields.length = count;
            wirePayload = Object.fromEntries(envelopeFields);
            if (refs) {
              wirePayload.sessionFieldRefs = refs.indices;
            }
          }
          template = { payload: wirePayload };
          envelope.variants[variant] = template;
        }
        const message = omitMessage ? undefined : serializeMessage;
        const serializeSession = delivery.serializeSession;
        projected = {
          ...(reuseEnvelope
            ? {
                serializePayload: () =>
                  (template.serialize ??= prepareEnvelopeSerialization(
                    template.payload,
                    Boolean(message),
                    envelopeFields,
                    Boolean(audience.ancestors?.length),
                  ))(delivery.plan, serializeSession, message),
              }
            : { payload: template.payload }),
          serializeSession,
          serializeMessage: message,
          delivered: delivery.delivered,
        };
        delivery.variants[variant] = projected;
      }
      return projected;
    };
  };
}
