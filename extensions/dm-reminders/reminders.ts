import { createHash } from "node:crypto";

export type Route = {
  agentId: string;
  channel: string;
  accountId: string;
  senderId: string;
  timeZone: string;
};
export type Reminder = {
  id: string;
  text: string;
  due: number;
  repeat?: number;
  failed?: boolean;
};
export type Inbound = {
  senderId?: string;
  channelId?: string;
  accountId?: string;
  sessionKey?: string;
  messageId?: string;
};

export function routeKey(route: Route) {
  return createHash("sha256")
    .update(JSON.stringify([route.agentId, route.channel, route.accountId, route.senderId]))
    .digest("hex");
}

export function matchRoute(routes: Route[], ctx: Inbound) {
  if (!ctx.messageId || !ctx.senderId || !ctx.channelId || !ctx.accountId) {
    return;
  }
  return routes.find(
    (r) =>
      r.senderId === ctx.senderId &&
      r.channel === ctx.channelId &&
      r.accountId === ctx.accountId &&
      [r.channel, r.channel + ":" + r.accountId].some(
        (prefix) =>
          ctx.sessionKey === "agent:" + r.agentId + ":" + prefix + ":direct:" + r.senderId,
      ),
  );
}

const minute = 60_000;
const units = { minute, hour: 60 * minute, day: 1440 * minute, week: 10080 * minute };
const maxDelay = 366 * units.day;

export function parseSchedule(command: string, now: number) {
  const interval =
    /^(in|every) (?:(\d{1,6}|an?|one) )?(minute|hour|day|week)s? (?:to )?(.+)$/i.exec(command);
  if (interval?.[1] && interval[3] && interval[4]) {
    const amount = Number.parseInt(interval[2] ?? "1", 10);
    const delay =
      (Number.isNaN(amount) ? 1 : amount) * units[interval[3].toLowerCase() as keyof typeof units];
    const repeat = interval[1].toLowerCase() === "every";
    if (delay >= (repeat ? 15 : 1) * minute && delay <= maxDelay) {
      return { due: now + delay, text: interval[4].trim(), ...(repeat ? { repeat: delay } : {}) };
    }
  }
  const absolute =
    /^at (\d{4}-\d\d-\d\dT\d\d:\d\d(?::\d\d)?(?:Z|[+-]\d\d:\d\d)) (?:to )?(.+)$/i.exec(command);
  if (absolute?.[1] && absolute[2]) {
    const due = Date.parse(absolute[1]);
    if (due > now && due - now <= maxDelay) {
      return { due, text: absolute[2].trim() };
    }
  }
  return undefined;
}

export function safeText(text: string) {
  return (
    text.length > 0 &&
    text.length <= 240 &&
    !/[\p{Cc}\p{Cf}]|MEDIA\s*:|\[\[|<\s*audio|NO_REPLY/iu.test(text)
  );
}

export function describe(item: Reminder, route: Route) {
  const date = new Intl.DateTimeFormat("en-US", {
    timeZone: route.timeZone,
    dateStyle: "medium",
    timeStyle: "short",
  }).format(item.due);
  const frequency = item.repeat ? " every " + item.repeat / minute + " min" : "";
  return (
    item.id +
    " • " +
    date +
    frequency +
    (item.failed ? " (delivery unconfirmed)" : "") +
    " — " +
    item.text
  );
}

export function handleCommand(
  body: string,
  route: Route,
  messageId: string,
  current: Reminder[],
  now: number,
) {
  const command = body.trim();
  if (/^(?:my|list) reminders[?.!]?$/i.test(command)) {
    return {
      text: current.map((item) => describe(item, route)).join("\n") || "No personal reminders.",
    };
  }
  const cancel = /^cancel reminder ([a-f0-9]{8})$/i.exec(command);
  const cancelId = cancel?.[1]?.toLowerCase();
  if (cancelId) {
    const next = current.filter((item) => item.id !== cancelId);
    return next.length < current.length
      ? { next, text: "Reminder canceled." }
      : { text: "No matching personal reminder." };
  }
  const create = /^remind me ((?:in|every|at) .+)$/i.exec(command);
  const edit = /^change reminder ([a-f0-9]{8}) (.+)$/i.exec(command);
  if (!create && !edit) {
    return;
  }
  const parsed = parseSchedule(create?.[1] ?? edit?.[2] ?? "", now);
  if (!parsed) {
    return;
  }
  if (!safeText(parsed.text)) {
    return { text: "Use plain text up to 240 characters, without media or control markers." };
  }
  const id =
    edit?.[1]?.toLowerCase() ??
    createHash("sha256").update(routeKey(route)).update(messageId).digest("hex").slice(0, 8);
  const exists = current.find((item) => item.id === id);
  if (edit && !exists) {
    return { text: "No matching personal reminder." };
  }
  if (!edit && exists) {
    return { text: "Already scheduled: " + describe(exists, route) };
  }
  if (!edit && current.length >= 12) {
    return { text: "You have 12 personal reminders. Cancel one first." };
  }
  const item = { id, ...parsed };
  return {
    next: [...current.filter((r) => r.id !== id), item],
    text: "Scheduled: " + describe(item, route),
  };
}

export function routeAdmitted(config: unknown, route: Route) {
  if (
    !config ||
    typeof config !== "object" ||
    !("bindings" in config) ||
    !Array.isArray(config.bindings) ||
    !("channels" in config) ||
    !config.channels ||
    typeof config.channels !== "object"
  ) {
    return false;
  }
  const policy: unknown = Object.entries(config.channels).find(
    ([name]) => name === route.channel,
  )?.[1];
  if (
    !policy ||
    typeof policy !== "object" ||
    !("dmPolicy" in policy) ||
    policy.dmPolicy !== "allowlist" ||
    !("allowFrom" in policy) ||
    !Array.isArray(policy.allowFrom) ||
    !policy.allowFrom.includes(route.senderId) ||
    ("enabled" in policy && policy.enabled === false) ||
    "accounts" in policy ||
    route.accountId !== "default"
  ) {
    return false;
  }
  const matches = config.bindings.filter((b: unknown) => {
    if (!b || typeof b !== "object" || !("match" in b) || !b.match || typeof b.match !== "object") {
      return false;
    }
    const match = b.match;
    return (
      "channel" in match &&
      match.channel === route.channel &&
      (!("accountId" in match) || match.accountId === route.accountId) &&
      "peer" in match &&
      match.peer &&
      typeof match.peer === "object" &&
      "kind" in match.peer &&
      match.peer.kind === "direct" &&
      "id" in match.peer &&
      match.peer.id === route.senderId
    );
  });
  return matches.length === 1 && matches[0].agentId === route.agentId;
}
