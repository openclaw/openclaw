import { randomUUID } from "node:crypto";
import { isDeepStrictEqual } from "node:util";
import { isRecord } from "@openclaw/normalization-core/record-coerce";
import {
  GATEWAY_CLIENT_CAPS,
  isControlUiClient,
  hasGatewayClientCap,
} from "../../packages/gateway-protocol/src/client-info.js";
import type { SessionRow } from "../../packages/gateway-protocol/src/schema/sessions-row.js";
import type { SessionRowWire } from "../../packages/gateway-protocol/src/session-row-deltas.js";
import { parseAgentSessionKey } from "../routing/session-key.js";
import { readSessionTranscriptRunId } from "../sessions/transcript-events.js";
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
  prepareSessionRowDeltaFields,
  type SessionRowDeltaFields,
} from "./session-row-delta-fields.js";
import { sessionRowId } from "./session-row-identity.js";
import type { SessionRowReadView } from "./session-row-prepared-read.js";
import { prepareSessionRowPublication } from "./session-row-presentation.js";
import type { SessionRowProjection } from "./session-row-projection.js";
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

function fullRowStart(wire: SessionRowWire) {
  return (
    JSON.stringify({ key: wire.key, agentId: wire.agentId, version: wire.version }).slice(0, -1) +
    ',"full":'
  );
}

function fullRowEnd(wire: SessionRowWire) {
  return "retain" in wire ? ',"retain":false}' : "}";
}

function serializeDeliveredRow(
  row: SessionRow,
  rows: PublicationDelivery["plan"]["rows"],
  index: number,
  serializeRow: (row: SessionRow) => string,
): string {
  const wire = rows?.wire[index];
  return (
    rows?.encoded[index] ??
    (wire ? fullRowStart(wire) + serializeRow(row) + fullRowEnd(wire) : serializeRow(row))
  );
}

