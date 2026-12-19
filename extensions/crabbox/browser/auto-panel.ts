import { consoleTools, record } from "../console-shared.js";

const trackingLimit = 64;
const names = new Set(["crabbox", ...consoleTools.map((t) => t.name)]);
const generationFields = ["sessionId", "lifecycleRevision"] as const;
type Target = { agentId: string; sessionKey: string };
type Generation<T = string> = Partial<Record<(typeof generationFields)[number], T>>;
type Conversation = Target & Generation;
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

function compareGeneration(scope: Generation, known: Generation<unknown>) {
  let incomplete = false;
  for (const field of generationFields) {
    const required = scope[field];
    if (!required) {
      continue;
    }
    const actual = known[field];
    if (!actual) {
      incomplete = true;
    } else if (actual !== required) {
      return "conflict";
    }
  }
  return incomplete ? "incomplete" : "match";
}

function compatibleGeneration(a: Generation, b: Generation) {
  return compareGeneration(a, b) !== "conflict";
}

export function activityForSession(
  value: ToolActivity | undefined,
  current: Generation & { sessionKey: string; agentId?: string },
) {
  return value?.sessionId &&
    value.lifecycleRevision &&
    value.sessionKey === current.sessionKey &&
    value.agentId === current.agentId &&
    compareGeneration(value, current) === "match"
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
  const presentations = new Map<string, Set<Generation>>();
  const candidates = new Map<Activity, Promise<unknown>>();
  let accepted: Activity | undefined;
  let inactive: { run: string; generation: Generation } | undefined;
  function wasHandled(run: string, generation: Generation) {
    const previous = handled.get(run);
    return previous !== undefined && compatibleGeneration(previous, generation);
  }
  function remember(run: string, { sessionId, lifecycleRevision }: Generation) {
    handled.set(run, { sessionId, lifecycleRevision });
    if (handled.size > trackingLimit) {
      const first = handled.keys().next();
      if (!first.done) {
        handled.delete(first.value);
      }
    }
  }
  function deferFocus(run: string, generation: Generation) {
    const claims = presentations.get(run) ?? new Set<Generation>();
    claims.add(generation);
    if (claims.size > trackingLimit) {
      const first = claims.values().next();
      if (!first.done) {
        claims.delete(first.value);
      }
    }
    presentations.set(run, claims);
    if (presentations.size > trackingLimit) {
      const oldest = presentations.keys().next();
      if (!oldest.done) {
        presentations.delete(oldest.value);
      }
    }
  }
  function focusDecision(run: string, known: Generation) {
    const claims = presentations.get(run);
    if (!claims) {
      return "clear";
    }
    for (const claim of claims) {
      const match = compareGeneration(claim, known);
      if (match === "match") {
        return "preserve";
      }
      if (match === "conflict") {
        claims.delete(claim);
      }
    }
    if (claims.size > 0) {
      return "pending";
    }
    presentations.delete(run);
    return "clear";
  }
  function preserveFocus(run: string, generation: Generation) {
    remember(run, generation);
    for (const candidate of candidates.keys()) {
      if (candidate.run === run && compatibleGeneration(candidate, generation)) {
        candidates.delete(candidate);
      }
    }
  }
  function report({ sessionKey, sessionId, lifecycleRevision, agentId, name, state }: Activity) {
    notify?.({ sessionKey, sessionId, lifecycleRevision, agentId, name, state });
  }
  function show(item: Activity) {
    const { sessionKey, agentId, run } = item;
    for (const candidate of candidates.keys()) {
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
    const roster = { sessionId, lifecycleRevision };
    const match = compareGeneration(supplied, roster);
    if (match === "conflict") {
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
        item.run === run && item.call === call && compatibleGeneration(item, generation);
      if (accepted && matches(accepted)) {
        report({ ...accepted, state });
        accepted = undefined;
      }
      for (const candidate of candidates.keys()) {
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
    const verifyIdentity = match === "incomplete";
    const args = record(data.args) ? data.args : {};
    if (
      name === "screen" ||
      name === "portal" ||
      name === "computer" ||
      args.presentation === "desktop" ||
      args.presentation === "portal"
    ) {
      const affected = new Set([run]);
      for (const candidate of candidates.keys()) {
        if (
          candidate.sessionKey === sessionKey &&
          candidate.agentId === agentId &&
          compatibleGeneration(candidate, generation)
        ) {
          affected.add(candidate.run);
        }
      }
      for (const key of affected) {
        if (verifyIdentity) {
          deferFocus(key, generation);
        } else {
          preserveFocus(key, generation);
        }
      }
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
    const focus = focusDecision(run, roster);
    if (focus === "preserve") {
      preserveFocus(run, roster);
      return;
    }
    if ((active(placement) || explicit) && !verifyIdentity && focus === "clear") {
      show(item);
      return;
    }
    if (
      !lookup ||
      (!explicit &&
        !active(placement) &&
        (placement ||
          wasHandled(run, generation) ||
          (inactive?.run === run &&
            compatibleGeneration(inactive.generation, generation) &&
            focus === "clear" &&
            !verifyIdentity)))
    ) {
      return;
    }
    const response =
      [...candidates].find(
        ([other]) => other.run === run && compatibleGeneration(other, generation),
      )?.[1] ?? lookup(sessionKey);
    candidates.set(item, response);
    if (candidates.size > trackingLimit) {
      const oldest = candidates.keys().next();
      if (!oldest.done) {
        candidates.delete(oldest.value);
      }
    }
    async function settle(request: Promise<unknown>) {
      try {
        const value = await request;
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
          (resolved.key !== undefined && resolved.key !== sessionKey) ||
          (resolved.agentId !== undefined && resolved.agentId !== agentId) ||
          compareGeneration(view, resolved) !== "match" ||
          compareGeneration(item, resolved) !== "match"
        ) {
          return;
        }
        if (!explicit && !active(view.placement ?? resolved.placement)) {
          inactive = { run, generation };
          return;
        }
        if (typeof resolved.sessionId === "string") {
          item.sessionId = resolved.sessionId;
        }
        if (typeof resolved.lifecycleRevision === "string") {
          item.lifecycleRevision = resolved.lifecycleRevision;
        }
        const decision = focusDecision(run, item);
        if (decision === "preserve") {
          preserveFocus(run, item);
        } else if (decision === "clear") {
          show(item);
        }
      } finally {
        candidates.delete(item);
      }
    }
    void settle(response).catch(() => {});
  };
}
