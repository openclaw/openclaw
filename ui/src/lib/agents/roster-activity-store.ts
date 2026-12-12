import { SESSIONS_LIST_TRANSCRIPT_LIMIT } from "../../../../src/shared/session-list-limits.ts";
import type { SessionsListResult } from "../../api/types.ts";
import type { ApplicationContext } from "../../app/context.ts";
import { gatewayPresentationScope } from "../../app/gateway-presentation-scope.ts";
import { hasOperatorSelfReadAccess } from "../../app/operator-access.ts";
import { t } from "../../i18n/index.ts";
import { formatUiError } from "../format-error.ts";
import { createGatewaySetSyncLifecycle } from "../gateway-set-sync-lifecycle.ts";
import type {
  SessionCapability,
  SessionConnectionScope,
  SessionListSnapshot,
  SessionListScope,
} from "../sessions/session-capability.ts";
import { selectableAgentsList } from "./display.ts";
import { agentRosterCards } from "./roster-activity.ts";

type RosterContext = Pick<ApplicationContext, "gateway" | "agents" | "agentIdentity" | "sessions">;
type RosterActivitySnapshot = {
  readonly cards: ReadonlyArray<Readonly<ReturnType<typeof agentRosterCards>[number]>>;
  readonly result: SessionsListResult | null;
  readonly involvingMe: boolean;
  readonly membershipReady: boolean;
  readonly loading: boolean;
  readonly error: string | null;
  readonly subscriptionError: string | null;
};
type RosterBinding = {
  connection: SessionConnectionScope;
  query: SessionListScope;
  rowsOnly: boolean;
  observation?: ReturnType<SessionCapability["observeList"]>;
  snapshot: SessionListSnapshot;
  requested: boolean;
  metadataLoading: boolean;
  metadataError: string | null;
  request?: Promise<void>;
};

const emptySnapshot: RosterActivitySnapshot = {
  cards: [],
  result: null,
  involvingMe: false,
  membershipReady: false,
  loading: false,
  error: null,
  subscriptionError: null,
};
const stores = new WeakMap<SessionCapability, RosterActivityStore>();
const ROSTER_SESSION_LIMIT = 300;

export function rosterActivityStore(context: RosterContext): RosterActivityStore {
  let store = stores.get(context.sessions);
  if (!store) {
    store = new RosterActivityStore(context);
    stores.set(context.sessions, store);
  }
  return store;
}

class RosterActivityStore {
  private current = emptySnapshot;
  private readonly listeners = new Map<() => void, boolean>();
  private readonly observation: ReturnType<typeof createGatewaySetSyncLifecycle>;
  private binding: RosterBinding | null = null;
  private involvingMe = false;
  private client: RosterContext["gateway"]["snapshot"]["client"];
  private presentationKey: number;

  constructor(private readonly context: RosterContext) {
    this.client = context.gateway.snapshot.client;
    this.presentationKey = gatewayPresentationScope(context.gateway).key;
    let cleanups: Array<() => void> = [];
    this.observation = createGatewaySetSyncLifecycle(context.gateway, {
      sync: () => this.synchronize(),
      onSnapshot: () => this.synchronize(),
      onAttach: () => {
        cleanups = [
          // Visible consumers share this capability-owned all-agent window and metadata projection.
          context.agents.subscribe(() => this.project()),
          // Identity receipts update names and avatars in the shared roster snapshot.
          context.agentIdentity.subscribe(() => this.project()),
          // Session observer failures propagate through the shared roster snapshot.
          context.sessions.subscribe(() => {
            if (this.current.subscriptionError !== context.sessions.eventSubscriptionError) {
              this.project();
            }
          }),
        ];
      },
      onDetach: () => {
        cleanups.forEach((stop) => stop());
        cleanups = [];
        this.retire();
        this.publish({ ...emptySnapshot, involvingMe: this.involvingMe });
      },
    });
  }

  get snapshot(): RosterActivitySnapshot {
    return this.current;
  }

  subscribe(listener: () => void, { rowsOnly = false } = {}): () => void {
    const notify = () => listener();
    this.listeners.set(notify, rowsOnly);
    if (this.listeners.size === 1) {
      this.observation.attach();
    }
    this.synchronize();
    return () => {
      this.listeners.delete(notify);
      if (this.listeners.size === 0) {
        this.observation.detach();
      } else {
        this.synchronize();
      }
    };
  }

  private publish(snapshot: RosterActivitySnapshot) {
    this.current = snapshot;
    for (const listener of Array.from(this.listeners.keys())) {
      listener();
    }
  }

  private project() {
    const binding = this.binding;
    if (!binding || !this.isCurrent(binding)) {
      this.publish({ ...this.current, loading: false });
      return;
    }
    const { loading, error } = binding.snapshot;
    const result = binding.snapshot.result ?? this.current.result;
    this.publish({
      result,
      involvingMe: this.involvingMe,
      membershipReady:
        binding.snapshot.readSucceeded === true &&
        !loading &&
        (binding.snapshot.pagination?.hasMore !== true ||
          binding.snapshot.pagination.count >= ROSTER_SESSION_LIMIT),
      loading: binding.metadataLoading || loading,
      error: binding.metadataError ?? error,
      subscriptionError: this.context.sessions.eventSubscriptionError,
      cards: binding.rowsOnly
        ? []
        : agentRosterCards(
            this.context.agents.state.agentsList ?? undefined,
            result?.sessions.filter((row) => row.archived !== true) ?? [],
            (id) => this.context.agentIdentity.get(id),
          ),
    });
  }

