import { AsyncLocalStorage } from "node:async_hooks";
import { execFile } from "node:child_process";
import { EventEmitter } from "node:events";
import fs from "node:fs";
import path from "node:path";
import { promisify } from "node:util";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { useAutoCleanupTempDirTracker } from "../../test/helpers/temp-dir.js";
import { runInDetachedAsyncContext } from "../shared/detached-async-context.js";

// mock-isolation: native handles keep observer policy deterministic; the host suite proves subprocess isolation.
vi.mock("./directory-watch-host.js", () => ({
  watchDirectory(directory: string, listener: fs.WatchListener<string>, recursive: boolean) {
    try {
      if (recursive) {
        fs.accessSync(directory, fs.constants.R_OK);
      }
      return fs.watch(directory, { persistent: false, recursive }, listener);
    } catch (error) {
      const watch = new EventEmitter();
      queueMicrotask(() => watch.emit("error", error, true));
      return Object.assign(watch, { close() {} });
    }
  },
}));

const importingScope = new AsyncLocalStorage<string>();
const { observeOwnedDirectory } = await runInDetachedAsyncContext(() =>
  importingScope.run("retired-importer", () => import("./owned-directory-observation.js")),
);

const tempDirs = useAutoCleanupTempDirTracker(afterEach);
const platform = Object.getOwnPropertyDescriptor(process, "platform")!;
beforeEach(() => {
  Object.defineProperty(process, "platform", { ...platform, value: "linux" });
  const access = fs.accessSync;
  vi.spyOn(fs.promises, "access").mockImplementation(async (...args) => access(...args));
});
const nativeWatchFs: {
  watch(
    filename: fs.PathLike,
    options: fs.WatchOptionsWithStringEncoding,
    listener: fs.WatchListener<string>,
  ): fs.FSWatcher;
} = fs;
class SilentWatch extends EventEmitter implements fs.FSWatcher {
  close() {}
  ref() {
    return this;
  }
  unref() {
    return this;
  }
}
function spyOnNativeWatch() {
  const watch = fs.watch;
  return vi
    .spyOn(nativeWatchFs, "watch")
    .mockImplementation((filename, options, listener) =>
      options.recursive ? new SilentWatch() : watch(filename, options, listener),
    );
}
const subscriptions: Array<{ close(): void }> = [];
function observe(
  directory: string,
  listener = vi.fn(),
  options?: Parameters<typeof observeOwnedDirectory>[2],
) {
  subscriptions.push(observeOwnedDirectory(directory, listener, options));
  return listener;
}
function timedDirectory(name: string, now = 0) {
  vi.useFakeTimers({ toFake: ["Date", "performance", "setTimeout", "clearTimeout"] });
  vi.setSystemTime(now);
  return tempDirs.make(`owned-directory-${name}-`);
}
afterEach(() => {
  for (const subscription of subscriptions.splice(0)) {
    subscription.close();
  }
  vi.restoreAllMocks();
  vi.useRealTimers();
  Object.defineProperty(process, "platform", platform);
});

it("bounds scheduling work as directories subscribe and close", async () => {
  const root = timedDirectory("fleet");
  const clock = vi.spyOn(Date, "now");
  const listener = vi.fn();
  for (let index = 0; index < 8; index++) {
    const directory = path.join(root, `agent-${index}`);
    fs.mkdirSync(directory);
    clock.mockClear();
    observe(directory, listener);
    expect(clock.mock.calls.length).toBeLessThanOrEqual(4);
  }
  expect(vi.getTimerCount()).toBe(1);
  while (subscriptions.length > 1) {
    subscriptions.pop()!.close();
  }
  expect(vi.getTimerCount()).toBe(1);
  const syncFs = ["existsSync", "accessSync", "statSync", "lstatSync", "realpathSync"] as const;
  const probes = syncFs.map((method) => vi.spyOn(fs, method));
  await vi.advanceTimersByTimeAsync(29_999);
  expect(listener).not.toHaveBeenCalled();
  await vi.advanceTimersByTimeAsync(1);
  expect(listener).toHaveBeenCalledOnce();
  for (const probe of probes) {
    expect(probe).not.toHaveBeenCalled();
  }
  subscriptions.pop()!.close();
  expect(vi.getTimerCount()).toBe(0);
});

it("keeps the authority recovery bound across a backward wall-clock correction", async () => {
  const listener = observe(timedDirectory("clock", 300_000));
  vi.setSystemTime(0);
  await vi.advanceTimersByTimeAsync(30_000);
  expect(listener).toHaveBeenCalledOnce();
});

