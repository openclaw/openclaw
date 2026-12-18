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
  let latest: Activity | undefined;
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
  function show(item: Activity) {
    const { sessionKey, sessionId, lifecycleRevision, agentId, name, state, run } = item;
    notify?.({ sessionKey, sessionId, lifecycleRevision, agentId, name, state });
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
      !presented ||
      !visible ||
      !sessionKey ||
      event.sessionKey !== sessionKey ||
      (event.agentId !== undefined && event.agentId !== agentId) ||
      (sessionId && event.sessionId !== undefined && event.sessionId !== sessionId) ||
      (lifecycleRevision &&
        event.lifecycleRevision !== undefined &&
        event.lifecycleRevision !== lifecycleRevision)
    ) {
      return;
    }
    const run = JSON.stringify([agentId, sessionKey, runId]);
    const generation = { sessionId, lifecycleRevision };
    if (data.phase !== "start") {
      if (latest?.run === run && latest.call === call && sameGeneration(latest, generation)) {
        latest.state = data.isError === true ? "failed" : "finished";
        if (wasHandled(run, latest)) {
          show(latest);
          latest = undefined;
        }
      }
      return;
    }
    const name = data.name;
    if (typeof name !== "string" || !name) {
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
      remember(run, generation);
      latest = undefined;
      return;
    }
    const item: Activity = {
      sessionKey,
      agentId,
      run,
      call,
      sessionId,
      lifecycleRevision,
      name: name.slice(0, 80),
      state: "running",
    };
    if (active(placement) || names.has(name)) {
      latest = item;
      show(item);
      return;
    }
    if (placement || !lookup || wasHandled(run, generation)) {
      return;
    }
    latest = item;
    if (resolution?.run !== run || !sameGeneration(resolution.generation, generation)) {
      resolution = { run, generation, response: lookup(sessionKey) };
    }
    void resolution.response
      .then((value) => {
        if (latest !== item || wasHandled(run, item) || !record(value) || !record(value.session)) {
          return;
        }
        const view = current();
        if (
          view.sessionKey !== sessionKey ||
          view.agentId !== agentId ||
          !view.presented ||
          !view.visible ||
          !sameGeneration(view, item) ||
          (view.lifecycleRevision && view.lifecycleRevision !== value.session.lifecycleRevision) ||
          (lifecycleRevision && value.session.lifecycleRevision !== lifecycleRevision) ||
          (sessionId && sessionId !== value.session.sessionId) ||
          (view.sessionId && view.sessionId !== value.session.sessionId)
        ) {
          return;
        }
        if (active(view.placement ?? value.session.placement)) {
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
      .catch(() => {});
  };
}
