import fs from "node:fs";

const SCENARIO_KEYS = new Set(["actions", "health"]);
const HEALTH_KEYS = new Set(["intervalMs", "timeoutMs"]);
const RECORDER_READY_KEYS = new Set(["schemaVersion", "startedAtUnixMs", "chatId"]);
const ACTION_KEYS = {
  send: new Set([
    "type",
    "atMs",
    "text",
    "forumTopicId",
    "photo",
    "photos",
    "replyToPrevious",
    "replyToSut",
    "awaitReply",
  ]),
  forwardBurst: new Set(["type", "atMs", "text", "photo"]),
  click: new Set(["type", "atMs", "messageText", "buttonText", "timeoutMs"]),
  restartGateway: new Set(["type", "atMs", "graceMs"]),
  patchConfig: new Set(["type", "atMs", "patch"]),
  systemEvent: new Set(["type", "atMs", "text"]),
  cron: new Set(["type", "atMs", "message", "bestEffort"]),
  command: new Set(["type", "atMs", "argv", "cwd", "timeoutMs"]),
  telegramApiHold: new Set(["type", "atMs", "method", "skip"]),
  telegramApiReject: new Set([
    "type",
    "atMs",
    "method",
    "family",
    "skip",
    "bodyIncludes",
    "times",
    "retryAfter",
    "reset",
    "description",
  ]),
  telegramApiWaitHeld: new Set(["type", "atMs", "method", "timeoutMs"]),
  telegramApiRelease: new Set(["type", "atMs"]),
  followupDrainHold: new Set(["type", "atMs", "sessionKey", "timeoutMs"]),
  followupDrainWaitHeld: new Set(["type", "atMs", "timeoutMs"]),
  followupDrainRelease: new Set(["type", "atMs", "timeoutMs"]),
};

function resetMode(action, label) {
  if (!["before-forward", "after-forward", "mid-body", "hang"].includes(action.reset)) {
    throw new Error(
      `${label}.reset must be "before-forward", "after-forward", "mid-body", or "hang".`,
    );
  }
  if (action.retryAfter !== undefined) {
    throw new Error(`${label} cannot combine reset and retryAfter.`);
  }
  return action.reset;
}

function ipFamily(value, label) {
  if (value !== "ipv4" && value !== "ipv6") {
    throw new Error(`${label} must be "ipv4" or "ipv6".`);
  }
  return value;
}

function assertObject(value, label) {
  if (value === null || typeof value !== "object" || Array.isArray(value)) {
    throw new Error(`${label} must be an object.`);
  }
}

function assertKnownKeys(value, allowed, label) {
  const unknown = Object.keys(value).filter((key) => !allowed.has(key));
  if (unknown.length > 0) {
    throw new Error(
      `${label} has unknown field${unknown.length === 1 ? "" : "s"}: ${unknown.join(", ")}.`,
    );
  }
}

function nonNegativeInteger(value, label, fallback) {
  const resolved = value === undefined ? fallback : value;
  if (!Number.isInteger(resolved) || resolved < 0) {
    throw new Error(`${label} must be a non-negative integer.`);
  }
  return resolved;
}

function positiveInteger(value, label, fallback) {
  const resolved = value === undefined ? fallback : value;
  if (!Number.isInteger(resolved) || resolved <= 0) {
    throw new Error(`${label} must be a positive integer.`);
  }
  return resolved;
}

function nonEmptyString(value, label) {
  if (typeof value !== "string" || value.trim().length === 0) {
    throw new Error(`${label} must be a non-empty string.`);
  }
  return value;
}

