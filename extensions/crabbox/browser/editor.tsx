/** @jsxImportSource @solidjs/web */

import { untrack, createMemo, createSignal, For, Show, onSettled } from "solid-js";
import {
  actions,
  CLI_VERSION,
  describeAction,
  docsFor,
  families,
  fields,
  type Route,
  type InputField,
} from "../src/console/catalog.js";
import { scalar } from "../src/console/lease.js";
import { planCommand } from "../src/console/plan.js";
import { type Params, parseVector } from "./client.js";
import { Button, Heading, Icon, Notice, Search, Status, errorText } from "./elements.js";

export type Control = {
  mode: string;
  provider?: string;
  current: () => boolean;
  call: (input: Params) => Promise<Params>;
  run: (input: Params) => Promise<void>;
  select: (action: string, seed?: Params) => void;
};
type Choice = { key: string; field: InputField };
const labels: Record<string, string> = {
  id: "Lease ID or slug",
  runId: "Run ID",
  provider: "Provider",
  target: "Target OS",
  job: "Job name",
  profile: "Profile",
  machineClass: "Machine class",
  ttl: "Lifetime",
  by: "Extend by",
  idleTimeout: "Idle timeout",
  dryRun: "Dry run",
  sync: "Sync checkout",
  keep: "Keep lease",
  code: "Web editor",
  paths: "Copy paths",
  recover: "Recovery action",
  port: "Guest port",
  localPort: "Local port",
  publish: "Publish port",
  unpublish: "Unpublish port",
  adapter: "Adapter ID",
  runtime: "Workspace runtime",
  ttlSeconds: "Lifetime (s)",
  idleTimeoutSeconds: "Idle timeout (s)",
  command: "Guest command",
  args: "Extra flags and arguments",
  timeoutSeconds: "Timeout (s)",
};
const hints: Record<string, string> = {
  id: "blue-lobster",
  runId: "run_…",
  job: "sanity",
  machineClass: "beast",
  ttl: "2h",
  by: "30m",
  idleTimeout: "15m",
  command: 'pnpm test --filter "core suite"',
  args: "Flags and positionals, or a JSON string array",
  paths: "./local.txt SANDBOX:/tmp/remote.txt",
};
function labelFor(key: string) {
  return labels[key] ?? key.charAt(0).toUpperCase() + key.slice(1);
}
function fieldsOf(route: Route) {
  return [
    ...route.keys.filter((k) => k !== "args"),
    "timeoutSeconds",
    ...(route.keys.includes("args") ? ["args"] : []),
  ].flatMap((key) => {
    const field = fields[key];
    return field ? [{ key, field }] : [];
  });
}
function collect(form: HTMLFormElement, route: Route, choices: Choice[]) {
  const input: Params = { action: route.action };
  const data = new FormData(form);
  if (data.has("background")) {
    input.background = true;
  }
  for (const { key, field } of choices) {
    if (field.type === "boolean") {
      const checked = data.has(key);
      if (checked !== Boolean(route.defaults[key])) {
        input[key] = checked;
      }
      continue;
    }
    const raw = data.get(key);
    if (typeof raw !== "string" || !raw.trim()) {
      continue;
    }
    input[key] =
      field.type === "array"
        ? parseVector(raw)
        : field.type === "integer"
          ? Number(raw)
          : raw.trim();
  }
  return input;
}
function Help(props: { ui: Control; route: Route }) {
  const [lines, setLines] = createSignal<string>("");
  const [next, setNext] = createSignal<number>();
  const [query, setQuery] = createSignal("");
  let seq = 0;
  async function load(start = 0) {
    const attempt = ++seq;
    setLines("Reading command help…");
    setNext(undefined);
    try {
      const response = await props.ui.call({
        action: "help",
        topic: props.route.action,
        offset: start,
        ...(query() ? { filter: query() } : {}),
      });
      if (!props.ui.current() || attempt !== seq) {
        return;
      }
      const items = response.lines;
      setLines(Array.isArray(items) && items.length ? items.join("\n") : "No matching flags.");
      if (typeof response.nextOffset === "number") {
        setNext(response.nextOffset);
      }
    } catch (e) {
      if (attempt === seq) {
        setLines(errorText(e));
      }
    }
  }
  return (
    <details
      class="cb-help"
      onToggle={(event) => {
        if (event.currentTarget.open && !lines()) {
          void load();
        }
      }}
    >
      <summary>CLI flags and examples</summary>
      <div class="cb-row">
        <Search label="Filter CLI flags" onInput={setQuery} />
        <Button label="Search" run={() => load()} />
      </div>
      <pre>{lines()}</pre>
      <Show when={next() !== undefined}>
        <Button label="Next page" run={() => load(next())} />
      </Show>
    </details>
  );
}
function Command(props: { ui: Control; route: Route; seed: Params; pending: boolean }) {
  const route = untrack(() => props.route);
  const choices = fieldsOf(route);
  const [failure, setFailure] = createSignal("");
  let form: HTMLFormElement | undefined;
  const [access, setAccess] = createSignal<Route["access"]>();
  const planFor = (request: Params) =>
    planCommand(request, {
      provider: props.ui.provider,
      guarded: props.ui.mode === "guarded",
    });
  function assess() {
    if (!form) {
      return;
    }
    try {
      setAccess(planFor(collect(form, route, choices)).access);
    } catch {
      setAccess(undefined);
    }
  }
  onSettled(assess);
  const submit = async (preview: boolean) => {
    if (!form || !form.reportValidity() || props.pending) {
      return;
    }
    try {
      const request = collect(form, route, choices);
      setFailure("");
      const plan = planFor({ ...request, preview });
      if (props.ui.mode === "off" && !preview) {
        throw new Error("Direct CLI access is disabled.");
      }
      if (!preview && props.ui.mode === "observe" && plan.access !== "read") {
        throw new Error("The console is read-only. Preview the command instead.");
      }
      await props.ui.run({ ...request, preview });
    } catch (e) {
      setFailure(errorText(e));
    }
  };
  const visible = (key: string) =>
    props.ui.mode !== "guarded" ||
    route.action !== "run" ||
    key === "command" ||
    key === "timeoutSeconds";
  const defaultValue = (key: string) =>
    scalar(
      props.seed[key] ??
        (key === "provider" && route.required.includes(key) ? (props.ui.provider ?? "") : ""),
    );
  const disabled = () =>
    props.ui.mode === "off" ||
    access() === undefined ||
    (props.ui.mode === "observe" && access() !== "read");
  return (
    <section class="cb-card cb-editor">
      <div class="cb-spread">
        <div class="cb-row">
          <Heading title={route.action} />
          <Status state={access() ?? "incomplete"} />
        </div>
        <a class="cb-link" href={docsFor(route.action)} target="_blank" rel="noopener noreferrer">
          Docs <Icon name="external" />
        </a>
      </div>
      <span class="cb-sub">{route.summary}</span>
      <code class="cb-code">{route.tool}</code>
      <Show when={route.newer}>
        <Notice message={"Requires a CLI newer than " + CLI_VERSION + "."} />
      </Show>
      <Show when={props.ui.mode === "off"}>
        <Notice message="Preview only. Direct CLI commands require an owner and a configured console." />
      </Show>
      <Show when={props.ui.mode === "guarded"}>
        <Notice message="Guarded mode permits reads and fresh runs without checkout sync." />
      </Show>
      <form
        class="cb-form"
        onInput={assess}
        onChange={assess}
        ref={(node) => {
          form = node;
        }}
        onSubmit={(event) => {
          event.preventDefault();
          if (!disabled()) {
            void submit(false);
          }
        }}
      >
        <div class="cb-grid">
          <For each={choices.filter(({ key, field }) => field.type !== "boolean" && visible(key))}>
            {({ key, field }) => {
              const required = route.required.includes(key);
              const label = labelFor(key);
              const placeholder =
                (key === "provider" ? props.ui.provider : undefined) ?? hints[key] ?? label;
              return (
                <label
                  class={["cb-field", { "cb-wide": field.type === "array" || key === "reason" }]}
                  title={field.description}
                >
                  <span>
                    {label}
                    {required ? " *" : ""}
                  </span>
                  {field.enum ? (
                    <select aria-label={label} name={key} required={required}>
                      <option value="">Default</option>
                      <For each={field.enum}>
                        {(option) => (
                          <option value={option} selected={option === defaultValue(key)}>
                            {option}
                          </option>
                        )}
                      </For>
                    </select>
                  ) : field.type === "array" ? (
                    <textarea
                      name={key}
                      aria-label={label}
                      rows={key === "command" ? 2 : 1}
                      required={required}
                      placeholder={placeholder}
                      autocomplete="off"
                      spellcheck="false"
                      value={defaultValue(key)}
                    />
                  ) : (
                    <input
                      aria-label={label}
                      name={key}
                      type={field.type === "integer" ? "number" : "text"}
                      min={field.minimum}
                      max={field.maximum}
                      maxlength={field.maxLength}
                      required={required}
                      autocomplete="off"
                      placeholder={placeholder}
                      value={defaultValue(key)}
                    />
                  )}
                  <Show when={field.type === "array"}>
                    <span class="cb-hint">{field.description}</span>
                  </Show>
                </label>
              );
            }}
          </For>
        </div>
        <div class="cb-switches">
          <For each={choices.filter(({ key, field }) => field.type === "boolean" && visible(key))}>
            {({ key, field }) => (
              <label class="cb-switch" title={field.description}>
                <input
                  type="checkbox"
                  name={key}
                  checked={route.defaults[key] ?? key === "dryRun"}
                />
                {labelFor(key)}
              </label>
            )}
          </For>
          <Show when={route.access !== "handoff" && props.ui.mode !== "off"}>
            <label class="cb-switch">
              <input type="checkbox" name="background" />
              Background
            </label>
          </Show>
        </div>
        <Show when={failure()}>
          <Notice message={failure()} error />
        </Show>
        <div class="cb-controls">
          <Button label="Preview" disabled={props.pending} run={() => submit(true)} />
          <button class="cb-btn cb-primary" type="submit" disabled={props.pending || disabled()}>
            <Icon name="play" />
            {access() === "handoff"
              ? "Get handoff"
              : access() === "read"
                ? "Run query"
                : access() === "review"
                  ? "Request approval"
                  : "Check inputs"}
          </button>
        </div>
      </form>
      <Show when={props.ui.mode !== "off"}>
        <Help ui={props.ui} route={route} />
      </Show>
    </section>
  );
}

