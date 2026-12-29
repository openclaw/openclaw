import { SESSIONS_LIST_TRANSCRIPT_LIMIT } from "../../../../src/shared/session-list-limits.ts";
import type { SessionsListResult } from "../../api/types.ts";
import { pendingReconnectReply } from "../../app/connection-bootstrap.ts";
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
  readonly agentIds: readonly string[];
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
  observation?: ReturnType<SessionCapability["observeList"]>;
  snapshot: SessionListSnapshot;
  requested: boolean;
  waitingForReply?: boolean;
  metadataLoading: boolean;
  metadataError: string | null;
  request?: Promise<void>;
};

const emptySnapshot: RosterActivitySnapshot = {
  agentIds: [],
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
  private readonly listeners = new Set<() => void>();
  private readonly observation: ReturnType<typeof createGatewaySetSyncLifecycle>;
  binding: RosterBinding | null = null;
  private involvingMe = false;
  private client: RosterContext["gateway"]["snapshot"]["client"];
  private presentationKey: number;
  private detached?: { connection: SessionConnectionScope; result: SessionsListResult };

  constructor(private readonly context: RosterContext) {
    this.client = context.gateway.snapshot.client;
    this.presentationKey = gatewayPresentationScope(context.gateway).key;
    let cleanups: Array<() => void> = [];
    this.observation = createGatewaySetSyncLifecycle(context.gateway, {
      sync: () => this.synchronize(),
      onSnapshot: () => this.synchronize(),
      onAttach: () => {
        cleanups = [
          context.agents.subscribe(() => this.project()),
          context.agentIdentity.subscribe(() => this.project()),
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
        const connection = this.binding?.connection;
        const { result } = this.current;
        this.retire();
        if (connection && result) {
          this.detached = { connection, result };
        }
        this.publish({ ...emptySnapshot, involvingMe: this.involvingMe });
      },
    });
  }

  get snapshot(): RosterActivitySnapshot {
    return this.current;
  }

  subscribe(listener: () => void): () => void {
    const notify = () => listener();
    this.listeners.add(notify);
    if (this.listeners.size === 1) {
      this.observation.attach();
      this.synchronize();
    }
    return () => {
      if (this.listeners.delete(notify) && this.listeners.size === 0) {
        this.observation.detach();
      }
    };
  }

  private publish(snapshot: RosterActivitySnapshot) {
    this.current = snapshot;
    for (const listener of Array.from(this.listeners)) {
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
    const cards = agentRosterCards(
      this.context.agents.state.agentsList ?? undefined,
      result?.sessions ?? [],
      (id) => this.context.agentIdentity.get(id),
      result?.agentActivity,
      result?.activityExclusions?.keys(),
    );
    // Activity can replace every card without changing the ordered roster used by sidebar memos.
    const previous = this.current.agentIds;
    const agentIds =
      cards.length === previous.length && cards.every((card, index) => card.id === previous[index])
        ? previous
        : cards.map((card) => card.id);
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
      cards,
      agentIds,
    });
  }

  private isCurrent(binding: RosterBinding): boolean {
    return (
      this.binding === binding && this.context.sessions.isConnectionScopeCurrent(binding.connection)
    );
  }

  private retire() {
    this.detached = undefined;
    const previous = this.binding;
    this.binding = null;
    previous?.observation?.dispose();
  }

  synchronize() {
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
    if (this.binding && !this.isCurrent(this.binding)) {
      this.retire();
    }
    const connection = this.context.sessions.captureConnectionScope();
    if (!connection) {
      this.project();
      return;
    }
    if (!this.binding) {
      // Reopen with the previous rows, not their membership authority or subscriptions.
      const previous = this.detached;
      this.detached = undefined;
      if (previous && this.context.sessions.isConnectionScopeCurrent(previous.connection)) {
        this.current = { ...this.current, result: previous.result };
      }
      const binding: RosterBinding = {
        connection,
        query: {
          source: "agent-roster",
          rowMode: "sidebar",
          includeDerivedTitles: true,
          includeLastMessage: true,
          includeAgentActivity: true,
          archivedFilter: "all",
          involvingMe: this.involvingMe,
          excludeDock: true,
          limit: ROSTER_SESSION_LIMIT,
          pageSize: SESSIONS_LIST_TRANSCRIPT_LIMIT,
        },
        snapshot: { result: null, agentId: null, loading: false, error: null },
        requested: false,
        metadataLoading: false,
        metadataError: null,
      };
      this.binding = binding;
      binding.observation = this.context.sessions.observeList(binding.query, (snapshot) => {
        if (this.isCurrent(binding)) {
          binding.snapshot = snapshot;
          this.project();
        }
      });
    }
    const binding = this.binding;
    if (!binding.requested && this.visible()) {
      const reply = pendingReconnectReply(connection.client);
      if (!reply) {
        void this.refreshBinding(binding);
      } else if (!binding.waitingForReply) {
        binding.waitingForReply = true;
        void reply.then((resume) => {
          if (resume && this.isCurrent(binding) && !binding.requested && this.visible()) {
            void this.refreshBinding(binding);
          }
        });
      }
    }
  }

  setInvolvingMe(involvingMe: boolean) {
    if (this.involvingMe !== involvingMe) {
      this.involvingMe = involvingMe;
      this.retire();
      this.publish({ ...emptySnapshot, involvingMe });
      void this.refresh();
    }
  }

  /** Set by an app badge, which needs this list even when its window is behind another app. */
  background = false;

  private visible() {
    return (
      this.background || typeof document === "undefined" || document.visibilityState !== "hidden"
    );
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
    binding.metadataLoading = true;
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
        const membership = (
          initial
            ? this.context.sessions.refreshList(binding.query)
            : binding.observation?.refresh()
        )?.catch(() => undefined);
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