export function parseScenario(value, { preserveActionOrder = false } = {}) {
  assertObject(value, "scenario");
  assertKnownKeys(value, SCENARIO_KEYS, "scenario");
  if (!Array.isArray(value.actions) || value.actions.length === 0) {
    throw new Error("scenario.actions must be a non-empty array.");
  }

  const actions = value.actions.map((action, index) => {
    const label = `scenario.actions[${index}]`;
    assertObject(action, label);
    const allowed = ACTION_KEYS[action.type];
    if (!allowed) {
      throw new Error(`${label}.type is not a supported scenario action.`);
    }
    assertKnownKeys(action, allowed, label);
    const atMs = nonNegativeInteger(action.atMs, `${label}.atMs`, 0);
    if (action.type === "forwardBurst") {
      return {
        type: action.type,
        atMs,
        text: nonEmptyString(action.text, `${label}.text`),
        photo: nonEmptyString(action.photo, `${label}.photo`),
      };
    }
    if (action.type === "send" || action.type === "systemEvent") {
      // A photo or album send may carry an empty caption; every other send needs text.
      const photo =
        action.type === "send" && action.photo !== undefined
          ? nonEmptyString(action.photo, `${label}.photo`)
          : undefined;
      let photos;
      if (action.type === "send" && action.photos !== undefined) {
        if (photo !== undefined) {
          throw new Error(`${label} must use photo or photos, not both.`);
        }
        // Telegram albums hold 2-10 items; one photo is a plain photo send.
        if (
          !Array.isArray(action.photos) ||
          action.photos.length < 2 ||
          action.photos.length > 10
        ) {
          throw new Error(`${label}.photos must be an array of 2-10 photo paths.`);
        }
        photos = action.photos.map((filename, photoIndex) =>
          nonEmptyString(filename, `${label}.photos[${photoIndex}]`),
        );
      }
      const text =
        (photo !== undefined || photos !== undefined) &&
        (action.text === undefined || action.text === "")
          ? ""
          : nonEmptyString(action.text, `${label}.text`);
      if (action.type === "send" && action.replyToPrevious !== undefined) {
        if (action.replyToPrevious !== true) {
          throw new Error(`${label}.replyToPrevious must be true when present.`);
        }
      }
      let replyToSut;
      if (action.type === "send" && action.replyToSut !== undefined) {
        if (action.replyToPrevious !== undefined) {
          throw new Error(`${label} must use replyToPrevious or replyToSut, not both.`);
        }
        if (action.photo !== undefined || action.photos !== undefined) {
          throw new Error(`${label}.replyToSut supports text sends only.`);
        }
        assertObject(action.replyToSut, `${label}.replyToSut`);
        assertKnownKeys(
          action.replyToSut,
          new Set(["text", "quote", "quoteBold"]),
          `${label}.replyToSut`,
        );
        const { quoteBold } = action.replyToSut;
        if (
          quoteBold !== undefined &&
          (action.replyToSut.quote === undefined || !Array.isArray(quoteBold))
        ) {
          throw new Error(`${label}.replyToSut.quoteBold must be an array and needs quote.`);
        }
        replyToSut = {
          text: nonEmptyString(action.replyToSut.text, `${label}.replyToSut.text`),
          ...(action.replyToSut.quote !== undefined
            ? { quote: nonEmptyString(action.replyToSut.quote, `${label}.replyToSut.quote`) }
            : {}),
          ...(quoteBold !== undefined
            ? {
                quoteBold: quoteBold.map((span, spanIndex) =>
                  nonEmptyString(span, `${label}.replyToSut.quoteBold[${spanIndex}]`),
                ),
              }
            : {}),
        };
      }
      let awaitReply;
      if (action.type === "send" && action.awaitReply !== undefined) {
        assertObject(action.awaitReply, `${label}.awaitReply`);
        assertKnownKeys(
          action.awaitReply,
          new Set(["text", "requireQuote"]),
          `${label}.awaitReply`,
        );
        if (
          action.awaitReply.requireQuote !== undefined &&
          action.awaitReply.requireQuote !== true
        ) {
          throw new Error(`${label}.awaitReply.requireQuote must be true when present.`);
        }
        awaitReply = {
          text: nonEmptyString(action.awaitReply.text, `${label}.awaitReply.text`),
          ...(action.awaitReply.requireQuote ? { requireQuote: true } : {}),
        };
      }
      return {
        type: action.type,
        atMs,
        text,
        ...(action.type === "send" && action.forumTopicId !== undefined
          ? { forumTopicId: positiveInteger(action.forumTopicId, `${label}.forumTopicId`) }
          : {}),
        ...(photo !== undefined ? { photo } : {}),
        ...(photos !== undefined ? { photos } : {}),
        ...(awaitReply ? { awaitReply } : {}),
        ...(action.type === "send" && action.replyToPrevious === true
          ? { replyToPrevious: true }
          : {}),
        ...(replyToSut ? { replyToSut } : {}),
      };
    }
    if (action.type === "cron") {
      if (action.bestEffort !== undefined && typeof action.bestEffort !== "boolean") {
        throw new Error(`${label}.bestEffort must be a boolean.`);
      }
      return {
        type: action.type,
        atMs,
        message: nonEmptyString(action.message, `${label}.message`),
        ...(action.bestEffort === true ? { bestEffort: true } : {}),
      };
    }
    if (action.type === "command") {
      if (!Array.isArray(action.argv) || action.argv.length === 0) {
        throw new Error(`${label}.argv must be a non-empty string array.`);
      }
      const argv = action.argv.map((argument, argvIndex) =>
        nonEmptyString(argument, `${label}.argv[${argvIndex}]`),
      );
      const cwd = action.cwd ?? "repo";
      if (!["repo", "workspace", "state", "root"].includes(cwd)) {
        throw new Error(`${label}.cwd must be repo, workspace, state, or root.`);
      }
      return {
        type: action.type,
        atMs,
        argv,
        cwd,
        timeoutMs: positiveInteger(action.timeoutMs, `${label}.timeoutMs`, 60_000),
      };
    }
    if (action.type === "telegramApiHold" || action.type === "telegramApiReject") {
      return {
        type: action.type,
        atMs,
        method: nonEmptyString(action.method, `${label}.method`),
        skip: nonNegativeInteger(action.skip, `${label}.skip`, 0),
        ...(action.type === "telegramApiReject" && action.bodyIncludes !== undefined
          ? { bodyIncludes: nonEmptyString(action.bodyIncludes, `${label}.bodyIncludes`) }
          : {}),
        ...(action.type === "telegramApiReject" && action.description !== undefined
          ? { description: nonEmptyString(action.description, `${label}.description`) }
          : {}),
        ...(action.type === "telegramApiReject" && action.family !== undefined
          ? { family: ipFamily(action.family, `${label}.family`) }
          : {}),
        ...(action.type === "telegramApiReject"
          ? {
              times: positiveInteger(action.times, `${label}.times`, 1),
              ...(action.retryAfter !== undefined
                ? { retryAfter: nonNegativeInteger(action.retryAfter, `${label}.retryAfter`) }
                : {}),
              ...(action.reset !== undefined ? { reset: resetMode(action, label) } : {}),
            }
          : {}),
      };
    }
    if (action.type === "telegramApiWaitHeld") {
      return {
        type: action.type,
        atMs,
        method: nonEmptyString(action.method, `${label}.method`),
        timeoutMs: positiveInteger(action.timeoutMs, `${label}.timeoutMs`, 30_000),
      };
    }
    if (action.type === "telegramApiRelease") {
      return { type: action.type, atMs };
    }
    if (action.type === "followupDrainHold") {
      return {
        type: action.type,
        atMs,
        sessionKey: nonEmptyString(action.sessionKey, `${label}.sessionKey`),
        timeoutMs: positiveInteger(action.timeoutMs, `${label}.timeoutMs`, 60_000),
      };
    }
    if (action.type === "followupDrainWaitHeld" || action.type === "followupDrainRelease") {
      return {
        type: action.type,
        atMs,
        timeoutMs: positiveInteger(action.timeoutMs, `${label}.timeoutMs`, 60_000),
      };
    }
    if (action.type === "click") {
      return {
        type: action.type,
        atMs,
        messageText: nonEmptyString(action.messageText, `${label}.messageText`),
        buttonText: nonEmptyString(action.buttonText, `${label}.buttonText`),
        timeoutMs: positiveInteger(action.timeoutMs, `${label}.timeoutMs`, 15_000),
      };
    }
    if (action.type === "patchConfig") {
      assertObject(action.patch, `${label}.patch`);
      return { type: action.type, atMs, patch: action.patch };
    }
    return {
      type: action.type,
      atMs,
      graceMs: positiveInteger(action.graceMs, `${label}.graceMs`, 15_000),
    };
  });

  let health;
  if (value.health !== undefined) {
    assertObject(value.health, "scenario.health");
    assertKnownKeys(value.health, HEALTH_KEYS, "scenario.health");
    health = {
      intervalMs: positiveInteger(value.health.intervalMs, "scenario.health.intervalMs", 250),
      timeoutMs: positiveInteger(value.health.timeoutMs, "scenario.health.timeoutMs", 1_000),
    };
  }
  const orderedActions = actions.toSorted((left, right) => left.atMs - right.atMs);
  let hasSent = false;
  const replyMarkers = new Set();
  for (const action of orderedActions) {
    if (action.type !== "send" && action.type !== "forwardBurst") {
      continue;
    }
    if (action.replyToPrevious && !hasSent) {
      throw new Error("replyToPrevious needs an earlier send action.");
    }
    hasSent = true;
    if (action.awaitReply) {
      if (replyMarkers.has(action.awaitReply.text)) {
        throw new Error("awaitReply.text must be distinct for each send.");
      }
      replyMarkers.add(action.awaitReply.text);
    }
  }
  return {
    actions: preserveActionOrder ? actions : orderedActions,
    ...(health ? { health } : {}),
  };
}