function prepareEnvelopeSerialization(
  payload: Record<string, unknown>,
  separateMessage: boolean,
  fields: [string, unknown][],
  hasAncestors: boolean,
  serializeRow: (row: SessionRow) => string,
  encodeAncestor?: (row: SessionRow) => Buffer,
) {
  const segments: Array<{ prefix: Buffer; field: "ancestorSessions" | "ancestorSessionRefs" }> = [];
  const encode = (group: Record<string, unknown>) => {
    const encoded = JSON.stringify(group).slice(1, -1);
    return encoded ? `${encoded},` : "";
  };
  let prefix = ',"payload":{';
  if (!hasAncestors) {
    const stable: Record<string, unknown> = { ...payload, session: undefined };
    if (separateMessage) {
      stable.message = undefined;
    }
    prefix += encode(stable);
  } else {
    const entries: [string, unknown][] = [];
    const flush = () => {
      const encoded = entries.length ? encode(Object.fromEntries(entries)) : "";
      entries.length = 0;
      return encoded;
    };
    for (const field of Object.keys(payload)) {
      if (field === "session" || (field === "message" && separateMessage)) {
        continue;
      }
      if (field === "ancestorSessions" || field === "ancestorSessionRefs") {
        segments.push({ prefix: Buffer.from(prefix + flush()), field });
        prefix = "";
      } else {
        const entry = (fields[entries.length] ??= [field, undefined]);
        entry[0] = field;
        entry[1] = payload[field];
        entries.push(entry);
      }
    }
    prefix += flush();
  }
  const suffix = Buffer.from(prefix);
  const stableBytes = segments.reduce(
    (bytes, segment) => bytes + segment.prefix.length,
    suffix.length,
  );
  let lastAncestors: string | undefined;
  let lastReferences: string | undefined;
  let envelope = suffix;
  const payloads = new Map<Buffer, readonly Buffer[]>();
  return (
    plan: PublicationDelivery["plan"],
    serializeSession: () => Buffer,
    serializeMessage?: () => Buffer,
  ): ReturnType<NonNullable<SessionEventProjection["serializePayload"]>> => {
    if (segments.length > 0) {
      let ancestors = plan.ancestor ? '"ancestorSessions":[' : "";
      let beforeRow = "";
      let sharedRow: Buffer | undefined;
      if (plan.ancestor) {
        const rows = plan.ancestor.ancestorSessions;
        for (let index = 0; index < rows.length; index++) {
          if (index) {
            ancestors += ",";
          }
          const wire = index === plan.ancestor.oversizedIndex && plan.rows?.wire[index + 1];
          if (encodeAncestor && wire && "full" in wire) {
            beforeRow = ancestors + fullRowStart(wire);
            sharedRow = encodeAncestor(rows[index]!);
            ancestors = fullRowEnd(wire);
          } else {
            ancestors += serializeDeliveredRow(rows[index]!, plan.rows, index + 1, serializeRow);
          }
        }
        ancestors += "],";
      }
      const refs = plan.ancestor?.ancestorSessionRefs;
      const references = refs ? `"ancestorSessionRefs":${JSON.stringify(refs)},` : "";
      if (sharedRow || ancestors !== lastAncestors || references !== lastReferences) {
        let size = stableBytes + (sharedRow ? Buffer.byteLength(beforeRow) : 0);
        for (const { field } of segments) {
          size += Buffer.byteLength(field === "ancestorSessions" ? ancestors : references);
        }
        const bytes = Buffer.allocUnsafe(size);
        let offset = 0;
        let split = 0;
        for (const { field, prefix: stablePrefix } of segments) {
          offset += stablePrefix.copy(bytes, offset);
          if (sharedRow && field === "ancestorSessions") {
            offset += bytes.write(beforeRow, offset);
            split = offset;
          }
          offset += bytes.write(field === "ancestorSessions" ? ancestors : references, offset);
        }
        suffix.copy(bytes, offset);
        if (sharedRow) {
          const parts = [bytes.subarray(0, split), sharedRow, bytes.subarray(split)];
          if (serializeMessage) {
            parts.push(serializeMessage());
          }
          parts.push(serializeSession());
          return parts;
        }
        lastAncestors = ancestors;
        lastReferences = references;
        envelope = bytes;
        payloads.clear();
      }
    }
    const session = serializeSession();
    let fragments = payloads.get(session);
    if (!fragments) {
      fragments = serializeMessage ? [envelope, serializeMessage(), session] : [envelope, session];
      payloads.set(session, fragments);
    }
    return fragments;
  };
}

export function sessionMessageActivity(message: unknown, runId?: string) {
  if (!isRecord(message)) {
    return undefined;
  }
  if (message.role === "user") {
    return { messageRole: "user" };
  }
  return runId || readSessionTranscriptRunId(message) ? { messageHasRun: true } : undefined;
}

