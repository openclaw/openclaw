import type { OpenClawConfig } from "../config/types.openclaw.js";
import { emitTrustedDiagnosticEvent } from "../infra/diagnostic-events.js";
import { MAX_SESSION_ROW_AUDIENCES } from "../shared/session-list-limits.js";
import { SessionListViewCache, sessionRowFactEncodingBytes } from "./session-list-view-cache.js";
import type { createSessionMembershipProjection } from "./session-membership-projection.js";
import type * as records from "./session-row-projection-record.js";
import type { createSessionRowProjectionRevisions } from "./session-row-projection-revisions.js";
import { sessionRowEncodingBytes } from "./session-row-serialization.js";
import type { SessionSharingTarget } from "./session-sharing-policy.js";
import type { SessionListRowContext } from "./session-utils-contracts.js";
import type { GatewaySessionRow } from "./session-utils.types.js";

export type SessionRowView = {
  facts: readonly unknown[];
  row: Readonly<GatewaySessionRow>;
  modelRows?: Readonly<GatewaySessionRow>[];
};

export function retainSessionRowView(
  views: Map<string, SessionRowView[]>,
  signature: string,
  view: SessionRowView,
) {
  const variants = views.get(signature);
  if (!variants) {
    views.set(signature, [view]);
    return;
  }
  // A live shared row can outlast many distinct child visibility combinations.
  if (variants.length === MAX_SESSION_ROW_AUDIENCES) {
    variants.shift();
  }
  variants.push(view);
}

type Publication = {
  factsRevision: number;
  rows: WeakMap<
    records.MaterializedRow["materialized"],
    {
      facts: readonly unknown[];
      views: Map<string, SessionRowView[]>;
      previousViews?: WeakRef<Map<string, SessionRowView[]>>;
      target: SessionSharingTarget;
    }
  >;
  previousViews: WeakMap<
    records.MaterializedRow["materialized"]["publicationIdentity"],
    WeakRef<Map<string, SessionRowView[]>>
  >;
  lists: SessionListViewCache;
};
export type PublicationView = () => Publication;

type PublicationProjection = Pick<
  ReturnType<typeof createSessionRowProjectionRevisions>,
  "onSelectionChange" | "onFactsChange"
> &
  Pick<ReturnType<typeof createSessionMembershipProjection>, "onMembershipChange"> & {
    state: {
      cfg: OpenClawConfig;
      revision: object | undefined;
      rowContext: Pick<SessionListRowContext, "identityProjection">;
    };
  };
const publications = new WeakMap<
  PublicationProjection,
  {
    revision: object | undefined;
    cfg: OpenClawConfig;
    identityRevision: object | undefined;
  } & Publication
>();

export function unlistedSessionRowEncodingBytes(
  projection: PublicationProjection,
  rows: Iterable<records.Row>,
): number {
  const publication = publications.get(projection);
  if (!publication) {
    return 0;
  }
  const seen = new Set<GatewaySessionRow>();
  let bytes = 0;
  const addEncodingBytes = (row: GatewaySessionRow) => {
    if (!publication.lists.accountsForRowEncoding(row) && !seen.has(row)) {
      seen.add(row);
      bytes += sessionRowEncodingBytes(row) + sessionRowFactEncodingBytes(row, false);
    }
  };
  for (const { materialized } of rows) {
    const view = materialized && publication.rows.get(materialized);
    if (view) {
      for (const variants of view.views.values()) {
        for (const { row, modelRows } of variants) {
          addEncodingBytes(row);
          modelRows?.forEach(addEncodingBytes);
        }
      }
    }
  }
  return bytes;
}

/** Retained comparison witnesses follow the projection lifecycle, independently of readers. */
export function prepareSessionRowPublicationView(
  projection: PublicationProjection,
): PublicationView {
  return () => {
    const { revision, cfg, rowContext } = projection.state;
    const identityRevision = rowContext.identityProjection?.revision;
    let publication = publications.get(projection);
    if (!publication) {
      publication = {
        revision,
        cfg,
        identityRevision,
        factsRevision: 0,
        rows: new WeakMap(),
        previousViews: new WeakMap(),
        lists: new SessionListViewCache(),
      };
      publications.set(projection, publication);
      const retained = publication;
      projection.onMembershipChange(() => retained.lists.invalidateSelections(true));
      projection.onSelectionChange((change) => {
        if (change.kind === "reset") {
          if (retained.lists.hasRowBaselines()) {
            emitTrustedDiagnosticEvent({
              type: "sessions.list.baseline.retired",
              cause: "selection-reset",
            });
          }
          retained.lists.clear();
          return;
        }
        if (change.factsChanged === false) {
          return;
        }
        // Unaffected immutable vectors remain comparison witnesses after selection retires.
        retained.revision = undefined;
        retained.lists.invalidateSelections();
      });
      projection.onFactsChange((change) => {
        retained.factsRevision++;
        // Facts can change without retiring the view (for example, broad run activity).
        // Keep its comparison history; selection/config/identity resets still retire the view.
        retained.lists.invalidateRows(change.kind === "reset" ? undefined : change.key);
      });
    } else {
      // Exact row publications cannot mask a preceding profile/configuration invalidation.
      if (publication.cfg !== cfg || publication.identityRevision !== identityRevision) {
        if (publication.lists.hasRowBaselines()) {
          emitTrustedDiagnosticEvent({
            type: "sessions.list.baseline.retired",
            cause: publication.cfg !== cfg ? "config" : "identity",
          });
        }
        publication.lists.clear();
      } else if (publication.revision !== undefined && publication.revision !== revision) {
        // A new selection cannot make frozen, previously served rows unsafe to compare.
        publication.lists.invalidateSelections();
      }
      publication.revision = revision;
      publication.cfg = cfg;
      publication.identityRevision = identityRevision;
    }
    return publication;
  };
}