export function readScenarioFile(pathname) {
  let value;
  try {
    value = JSON.parse(fs.readFileSync(pathname, "utf8"));
  } catch (error) {
    const detail = error instanceof Error ? error.message : String(error);
    throw new Error(`Could not read scenario ${pathname}: ${detail}`, { cause: error });
  }
  return parseScenario(value);
}

export function parseRecorderReady(value) {
  assertObject(value, "recorder ready artifact");
  assertKnownKeys(value, RECORDER_READY_KEYS, "recorder ready artifact");
  if (value.schemaVersion !== 1) {
    throw new Error("recorder ready artifact schemaVersion must be 1.");
  }
  const startedAtUnixMs = positiveInteger(
    value.startedAtUnixMs,
    "recorder ready artifact startedAtUnixMs",
  );
  if (!Number.isInteger(value.chatId) || value.chatId === 0) {
    throw new Error("recorder ready artifact chatId must be a non-zero integer.");
  }
  return { schemaVersion: 1, startedAtUnixMs, chatId: value.chatId };
}

export function selectChatTarget({ dm, explicitChat, leasedGroupId, sutUsername, testerId }) {
  if (dm) {
    return {
      kind: "dm",
      recorderSelector: `@${nonEmptyString(sutUsername, "SUT username")}`,
      cronDeliveryTarget: String(testerId),
    };
  }
  return {
    kind: "chat",
    recorderSelector: nonEmptyString(explicitChat || String(leasedGroupId), "recording chat"),
    cronDeliveryTarget: null,
  };
}

export function resolveChatTarget(target, readyChatId) {
  if (target.kind === "dm") {
    return target;
  }
  if (!Number.isInteger(readyChatId) || readyChatId === 0) {
    throw new Error("resolved recording chat id must be a non-zero integer.");
  }
  return { ...target, cronDeliveryTarget: String(readyChatId) };
}