it("shares recursive watches while preserving each consumer's recovery interval", async () => {
  const directory = timedDirectory("recursive");
  const watch = spyOnNativeWatch();
  const frequent = vi.fn();
  const quiet = vi.fn();
  observe(directory, frequent, { recursive: true });
  observe(directory, quiet, { recursive: true, reconcileIntervalMs: 30 * 60_000 });
  expect(watch).toHaveBeenCalledOnce();
  expect(watch.mock.calls[0]![1]).toMatchObject({ recursive: true });
  await vi.advanceTimersByTimeAsync(300_000);
  expect(frequent).toHaveBeenCalledTimes(10);
  expect(quiet).not.toHaveBeenCalled();
  watch.mock.calls[0]![2]("change", "nested/resource.txt");
  expect(quiet).toHaveBeenCalledWith("nested/resource.txt", "change");
  quiet.mockClear();
  await vi.advanceTimersByTimeAsync(25 * 60_000);
  expect(quiet).toHaveBeenCalledOnce();
});

it("keeps recursive handles outside replaceable subtrees and filters their events", async () => {
  const workspace = timedDirectory("boundary");
  const skills = path.join(workspace, "skills");
  const grouped = path.join(workspace, ".agents", "skills");
  fs.mkdirSync(skills);
  fs.mkdirSync(grouped, { recursive: true });
  const watch = spyOnNativeWatch();
  const changed = vi.fn();
  const groupedChanged = vi.fn();
  observe(skills, changed, { recursive: true, watchRoot: workspace });
  observe(grouped, groupedChanged, { recursive: true, watchRoot: workspace });
  expect(watch).toHaveBeenCalledOnce();
  expect(watch.mock.calls[0]![0]).toBe(workspace);
  const onChange = watch.mock.calls[0]![2];
  onChange("change", path.join("skills", "guide", "SKILL.md"));
  expect(changed).toHaveBeenCalledOnce();
  expect(groupedChanged).not.toHaveBeenCalled();
  changed.mockClear();
  onChange("change", path.join("output", "report.md"));
  expect(changed).not.toHaveBeenCalled();
  expect(groupedChanged).not.toHaveBeenCalled();
  onChange("rename", ".agents");
  expect(groupedChanged).toHaveBeenCalledOnce();

  const close = vi.spyOn(watch.mock.results[0]!.value, "close");
  fs.renameSync(workspace, path.join(tempDirs.make("owned-directory-retired-"), "workspace"));
  fs.mkdirSync(skills, { recursive: true });
  fs.mkdirSync(grouped, { recursive: true });
  await vi.advanceTimersByTimeAsync(30_000);
  expect(close).toHaveBeenCalledOnce();
  expect(watch).toHaveBeenCalledTimes(2);
  expect(watch.mock.calls[1]![0]).toBe(workspace);
});

it("repairs a failed host within 30 seconds without treating it as a missing directory", async () => {
  const directory = timedDirectory("repair");
  const watch = vi.spyOn(nativeWatchFs, "watch");
  const listener = vi.fn();
  const observation = observeOwnedDirectory(directory, listener);
  subscriptions.push(observation);
  expect(observation.isWatching()).toBe(true);
  watch.mock.results[0]!.value.emit("error", new Error("lost host"), false);
  expect(observation.isWatching()).toBe(false);
  listener.mockClear();
  await vi.advanceTimersByTimeAsync(30_000);
  expect(listener).toHaveBeenCalledOnce();
  expect(watch).toHaveBeenCalledTimes(2);
  expect(watch.mock.calls[1]![0]).toBe(directory);
  expect(observation.isWatching()).toBe(true);
  await vi.advanceTimersByTimeAsync(30_000);
  expect(listener).toHaveBeenCalledTimes(2);
  observation.close();
  expect(observation.isWatching()).toBe(false);
});

it("creates long-lived observations outside importer and caller authority", () => {
  const directory = tempDirs.make("owned-directory-authority-");
  const watch = fs.watch;
  const scopes: Array<string | undefined> = [];
  vi.spyOn(fs, "watch").mockImplementation((...args: Parameters<typeof watch>) => {
    scopes.push(importingScope.getStore());
    return watch(...args);
  });
  importingScope.run("retired-caller", () => {
    subscriptions.push(observeOwnedDirectory(directory, () => {}));
  });
  expect(scopes).toEqual([undefined]);
});

