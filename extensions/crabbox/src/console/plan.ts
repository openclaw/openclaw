import { describeAction, fields, fieldsFor, renamed, type Access } from "./catalog.js";

export const identifier = /^[A-Za-z0-9][A-Za-z0-9_.:@+-]{0,159}$/u;
const credential =
  /(?:^|\s)(?:--?)?(?:[\w.-]*[-_.])?(?:token|password|passwd|secret|authorization|api[-_]?key|private[-_]?key|credentials?)(?:$|[\s=:])|(?:https?|ssh):\/\/[^/\s]+@|(?:gh[pousr]_|github_pat_|sk-[a-zA-Z0-9])[\w-]{12,}|-----BEGIN [^-]*PRIVATE KEY|[?&#](?:token|sig|key|password)=/iu;
const reserved = new Set([
  "config",
  "config-file",
  "env",
  "env-file",
  "env-from-profile",
  "env-helper",
  "allow-env",
  "shell",
  "native-handoff",
  "recover",
  "provider",
  "target",
  "id",
  "dry-run",
  "sync",
  "no-sync",
  "json",
  "jsonl",
  "help",
  "h",
  "profile",
  "keep",
  "pty",
]);
const durations = new Set(["by", "ttl", "idleTimeout"]);
export const unsafeText = /(?![\n\t])[\p{Cc}\u061c\u200b-\u200f\u2028-\u202e\u2066-\u2069\ufeff]/u;

function check(value: unknown, reason: string): asserts value {
  if (!value) {
    throw new Error(reason);
  }
}

type Value = string | number | boolean | string[];
export type Input = Record<string, Value | undefined>;
export function parseInput(raw: unknown, keys: readonly string[]): Input {
  check(raw && typeof raw === "object" && !Array.isArray(raw), "Expected a Crabbox request.");
  const input: Input = {};
  for (const [key, value] of Object.entries(raw)) {
    if (value === null || value === undefined) {
      continue;
    }
    if (key === "action") {
      check(typeof value === "string", "Expected a command name.");
      input.action = value;
      continue;
    }
    check(Object.hasOwn(fields, key), "Unknown Crabbox field.");
    const field = fields[key];
    check(field, "Unknown Crabbox field.");
    if (
      (field.type === "string" && value === "") ||
      (field.type === "array" && Array.isArray(value) && !value.length) ||
      (field.type === "boolean" && value === false && !keys.includes(key))
    ) {
      continue;
    }
    check(keys.includes(key), "Unsupported field for this action: " + key);
    if (field.type === "array") {
      check(
        Array.isArray(value) &&
          value.length <= (field.maxItems ?? 128) &&
          value.every(
            (v) =>
              typeof v === "string" &&
              v.length <= (field.items?.maxLength ?? 4096) &&
              !unsafeText.test(v) &&
              !credential.test(v),
          ),
        "Use literal arguments without credentials or control characters.",
      );
      input[key] = value.slice();
    } else if (field.type === "string") {
      check(
        typeof value === "string" &&
          value.trim() &&
          value.length <= (field.maxLength ?? 160) &&
          !unsafeText.test(value) &&
          !/[\n\t]/u.test(value) &&
          !credential.test(value),
        "Invalid " + key + ".",
      );
      if (field.enum) {
        check(field.enum.includes(value), "Invalid " + key + ".");
      } else if (!["reason", "filter", "topic"].includes(key)) {
        check(identifier.test(value), "Invalid " + key + ".");
      }
      if (durations.has(key)) {
        check(
          /^(?:[0-9]{1,6}[hms])+$/u.test(value) && /[1-9]/u.test(value),
          "Use a positive duration such as 30m.",
        );
      }
      input[key] = value;
    } else if (field.type === "integer") {
      check(
        typeof value === "number" &&
          Number.isInteger(value) &&
          value >= (field.minimum ?? 0) &&
          value <= (field.maximum ?? 1000),
        "Invalid " + key + ".",
      );
      input[key] = value;
    } else {
      check(typeof value === "boolean", "Expected a boolean for " + key + ".");
      input[key] = value;
    }
  }
  return input;
}
const vector = (v: Value | undefined): string[] => (Array.isArray(v) ? v : []);
const word = (v: Value | undefined) => (typeof v === "string" ? v : undefined);
function copyTarget(input: Input, paths: string[], extras: string[]) {
  const remote = paths.filter((p) => p.startsWith("SANDBOX:"));
  check(
    paths.every((p) => p.trim() && p.trim() !== "SANDBOX:"),
    "Expected nonempty paths.",
  );
  if (input.recover) {
    check(paths.length === 1 && !extras.length, "Recovery takes one exact destination.");
    if (!remote.length) {
      check(!input.id && !input.provider && !input.target, "Local recovery cannot target a lease.");
      return true;
    }
  } else if (paths.length) {
    check(paths.length === 2 && remote.length === 1, "Use exactly one SANDBOX: path for copies.");
    check(
      !extras.length || (extras.length === 1 && extras[0] === "-L"),
      "Typed paths only accept the extra -L flag.",
    );
  } else {
    check(input.preview || extras.length >= 2, "Provide a source and destination.");
  }
  check(input.preview || input.id, "Copying to or from a lease requires an ID.");
  return false;
}

export type Plan = {
  action: string;
  access: Access;
  argv: string[];
  preview: boolean;
  background: boolean;
  cleanup: boolean;
  cleanupPreview?: string[];
  provider?: string;
  timeoutSeconds?: number;
  warning?: string;
};

export function planCommand(
  raw: unknown,
  options: { provider?: string; guarded?: boolean } = {},
): Plan {
  const route = describeAction(
    raw && typeof raw === "object" && "action" in raw ? raw.action : undefined,
  );
  const { action, flags, required } = route;
  const i = parseInput(raw, fieldsFor(action));
  for (const key of required) {
    check(i[key] !== undefined, "Missing " + key + " for " + action + ".");
  }
  const extras = vector(i.args),
    command = vector(i.command),
    paths = vector(i.paths);
  check(
    !command.length || (command[0]?.trim() && command[0] !== "--"),
    "Provide the executable as command[0].",
  );
  check(!(i.ttl && i.by), "Choose by or ttl, not both.");
  check(!(i.publish && i.unpublish), "Choose publish or unpublish.");
  if (action === "admin leases" && i.id) {
    check(!i.limit && !extras.length, "An exact lease lookup cannot also use filters.");
  }
  if (action === "tunnel") {
    check(i.port || extras.length || i.preview, "Enter a remote port.");
  }
  if (route.newer) {
    const dns = /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/u;
    check(
      dns.test(String(i.adapter)) && dns.test(String(i.id)),
      "Choose lowercase DNS labels for adapter and workspace.",
    );
  }
  for (const token of extras) {
    check(token !== "--", "Use command for arguments after --.");
    if (!token.startsWith("-")) {
      continue;
    }
    const name = token.replace(/^-+/u, "").split("=")[0] ?? "";
    check(
      !reserved.has(name) &&
        (!flags.includes(name) || i[renamed[name] ?? name] === undefined) &&
        !(name === "lease" && action === "history"),
      "Reserved option. Use a typed field or the configured launcher.",
    );
  }
  const local = action === "cp" && copyTarget(i, paths, extras);
  const provider = local ? undefined : (word(i.provider) ?? options.provider);
  const sweep = action === "cleanup" || action === "machine cleanup";
  const dry = sweep ? i.dryRun !== false : i.dryRun === true;
  const cleanup = sweep && !dry;
  let access = route.access;
  if (action === "job run" && dry) {
    access = "read";
  }
  if (access !== "handoff" && (extras.length || i.publish || i.unpublish || cleanup)) {
    access = "review";
  }
  if (options.guarded) {
    check(
      !i.provider || i.provider === options.provider || action === "providers describe",
      "Provider locked by guarded mode.",
    );
    check(
      !i.target && !i.profile && !(action === "doctor" && i.id),
      "Guarded mode does not accept target or profile overrides.",
    );
    if (action === "run") {
      check(
        Object.keys(i).every(
          (k) =>
            ["action", "command", "provider", "preview", "background", "timeoutSeconds"].includes(
              k,
            ) || i[k] === false,
        ),
        "Guarded runs require a fresh lease without sync or extra flags.",
      );
    } else if (!i.preview) {
      check(
        access === "read" && !["sync-plan", "job run"].includes(action),
        "Guarded mode permits only reads and fresh runs.",
      );
    }
  }
  const argv = action.split(" ");
  const add = (key: string, value: Value | undefined) => {
    if (value === false && route.defaults[key]) {
      argv.push("--" + key + "=false");
    } else if (value === true) {
      argv.push("--" + key);
    } else if (value !== undefined && value !== false) {
      argv.push("--" + key, String(value));
    }
  };
  if (flags.includes("provider")) {
    add("provider", provider);
  }
  if (flags.includes("target")) {
    add("target", i.target);
  }
  if (route.newer) {
    add("adapter", i.adapter);
  }
  if (flags.includes("id")) {
    add("id", i.id ?? i.runId);
  }
  if (action === "history") {
    add("lease", i.id);
  }
  for (const key of [
    "runtime",
    "ttl-seconds",
    "idle-timeout-seconds",
    "profile",
    "class",
    "slug",
    "name",
    "ttl",
    "idle-timeout",
    "by",
    "reason",
    "limit",
    "tail",
    "scope",
    "wait",
    "keep",
    "desktop",
    "browser",
    "code",
  ]) {
    if (flags.includes(key)) {
      add(key, i[renamed[key] ?? key]);
    }
  }
  if (flags.includes("no-sync") && !i.sync) {
    add("no-sync", true);
  }
  if (flags.includes("dry-run")) {
    add("dry-run", dry);
  }
  if (action === "ports") {
    add("publish", i.publish);
    add("unpublish", i.unpublish);
  }
  if (action === "cp") {
    add("recover", i.recover);
  }
  if (action === "tunnel") {
    add("local-port", i.localPort);
  }
  if (flags.includes("json")) {
    add("json", true);
  }
  argv.push(...extras);
  if (action === "providers describe" || action === "providers sizes") {
    argv.push(String(i.provider));
  }
  if (action === "extend") {
    argv.push(String(i.id));
  }
  if (action === "job run") {
    argv.push(String(i.job));
  }
  if (paths.length) {
    argv.push("--", ...paths);
  }
  if (i.port) {
    argv.push(String(i.port));
  }
  if (command.length) {
    argv.push("--", ...command);
  }
  if (options.guarded && action === "run") {
    argv.splice(0, argv.length, "--", ...command);
  }
  check(
    new TextEncoder().encode(JSON.stringify(argv)).length <= 16384,
    "Command too long. Use a configured job.",
  );
  const warning = cleanup
    ? "Delete expired resources matching the dry run."
    : action === "stop" || action === "release"
      ? "Release or delete this lease."
      : ["run", "job run", "watch", "shard", "bench run"].includes(action)
        ? "May create, bill and delete leases or upload project files."
        : access === "review"
          ? "May change resources on the Gateway host or provider."
          : undefined;
  return {
    action,
    argv,
    access,
    cleanup,
    ...(cleanup ? { cleanupPreview: planCommand({ ...i, dryRun: true }, options).argv } : {}),
    preview: i.preview === true,
    background: i.background === true,
    warning,
    provider: flags.includes("provider") ? provider : undefined,
    timeoutSeconds: typeof i.timeoutSeconds === "number" ? i.timeoutSeconds : undefined,
  };
}