export function prepareSessionEventProjection(
  projection: SessionRowProjection,
  read?: SessionRowReadView,
  prepared?: {
    ancestors?: ReturnType<SessionRowProjection["ancestorRows"]>;
    encodeMessage?: true;
    reuseEnvelope?: true;
    omitMessage?: (client: GatewayClient) => boolean;
    skipRosterFrame?: (client: GatewayClient) => boolean;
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
      string | SessionRow,
      {
        row: GatewaySessionRow;
        rowFields?: string[];
        rowFieldIndices?: Map<string, number>;
        envelope?: PublicationEnvelope;
        ancestors: ReturnType<typeof prepareSessionAncestor>[] | undefined;
        hiddenAncestors: Array<{ key: string; histories: Map<object, object> }>;
        ancestorInvalidations: Map<object, object> | undefined;
        deliveries: Array<WeakMap<object, PublicationDelivery>>;
        sessionEncodings: Map<string, Buffer>;
      }
    >();
    const audiences: Array<typeof contentAudiences | undefined> = [];
    const diff = createSessionRowDeltaDiffer();
    const rowMemo = new WeakMap<
      SessionRow,
      { fields?: SessionRowDeltaFields; json?: string; bytes?: Buffer }
    >();
    const memoForRow = (row: SessionRow) => {
      let memo = rowMemo.get(row);
      if (!memo) {
        memo = {};
        rowMemo.set(row, memo);
      }
      return memo;
    };
    const serializeRow = (row: SessionRow) => (memoForRow(row).json ??= JSON.stringify(row));
    const encodeAncestor =
      serializeMessage && prepared?.omitMessage
        ? (row: SessionRow) => (memoForRow(row).bytes ??= Buffer.from(serializeRow(row)))
        : undefined;
    const publicationRows = {
      fields: (row: SessionRow, primary: boolean) =>
        (memoForRow(row).fields ??= prepareSessionRowDeltaFields(
          row,
          primary ? record.materialized.publicationIdentity : undefined,
        )),
      serialize: serializeRow,
    };
    const envelopeFields: [string, unknown][] = [];
    let revision = projection.state.revision;
    let accessRevision = readGatewayAccessRevision();
    let factsRevision: number | undefined;
    const runProjector = connection.createRunProjector();
    return (client) => {
      if (
        prepared?.skipRosterFrame?.(client) ||
        (prepared?.controlUiOnly && !isControlUiClient(client.connect.client))
      ) {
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
        const ancestorRowIds: number[] | undefined =
          reuseEnvelope && ancestors?.length ? [] : undefined;
        const ancestorRows = ancestors?.every((ancestor) => projection.isCurrent(ancestor))
          ? ancestors.flatMap((ancestor) => {
              const presented = presentation.present(ancestor, enrichment, "readable");
              if (!presented) {
                hiddenAncestors.push({ key: ancestor.key, histories: new Map() });
                return [];
              }
              ancestorRowIds?.push(sessionRowId(presented));
              return [prepareSessionAncestor(presented)];
            })
          : undefined;
        const contentKey = !reuseEnvelope
          ? undefined
          : !ancestors?.length
            ? row
            : JSON.stringify([
                sessionRowId(row),
                ancestorRows && ancestorRowIds,
                hiddenAncestors.map((ancestor) => ancestor.key),
              ]);
        audience = (contentKey === undefined ? undefined : contentAudiences.get(contentKey)) ?? {
          row,
          ancestors: ancestorRows,
          hiddenAncestors,
          ancestorInvalidations: ancestorRows ? undefined : new Map(),
          deliveries: [],
          sessionEncodings: new Map(),
        };
        if (contentKey !== undefined) {
          contentAudiences.set(contentKey, audience);
        }
        displayAudiences.set(audienceKey, audience);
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
      const rosterOnly = prepared?.omitMessage?.(client);
      const omitMessage = event === "session.message" && rosterOnly;
      const roster = rowDeltas && rosterOnly && audience.ancestors?.length;
      const deliveries = (audience.deliveries[roster ? 2 : rowDeltas ? 1 : 0] ??= new WeakMap<
        object,
        PublicationDelivery
      >());
      let delivery = deliveries.get(references.history);
      if (!delivery) {
        const { row } = audience;
        const plan = references.prepareDelivery(
          row,
          audience.ancestors,
          ancestorRevision,
          rowDeltas ? diff : undefined,
          event !== "sessions.changed" || source.reason !== "activity-summary",
          publicationRows,
          roster ? "roster" : "primary",
        );
        const envelope: PublicationEnvelope = audience.envelope ?? {
          variants: [],
          payload: {
            ...base,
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
        if (Object.hasOwn(envelope.payload, "sidebarParentKey")) {
          envelope.payload.sidebarParentKey = row.sidebarParentKey ?? null;
          envelope.payload.sidebarRoot = row.sidebarRoot ?? false;
        }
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
              const sessionJSON = serializeDeliveredRow(row, plan.rows, 0, serializeRow);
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
      const variant = Number(fieldRefs) + (omitMessage ? 2 : 0);
      let projected = delivery.variants[variant];
      if (!projected) {
        const { row } = audience;
        const envelope = delivery.envelope;
        let template = envelope.variants[variant];
        if (!template) {
          let refs = fieldRefs ? envelope.fieldRefs : undefined;
          if (fieldRefs && !refs) {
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
            if (omitMessage && !base.runId) {
              Object.assign(wirePayload, sessionMessageActivity(base.message));
            }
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
                    serializeRow,
                    encodeAncestor,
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