it("keeps notification snapshots while duplicate subscriptions change during delivery", () => {
  const directory = timedDirectory("reentrant");
  const watch = vi.spyOn(nativeWatchFs, "watch");
  const events: string[] = [];
  const duplicate = (filename?: string) => events.push(`duplicate ${filename}`);
  observe(
    directory,
    vi.fn((filename?: string) => {
      events.push(`mutator ${filename}`);
      if (filename === "outer") {
        first.close();
        observe(
          directory,
          vi.fn((name?: string) => events.push(`late ${name}`)),
        );
        change("change", "inner");
      }
    }),
  );
  const first = observeOwnedDirectory(directory, duplicate);
  subscriptions.push(first, observeOwnedDirectory(directory, duplicate));
  const change = watch.mock.calls[0]![2];
  change("change", "outer");
  first.close();
  change("change", "next");
  expect(events).toEqual([
    "mutator outer",
    "mutator inner",
    "duplicate inner",
    "late inner",
    "duplicate outer",
    "duplicate outer",
    "mutator next",
    "duplicate next",
    "late next",
  ]);
  for (const subscription of subscriptions) {
    subscription.close();
  }
  const replacement = observe(directory);
  first.close();
  watch.mock.calls.at(-1)![2]("change", "replacement");
  expect(replacement).toHaveBeenCalledWith("replacement", "change");
});

it("keeps shared-source snapshots when delivery replaces a subscription", () => {
  const directory = timedDirectory("source-reentrant");
  const watch = vi.spyOn(nativeWatchFs, "watch");
  const events: string[] = [];
  observe(
    directory,
    vi.fn((filename) => {
      events.push(`first ${filename}`);
      if (filename === "outer") {
        second.close();
        observe(
          directory,
          vi.fn((name) => events.push(`late ${name}`)),
          {
            reconcileIntervalMs: 90_000,
          },
        );
        change("change", "inner");
      }
    }),
  );
  const second = observeOwnedDirectory(directory, (filename) => events.push(`second ${filename}`), {
    reconcileIntervalMs: 60_000,
  });
  subscriptions.push(second);
  const change = watch.mock.calls[0]![2];
  change("change", "outer");
  change("change", "next");
  expect(events).toEqual(["first outer", "first inner", "late inner", "first next", "late next"]);
  expect(watch).toHaveBeenCalledOnce();
});

it("shares one watcher, forwards invalidation and reconciles an atomic replacement", async () => {
  vi.useFakeTimers({
    toFake: ["Date", "performance", "setTimeout", "clearTimeout", "setInterval", "clearInterval"],
  });
  const directory = tempDirs.make("owned-directory-external-");
  const filename = path.join(directory, "profiles");
  fs.writeFileSync(filename, "before");
  const watch = vi.spyOn(nativeWatchFs, "watch").mockImplementation(() => new SilentWatch());
  const listener = vi.fn(() => fs.readFileSync(filename, "utf8"));
  const otherListener = vi.fn();
  observe(directory, listener);
  observe(directory, otherListener);
  expect(watch).toHaveBeenCalledTimes(1);
  await promisify(execFile)(process.execPath, [
    "-e",
    "const fs = require('node:fs'); const p = process.argv[1]; fs.writeFileSync(p + '.tmp', 'after'); fs.renameSync(p + '.tmp', p);",
    filename,
  ]);
  await vi.advanceTimersByTimeAsync(300_000);
  expect(listener).toHaveLastReturnedWith("after");
  expect(otherListener).toHaveBeenCalledWith(undefined, undefined);
  expect(watch).toHaveBeenCalledTimes(1);
  listener.mockClear();
  const resolve = vi.spyOn(path, "resolve");
  const basename = vi.spyOn(path, "basename");
  for (let index = 0; index < 1_000; index++) {
    watch.mock.calls[0]![2]("rename", "state.sqlite-journal");
  }
  expect(listener).toHaveBeenCalledTimes(1_000);
  expect(basename).not.toHaveBeenCalled();
  listener.mockClear();
  watch.mock.calls[0]![2]("rename", "profiles");
  expect(listener).toHaveBeenCalledWith("profiles", "rename");
  listener.mockClear();
  watch.mock.calls[0]![2]("change", path.basename(directory));
  expect(listener).toHaveBeenCalledWith(path.basename(directory), "change");
  expect(watch).toHaveBeenCalledTimes(1);
  expect(resolve).not.toHaveBeenCalled();
  Object.defineProperty(process, "platform", { ...platform, value: "win32" });
  resolve.mockImplementation((...args: Parameters<typeof path.win32.resolve>) =>
    path.win32.resolve(...args),
  );
  basename.mockImplementation((...args: Parameters<typeof path.win32.basename>) =>
    path.win32.basename(...args),
  );
  const windowsRoot = "C:\\Users\\runner\\AppData\\Local\\Temp\\openclaw-root";
  const windowsListener = vi.fn();
  const windowsObservation = observeOwnedDirectory(windowsRoot, windowsListener);
  subscriptions.push(windowsObservation);
  expect(watch).toHaveBeenCalledTimes(2);
  const windowsClose = vi.spyOn(watch.mock.results[1]!.value, "close");
  watch.mock.calls[1]![2]("rename", `\\\\?\\${windowsRoot}-sibling`);
  expect(windowsClose).not.toHaveBeenCalled();
  watch.mock.calls[1]![2]("rename", `\\\\?\\${windowsRoot}`);
  expect(windowsClose).toHaveBeenCalledOnce();
  expect(watch).toHaveBeenCalledTimes(3);
  expect(watch.mock.calls[2]![0]).toBe(windowsRoot);
  expect(windowsObservation.isWatching()).toBe(true);
  windowsListener.mockClear();
  watch.mock.calls[2]![2]("change", "state.sqlite");
  expect(windowsListener).toHaveBeenCalledWith("state.sqlite", "change");
  const shortRoot = "C:\\Users\\RUNNER~1\\AppData\\Local\\Temp\\openclaw-planner";
  const longRoot = "C:\\Users\\runner\\AppData\\Local\\Temp\\openclaw-planner";
  subscriptions.push(observeOwnedDirectory(shortRoot, vi.fn()));
  expect(watch).toHaveBeenCalledTimes(4);
  const shortClose = vi.spyOn(watch.mock.results[3]!.value, "close");
  watch.mock.calls[3]![2]("rename", `\\\\?\\${longRoot}`);
  expect(shortClose).not.toHaveBeenCalled();
  Object.assign(watch.mock.results[3]!.value, { openedRoot: longRoot });
  watch.mock.calls[3]![2]("rename", `\\\\?\\${longRoot}-sibling`);
  expect(shortClose).not.toHaveBeenCalled();
  watch.mock.calls[3]![2]("rename", `\\\\?\\${longRoot}`);
  expect(shortClose).toHaveBeenCalledOnce();
  expect(watch).toHaveBeenCalledTimes(5);
  expect(watch.mock.calls[4]![0]).toBe(shortRoot);
});