  private isCurrent(binding: RosterBinding): boolean {
    return (
      this.binding === binding && this.context.sessions.isConnectionScopeCurrent(binding.connection)
    );
  }

  private retire() {
    const previous = this.binding;
    this.binding = null;
    previous?.observation?.dispose();
  }

  private synchronize() {
    if (this.listeners.size === 0) {
      return;
    }
    const client = this.context.gateway.snapshot.client;
    const presentationKey = gatewayPresentationScope(this.context.gateway).key;
    const accessLost =
      this.context.gateway.snapshot.phase === "connected" &&
      !hasOperatorSelfReadAccess(this.context.gateway.snapshot.hello?.auth ?? null);
    if (client !== this.client || presentationKey !== this.presentationKey || accessLost) {
      this.client = client;
      this.presentationKey = presentationKey;
      this.retire();
      this.publish({ ...emptySnapshot, involvingMe: this.involvingMe });
    }
    if (accessLost) {
      return;
    }
    const rowsOnly = [...this.listeners.values()].every(Boolean);
    if (this.binding && (!this.isCurrent(this.binding) || this.binding.rowsOnly !== rowsOnly)) {
      this.retire();
    }
    const connection = this.context.sessions.captureConnectionScope();
    if (!connection) {
      this.project();
      return;
    }
    if (!this.binding) {
      const binding: RosterBinding = {
        connection,
        rowsOnly,
        query: {
          source: "agent-roster",
          rowMode: "sidebar",
          ...(rowsOnly
            ? { backgroundOnly: true }
            : {
                includeDerivedTitles: true,
                includeLastMessage: true,
                pageSize: SESSIONS_LIST_TRANSCRIPT_LIMIT,
              }),
          archivedFilter: "all",
          involvingMe: this.involvingMe,
          excludeDock: true,
          limit: ROSTER_SESSION_LIMIT,
        },
        snapshot: { result: null, agentId: null, loading: false, error: null },
        requested: false,
        metadataLoading: false,
        metadataError: null,
      };
      this.binding = binding;
      // The capability owns one bounded window, including its enriched pages,
      // mutation receipts, event reconciliation, and refresh pacing.
      binding.observation = this.context.sessions.observeList(binding.query, (snapshot) => {
        if (this.isCurrent(binding)) {
          binding.snapshot = snapshot;
          this.project();
        }
      });
    }
    if (!this.binding.requested && this.visible()) {
      void this.refreshBinding(this.binding);
    }
  }

  setInvolvingMe(involvingMe: boolean) {
    if (this.involvingMe !== involvingMe) {
      this.involvingMe = involvingMe;
      this.retire();
      this.publish({ ...emptySnapshot, involvingMe });
      this.synchronize();
    }
  }

  private visible() {
    return typeof document === "undefined" || document.visibilityState !== "hidden";
  }

  refresh(): Promise<void> {
    this.synchronize();
    return this.binding && this.visible() ? this.refreshBinding(this.binding) : Promise.resolve();
  }

  wake() {
    this.synchronize();
    if (this.binding) {
      this.context.sessions.wakeList(this.binding.query);
    }
  }

  private refreshBinding(binding: RosterBinding): Promise<void> {
    if (binding.request) {
      return binding.request;
    }
    const initial = !binding.requested;
    binding.requested = true;
    binding.metadataLoading = !binding.rowsOnly;
    binding.metadataError = null;
    binding.request = Promise.resolve()
      .then(async () => {
        if (!this.isCurrent(binding) || !this.visible()) {
          binding.metadataLoading = false;
          binding.requested = false;
          if (this.isCurrent(binding)) {
            this.project();
          }
          return;
        }
        // Membership has no dependency on agent display metadata. Keep its single
        // managed window moving while names and avatars hydrate independently.
        const membership = (
          initial
            ? this.context.sessions.refreshList(binding.query)
            : binding.observation?.refresh()
        )?.catch(() => undefined);
        if (binding.rowsOnly) {
          return membership;
        }
        try {
          const raw = await this.context.agents.ensureList();
          if (!this.isCurrent(binding)) {
            return;
          }
          if (!raw) {
            throw new Error(this.context.agents.state.agentsError ?? t("agentsHome.loadFailed"));
          }
          await this.context.agentIdentity.ensure(
            selectableAgentsList(raw).agents.map(({ id }) => id),
          );
        } catch (error) {
          if (this.isCurrent(binding)) {
            binding.metadataError = formatUiError(error, t("agentsHome.loadFailed"));
          }
        } finally {
          binding.metadataLoading = false;
          if (this.isCurrent(binding)) {
            this.project();
          }
          await membership;
        }
      })
      .finally(() => {
        binding.request = undefined;
      });
    this.project();
    return binding.request;
  }
}
