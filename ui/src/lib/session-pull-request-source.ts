import type { SessionCatalogPullRequestSummary } from "../../../packages/gateway-protocol/src/schema/sessions-catalog.js";
import type {
  ControlUiSessionPullRequest,
  ControlUiSessionPullRequests,
  ControlUiSessionPullRequestSnapshot,
} from "../../../src/gateway/control-ui-contract.js";
import type { ApplicationGateway } from "../app/gateway.ts";
import { primarySessionPullRequest } from "./session-pull-request-presentation.ts";
export function sessionGitHubRepository(
  snapshot: ControlUiSessionPullRequests | undefined,
): { owner: string; repo: string } | null {
  const repository = snapshot?.repository ?? snapshot?.branch ?? snapshot?.pullRequests[0];
  return repository ? { owner: repository.owner, repo: repository.repo } : null;
}

export function summarizeSessionPullRequests(
  pullRequests: readonly ControlUiSessionPullRequest[],
  previous?: SessionCatalogPullRequestSummary,
): SessionCatalogPullRequestSummary | undefined {
  const current = primarySessionPullRequest(pullRequests);
  if (!current) {
    return undefined;
  }
  const numbers = [...new Set(pullRequests.map((pullRequest) => pullRequest.number))]
    .slice(0, 20)
    .toSorted((left, right) => left - right);
  return previous?.state === current.state && previous.numbers.join(",") === numbers.join(",")
    ? previous
    : { numbers, state: current.state };
}

export type SessionPullRequestSnapshotStore = {
  watch: (
    owner: object,
    sessionKeys: readonly string[],
    options?: { foreground?: boolean; passive?: boolean; automatic?: boolean },
  ) => void;
  unwatch: (owner: object) => void;
  load: (
    owner: object,
    sessionKey: string,
  ) => Promise<ControlUiSessionPullRequestSnapshot | undefined>;
  refresh: (sessionKey: string, options?: { automatic?: boolean }) => boolean;
  get: (sessionKey: string) => ControlUiSessionPullRequestSnapshot | undefined;
  subscribe: (listener: () => void) => () => void;
};

const stores = new WeakMap<ApplicationGateway, SessionPullRequestSnapshotStore>();

const pending = new WeakMap<
  ApplicationGateway,
  Set<(store: SessionPullRequestSnapshotStore) => void>
>();
export function existingPullRequests(gateway: ApplicationGateway) {
  return stores.get(gateway);
}
type StoreFactory = (gateway: ApplicationGateway) => SessionPullRequestSnapshotStore;
let resolveStore: StoreFactory | undefined;

export function defineSessionPullRequests(create: StoreFactory) {
  const resolve = (gateway: ApplicationGateway) => {
    const existing = stores.get(gateway);
    if (existing) {
      return existing;
    }
    const store = create(gateway);
    stores.set(gateway, store);
    const waiting = pending.get(gateway);
    pending.delete(gateway);
    waiting?.forEach((start) => start(store));
    return store;
  };
  resolveStore = resolve;
  return resolve;
}

export function availablePullRequests(gateway: ApplicationGateway) {
  return resolveStore?.(gateway);
}

export function observePullRequests(gateway: ApplicationGateway, listener: () => void) {
  const store = stores.get(gateway);
  if (store) {
    return store.subscribe(listener);
  }
  const waiting =
    pending.get(gateway) ?? new Set<(store: SessionPullRequestSnapshotStore) => void>();
  pending.set(gateway, waiting);
  let stop: (() => void) | undefined;
  const start = (current: SessionPullRequestSnapshotStore) => {
    stop = current.subscribe(listener);
  };
  waiting.add(start);
  return () => {
    waiting.delete(start);
    stop?.();
  };
}