export function Editor(props: { ui: Control; selection: Params; pending: boolean }) {
  const [filter, setFilter] = createSignal(""),
    [group, setGroup] = createSignal("");
  const selected = createMemo(() => describeAction(props.selection.action));
  const hits = createMemo(() =>
    actions.filter(
      (r) =>
        (!group() || group() === r.group) &&
        [r.action, r.tool, r.summary].join(" ").toLowerCase().includes(filter()),
    ),
  );
  return (
    <div class="cb-layout">
      <section class="cb-card cb-picker">
        <Heading title="Commands" count={hits().length} />
        <Search label="Find a command" onInput={setFilter} />
        <select
          class="cb-select"
          aria-label="Command group"
          onChange={(e) => setGroup(e.currentTarget.value)}
        >
          <option value="">All groups</option>
          <For each={Object.entries(families)}>
            {([key, [title]]) => <option value={key}>{title}</option>}
          </For>
        </select>
        <div class="cb-options">
          <For each={Object.entries(families)}>
            {([id, [label]]) => {
              const list = () => hits().filter((item) => item.group === id);
              return (
                <Show when={list().length}>
                  <span class="cb-section-label">{label}</span>
                  <For each={list()}>
                    {(item) => (
                      <button
                        type="button"
                        title={item.summary}
                        aria-pressed={selected() === item ? "true" : "false"}
                        class="cb-btn cb-option"
                        onClick={() => props.ui.select(item.action)}
                      >
                        {item.action}
                        {item.access === "read" ? <i class="cb-readable" /> : null}
                      </button>
                    )}
                  </For>
                </Show>
              );
            }}
          </For>
          <Show when={!hits().length}>
            <span class="cb-sub">No matching commands.</span>
          </Show>
        </div>
      </section>
      <div class="cb-main">
        <For each={[props.selection]}>
          {(seed) => (
            <Command
              ui={props.ui}
              route={describeAction(seed.action)}
              seed={seed}
              pending={props.pending}
            />
          )}
        </For>
      </div>
    </div>
  );
}
