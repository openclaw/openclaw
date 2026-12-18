import { consoleTools } from "../src/console/catalog.js";
import { record } from "../src/console/lease.js";

const names = new Set(["crabbox", ...consoleTools.map((t) => t.name)]);
type Target = { agentId: string; sessionKey: string };
type Conversation = Target & { sessionId?: string; lifecycleRevision?: string };
type View = Conversation & {
  presented: boolean;
  visible: boolean;
  placement: unknown;
};
export type ToolActivity = Conversation & {
  name: string;
  state: "running" | "finished" | "failed";
};
type Activity = ToolActivity & { call: string; run: string };
type Generation = Pick<Conversation, "sessionId" | "lifecycleRevision">;
function sameGeneration(a: Generation, b: Generation) {
  return (
    (!a.sessionId || !b.sessionId || a.sessionId === b.sessionId) &&
    (!a.lifecycleRevision || !b.lifecycleRevision || a.lifecycleRevision === b.lifecycleRevision)
  );
}
export function activityForSession(
  value: ToolActivity | undefined,
  current: { sessionKey: string; agentId?: string; sessionId?: string; lifecycleRevision?: string },
) {
  return value?.sessionId &&
    value.lifecycleRevision &&
    value.sessionKey === current.sessionKey &&
    value.agentId === current.agentId &&
    value.sessionId === current.sessionId &&
    value.lifecycleRevision === current.lifecycleRevision
    ? value
    : undefined;
}
function active(value: unknown) {
  return record(value) && value.providerId === "crabbox" && value.state === "active";
}

export function watchCrabboxCalls(
  current: () => View,
  open: (target: Target) => void,
  notify?: (activity: ToolActivity) => void,
  lookup?: (key: string) => Promise<unknown>,
) {
  const handled = new Map<string, Generation>();
  const candidates = new Set<Activity>();
  let accepted: Activity | undefined;
  let resolution: { run: string; generation: Generation; response: Promise<unknown> } | undefined;
  function wasHandled(run: string, generation: Generation) {
    const previous = handled.get(run);
    return previous !== undefined && sameGeneration(previous, generation);
  }
  function remember(run: string, { sessionId, lifecycleRevision }: Generation) {
    handled.set(run, { sessionId, lifecycleRevision });
    if (handled.size > 64) {
      const first = handled.keys().next();
      if (!first.done) {
        handled.delete(first.value);
      }
    }
  }
  function report({ sessionKey, sessionId, lifecycleRevision, agentId, name, state }: Activity) {
    notify?.({ sessionKey, sessionId, lifecycleRevision, agentId, name, state });
  }
  function show(item: Activity) {
    const { sessionKey, agentId, run } = item;
    for (const candidate of candidates) {
      candidates.delete(candidate);
      if (candidate === item) {
        break;
      }
    }
    accepted = item.state === "running" ? item : undefined;
    report(item);
    if (!wasHandled(run, item)) {
      remember(run, item);
      open({ sessionKey, agentId });
    }
  }
  return (event: unknown) => {
    if (!record(event) || !record(event.data) || typeof event.runId !== "string" || !event.runId) {
      return;
    }
    const { data, runId } = event;
    if (
      (event.stream !== "tool" && !(event.stream === "item" && data.kind === "tool")) ||
      data.display === false
    ) {
      return;
    }
    const call = data.toolCallId ?? data.itemId;
    if (
      typeof call !== "string" ||
      !call ||
      !(data.phase === "start" || data.phase === "result" || data.phase === "end")
    ) {
      return;
    }
    const { sessionKey, agentId, presented, visible, placement, sessionId, lifecycleRevision } =
      current();
    if (
      !sessionKey ||
      event.sessionKey !== sessionKey ||
      (event.agentId !== undefined && event.agentId !== agentId) ||
      (event.sessionId !== undefined &&
        (typeof event.sessionId !== "string" || !event.sessionId)) ||
      (event.lifecycleRevision !== undefined &&
        (typeof event.lifecycleRevision !== "string" || !event.lifecycleRevision))
    ) {
      return;
    }
    const supplied = { sessionId: event.sessionId, lifecycleRevision: event.lifecycleRevision };
    if (!sameGeneration({ sessionId, lifecycleRevision }, supplied)) {
      return;
    }
    const run = JSON.stringify([agentId, sessionKey, runId]);
    const generation = {
      sessionId: sessionId ?? supplied.sessionId,
      lifecycleRevision: lifecycleRevision ?? supplied.lifecycleRevision,
    };
    if (data.phase !== "start") {
      const state = data.isError === true ? "failed" : "finished";
      const matches = (item: Activity) =>
        item.run === run && item.call === call && sameGeneration(item, generation);
      if (accepted && matches(accepted)) {
        report({ ...accepted, state });
        accepted = undefined;
      }
      for (const candidate of candidates) {
        if (matches(candidate)) {
          candidate.state = state;
        }
      }
      return;
    }
    const name = data.name;
    if (!presented || !visible || typeof name !== "string" || !name) {
      return;
    }
    const args = record(data.args) ? data.args : {};
    if (
      name === "screen" ||
      name === "portal" ||
      name === "computer" ||
      args.presentation === "desktop" ||
      args.presentation === "portal"
    ) {
      for (const candidate of candidates) {
        if (
          candidate.sessionKey === sessionKey &&
          candidate.agentId === agentId &&
          sameGeneration(candidate, generation)
        ) {
          candidates.delete(candidate);
          remember(candidate.run, candidate);
        }
      }
      remember(run, generation);
      return;
    }
    const item: Activity = {
      sessionKey,
      agentId,
      run,
      call,
      ...generation,
      name: name.slice(0, 80),
      state: "running",
    };
    const explicit = names.has(name);
    const verifyIdentity =
      (!sessionId && supplied.sessionId) || (!lifecycleRevision && supplied.lifecycleRevision);
    if ((active(placement) || explicit) && !verifyIdentity) {
      show(item);
      return;
    }
    if ((placement && !active(placement) && !explicit) || !lookup || wasHandled(run, generation)) {
      return;
    }
    candidates.add(item);
    if (candidates.size > 64) {
      const oldest = candidates.values().next();
      if (!oldest.done) {
        candidates.delete(oldest.value);
      }
    }
    if (resolution?.run !== run || !sameGeneration(resolution.generation, generation)) {
      resolution = { run, generation, response: lookup(sessionKey) };
    }
    void resolution.response
      .then((value) => {
        if (!candidates.has(item) || !record(value) || !record(value.session)) {
          return;
        }
        const view = current();
        const resolved = value.session;
        if (
          view.sessionKey !== sessionKey ||
          view.agentId !== agentId ||
          !view.presented ||
          !view.visible ||
          (value.session.key !== undefined && value.session.key !== sessionKey) ||
          (value.session.agentId !== undefined && value.session.agentId !== agentId) ||
          ![view, item].every(
            (scope) =>
              (!scope.sessionId || scope.sessionId === resolved.sessionId) &&
              (!scope.lifecycleRevision || scope.lifecycleRevision === resolved.lifecycleRevision),
          )
        ) {
          return;
        }
        if (explicit || active(view.placement ?? value.session.placement)) {
          if (
            typeof value.session.sessionId === "string" &&
            typeof value.session.lifecycleRevision === "string"
          ) {
            item.sessionId = value.session.sessionId;
            item.lifecycleRevision = value.session.lifecycleRevision;
          }
          show(item);
        }
      })
      .catch(() => {})
      .finally(() => {
        candidates.delete(item);
      });
  };
}