it("ignores ancestor activity while observing missing subtree creation and replacement", async () => {
  const root = timedDirectory("ancestor");
  const agents = path.join(root, "agents");
  const watch = spyOnNativeWatch();
  const opened = () =>
    watch.mock.calls.filter((_, index) => watch.mock.results[index]?.type === "return");
  const changed = vi.fn();
  observe(path.join(agents, "work"), changed, { recursive: true });
  await vi.advanceTimersByTimeAsync(0);
  const [ancestor] = opened();
  expect(ancestor?.[0]).toBe(root);
  const close = vi.spyOn(watch.mock.results[watch.mock.calls.indexOf(ancestor!)]!.value, "close");
  const resolve = vi.spyOn(path, "resolve");
  for (let index = 0; index < 1_000; index++) {
    ancestor![2]("rename", "state.sqlite-journal");
    ancestor![2]("change", "agents-sibling");
  }
  expect(resolve).not.toHaveBeenCalled();
  resolve.mockRestore();
  ancestor![2]("change", path.basename(root));
  expect(changed).not.toHaveBeenCalled();
  expect(close).not.toHaveBeenCalled();
  expect(opened()).toHaveLength(1);
  fs.mkdirSync(agents);
  ancestor![2]("rename", "agents");
  await vi.advanceTimersByTimeAsync(0);
  expect(changed).toHaveBeenCalledOnce();
  expect(close).toHaveBeenCalledOnce();
  expect(opened().map(([directory]) => directory)).toEqual([root, agents]);
  changed.mockClear();
  opened()[1]![2]("rename", "agents");
  await vi.advanceTimersByTimeAsync(0);
  expect(changed).toHaveBeenCalledOnce();
  expect(opened().map(([directory]) => directory)).toEqual([root, agents, agents]);
});

it("re-admits an absent directory and invalidates after missed notifications", async () => {
  vi.useFakeTimers({
    toFake: ["Date", "performance", "setTimeout", "clearTimeout", "setInterval", "clearInterval"],
  });
  vi.setSystemTime(0);
  const root = tempDirs.make("owned-directory-missing-");
  const directory = path.join(root, "new");
  const listener = observe(directory);
  fs.mkdirSync(directory);
  await vi.advanceTimersByTimeAsync(30_000);
  expect(listener).toHaveBeenCalledWith(undefined, undefined);
  listener.mockClear();
  await vi.advanceTimersByTimeAsync(30_000);
  expect(listener).toHaveBeenCalledWith(undefined, undefined);
});
