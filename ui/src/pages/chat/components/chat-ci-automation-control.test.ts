/* @vitest-environment jsdom */
import { beforeEach, describe, expect, it, onTestFinished, vi } from "vitest";
import { createDeferred } from "../../../../../test/helpers/promise.js";
import { GatewayBrowserClient } from "../../../api/gateway.ts";
import type { CronJob } from "../../../api/types.ts";
import {
  ciAutomationJobSpec,
  type CiAutomationOption,
} from "../../../lib/session-pr-automation-spec.ts";
import {
  createHello as hello,
  createGatewayHarness,
  flushSync,
} from "../../../lib/session-pull-requests.test-support.ts";
import { waitForSolid } from "../../../test-helpers/solid-settle.ts";
import type { ChatCiAutomationElement } from "./chat-ci-automation-control.tsx";
import "./chat-ci-automation-control.tsx";

const sessionKey = "agent:main:dashboard:ci-test";
const cronStatus = { enabled: true, triggersEnabled: true, jobs: 0 };
const pr = {
  owner: "example",
  repo: "project",
  number: 42,
  branch: "feature",
  title: "CI controls",
  state: "open" as const,
  url: "https://github.com/example/project/pull/42",
};
function inventory(jobs: CronJob[]) {
  return {
    jobs,
    total: jobs.length,
    limit: 200,
    offset: 0,
    hasMore: false,
    nextOffset: null,
    snapshotRevision: "inventory",
  };
}
function job(sessionId: string, option: CiAutomationOption = "autoFix"): CronJob {
  return {
    ...ciAutomationJobSpec({ ...pr, agentId: "main", sessionKey, sessionId }, option),
    id: option + "-" + sessionId,
    enabled: true,
    createdAtMs: 1,
    updatedAtMs: 1,
    state: {},
    configRevision: "v1",
  };
}

type WriteReply = Promise<unknown> | ((params: unknown) => Promise<unknown>);
class Fixture {
  readonly harness = createGatewayHarness();
  readonly client = new GatewayBrowserClient({ url: "ws://example.test" });
  readonly root = document.createElement("details");
  readonly element: ChatCiAutomationElement;
  jobs: CronJob[] = [];
  read?: Promise<ReturnType<typeof inventory>>;
  writes: Partial<Record<"cron.add" | "cron.update", WriteReply>> = {};
  readonly request = vi.spyOn(this.client, "request").mockImplementation(async (method, params) => {
    if (method === "cron.status") {
      return { ...cronStatus, jobs: this.jobs.length };
    }
    const write =
      method === "cron.add" || method === "cron.update" ? this.writes[method] : undefined;
    return typeof write === "function"
      ? write(params)
      : (write ?? this.read ?? inventory(this.jobs));
  });

  constructor() {
    this.snapshot({ client: this.client, hello: hello(["operator.admin"]) });
    this.root.className = "chat-pr__checks";
    document.body.append(this.root);
    onTestFinished(() => {
      this.root.replaceChildren();
      this.root.remove();
      vi.restoreAllMocks();
    });
    this.root.append(document.createElement("openclaw-chat-ci-automation"));
    this.element = this.root.querySelector<ChatCiAutomationElement>("openclaw-chat-ci-automation")!;
    Object.assign(this.element, { pullRequest: pr, gateway: this.harness.gateway, sessionKey });
  }
  async paint(sessionId: string) {
    this.element.sessionId = sessionId;
    await this.element.updateComplete;
  }
  async open(settled = true) {
    await new Promise<void>((resolve) => {
      this.root.addEventListener("toggle", () => resolve(), { once: true });
      this.root.open = true;
    });
    await this.element.updateComplete;
    if (settled) {
      await this.settle();
    }
  }
  async settle() {
    await flushSync();
    await this.element.updateComplete;
    await flushSync();
    await this.element.updateComplete;
  }
  checkbox(option: CiAutomationOption = "autoFix") {
    return this.root.querySelector<HTMLInputElement>(`input[name="${option}"]`)!;
  }
  calls(method: string) {
    return this.request.mock.calls.filter(([name]) => name === method);
  }
  snapshot(patch: Partial<Fixture["harness"]["gateway"]["snapshot"]>) {
    this.harness.setSnapshot({ ...this.harness.gateway.snapshot, ...patch });
  }
  toggles(fix: boolean, merge: boolean) {
    expect([this.checkbox().checked, this.checkbox("autoMerge").checked]).toEqual([fix, merge]);
  }
}
describe("CI automation popup scope", () => {
  let h: Fixture;
  beforeEach(async () => {
    h = new Fixture();
    await h.paint("first");
  });
  it("renders and clears the recipe blocker without disabling auto-fix", async () => {
    const blocked = "Feedback remains unresolved; successful no-op stays quiet but observing";
    const fix = job("first");
    fix.state.triggerState = { blocked };
    h.jobs = [fix];
    await h.open();
    expect(h.checkbox().checked).toBe(true);
    expect(h.root.querySelector('[role="status"]')?.textContent).toContain(blocked);
    h.jobs = [{ ...fix, state: { triggerState: { blocked: null } } }];
    h.harness.emit({}, "cron.inventory.changed");
    await waitForSolid(() => expect(h.root.textContent).not.toContain(blocked));
    expect(h.checkbox().checked).toBe(true);
  });
  it("shimmers the Monitoring rows until the inventory is ready", async () => {
    const read = createDeferred<ReturnType<typeof inventory>>();
    h.read = read.promise;
    h.element.menuPresentation = true;
    await h.open(false);
    const labels = () => [...h.root.querySelectorAll(".chat-ci__automation-label")];
    await waitForSolid(() => {
      expect(h.calls("cron.list")).toHaveLength(1);
      const fieldset = h.root.querySelector("fieldset");
      expect(fieldset?.disabled).toBe(true);
      expect(fieldset?.getAttribute("aria-busy")).toBe("true");
      expect(labels().map((label) => label.classList.contains("text-shimmer"))).toEqual([
        true,
        true,
        true,
      ]);
      const status = h.root.querySelector('[role="status"]');
      expect(status?.textContent).toBe("Loading…");
      expect(status?.classList.contains("sr-only")).toBe(true);
    });
    read.resolve(inventory([]));
    await waitForSolid(() => {
      const fieldset = h.root.querySelector("fieldset");
      expect(fieldset?.disabled).toBe(false);
      expect(fieldset?.hasAttribute("aria-busy")).toBe(false);
      expect(labels().some((label) => label.classList.contains("text-shimmer"))).toBe(false);
      expect(h.root.querySelector('[role="status"]')).toBeNull();
    });
  });

  it("keeps controls disabled through an initial read failure and enables an empty retry", async () => {
    const read = createDeferred<ReturnType<typeof inventory>>();
    h.read = read.promise;
    await h.open(false);
    expect(h.checkbox().closest("fieldset")?.disabled).toBe(true);
    read.reject(new Error("Inventory unavailable"));
    await waitForSolid(() => {
      expect(h.root.querySelector('[role="alert"]')?.textContent).toContain(
        "Inventory unavailable",
      );
      expect(h.checkbox().closest("fieldset")?.disabled).toBe(true);
    });
    h.read = undefined;
    h.root.querySelector<HTMLButtonElement>(".chat-ci__automation-retry")!.click();
    await waitForSolid(() => {
      expect(h.root.querySelector('[role="alert"]')).toBeNull();
      expect(h.checkbox().closest("fieldset")?.disabled).toBe(false);
    });
    expect(h.calls("cron.list")).toHaveLength(2);
    h.toggles(false, false);
  });

  it("keeps concurrent intents across stale inventory and out-of-order acknowledgements", async () => {
    const staleRead = createDeferred<ReturnType<typeof inventory>>();
    const fixWrite = createDeferred<CronJob>();
    const mergeWrite = createDeferred<{ job: CronJob }>();
    const fix = job("first");
    const merge = job("first", "autoMerge");
    h.jobs = [fix];
    h.writes = { "cron.update": fixWrite.promise, "cron.add": mergeWrite.promise };
    await h.open();
    const fixInput = h.checkbox();
    const before = h.root.textContent;
    h.read = staleRead.promise;
    h.harness.emit({}, "cron.inventory.changed");
    await waitForSolid(() => expect(h.calls("cron.list")).toHaveLength(2));
    await h.element.updateComplete;
    expect(h.checkbox()).toBe(fixInput);
    h.checkbox().click();
    expect(h.checkbox().checked).toBe(false);
    await h.element.updateComplete;
    expect(h.checkbox().checked).toBe(false);
    expect(h.checkbox().closest("fieldset")?.disabled).toBe(false);
    expect(h.checkbox("autoMerge").disabled).toBe(false);
    expect(h.root.textContent).toBe(before);
    expect(h.root.querySelector('a[href*="?job="]')).toBeNull();
    h.checkbox("autoMerge").click();
    await h.element.updateComplete;
    h.toggles(false, true);
    expect(h.checkbox("autoArchive").disabled).toBe(false);
    h.read = undefined;
    staleRead.resolve(inventory([job("first")]));
    await h.settle();
    h.toggles(false, true);
    expect(h.checkbox()).toBe(fixInput);
    h.jobs.push(merge);
    mergeWrite.resolve({ job: merge });
    h.harness.emit({}, "cron.inventory.changed");
    h.harness.emit({}, "cron.inventory.changed");
    await h.settle();
    expect(h.checkbox()).toMatchObject({ checked: false, disabled: true });
    expect(h.checkbox("autoMerge").disabled).toBe(false);
    expect(h.calls("cron.list")).toHaveLength(2);
    const disabledFix = { ...fix, enabled: false, configRevision: "v2" };
    h.jobs = [disabledFix, merge];
    fixWrite.resolve(disabledFix);
    await waitForSolid(() => expect(h.calls("cron.list")).toHaveLength(3));
    await waitForSolid(() => h.toggles(false, true));
    h.toggles(false, true);
    expect(h.checkbox().disabled).toBe(false);
    expect(h.root.textContent).toBe(before);
  });

  it("retains a lost-ack error through sibling completion and reconciles without replay", async () => {
    const fixWrite = createDeferred<{ job: CronJob }>();
    const mergeWrite = createDeferred<{ job: CronJob }>();
    h.writes["cron.add"] = (params) =>
      (params as { declarationKey: string }).declarationKey.endsWith(":autoFix")
        ? fixWrite.promise
        : mergeWrite.promise;
    await h.open();
    h.checkbox().click();
    h.checkbox("autoMerge").click();
    h.harness.emit({}, "cron.inventory.changed");
    fixWrite.reject(new Error("Lost acknowledgement"));
    await h.settle();
    h.toggles(false, true);
    expect(h.root.textContent).toContain("Lost acknowledgement");
    expect(h.checkbox().closest("fieldset")?.disabled).toBe(true);
    expect(h.root.querySelector<HTMLButtonElement>(".chat-ci__automation-retry")!.disabled).toBe(
      true,
    );
    h.jobs = [job("first"), job("first", "autoMerge")];
    h.writes = {};
    mergeWrite.resolve({ job: job("first", "autoMerge") });
    await waitForSolid(() => h.toggles(true, true));
    expect(h.root.textContent).toContain("Lost acknowledgement");
    const retryRead = createDeferred<ReturnType<typeof inventory>>();
    h.read = retryRead.promise;
    h.root.querySelector<HTMLButtonElement>(".chat-ci__automation-retry")!.click();
    await h.settle();
    expect(h.root.querySelector('[role="alert"]')).toBeNull();
    retryRead.resolve(inventory(h.jobs));
    await h.settle();
    expect(h.root.querySelector('[role="alert"]')).toBeNull();
    expect(h.calls("cron.add")).toHaveLength(2);
  });

  it.each(["identity", "connection", "read scope"])(
    "settles a visible popup without %s until its prerequisites change",
    async (missing) => {
      if (missing === "identity") {
        await h.paint("");
      } else if (missing === "connection") {
        h.snapshot({ phase: "reconnecting" });
      } else {
        h.snapshot({ hello: hello(["operator.sessions.read"]) });
      }
      await h.open(false);
      expect(h.request).not.toHaveBeenCalled();
      expect(h.checkbox().closest("fieldset")?.disabled).toBe(true);
    },
  );

  it("reloads the inventory when the conversation already has the automation", async () => {
    await h.open();
    h.toggles(false, false);
    h.writes["cron.add"] = () => {
      h.jobs = [job("first")];
      return Promise.reject(
        Object.assign(new Error("This automation is already set up in this conversation."), {
          details: {
            code: "cron_declaration_exists",
            ownedByCaller: false,
            mutationAccepted: false,
          },
        }),
      );
    };
    const reads = h.calls("cron.list").length;
    h.checkbox().click();
    await h.settle();
    await waitForSolid(() => {
      expect(h.calls("cron.list")).toHaveLength(reads + 1);
      h.toggles(true, false);
    });
    expect(h.root.querySelector('[role="alert"]')).toBeNull();
    expect(h.calls("cron.add")).toHaveLength(1);
  });

  it("ignores a delayed inventory after session replacement", async () => {
    const oldRead = createDeferred<ReturnType<typeof inventory>>();
    h.jobs = [job("first")];
    h.read = oldRead.promise;
    await h.open(false);
    const signal = h.calls("cron.list")[0]?.[2]?.signal;
    h.element.sessionId = "replacement";
    expect(signal?.aborted).toBe(true);
    expect(h.root.open).toBe(false);
    await h.element.updateComplete;
    h.jobs = [];
    h.read = undefined;
    await h.open();
    oldRead.resolve(inventory([job("first")]));
    await h.settle();
    expect(h.checkbox().checked).toBe(false);
    expect(h.checkbox().closest("fieldset")?.disabled).toBe(false);
    expect(h.root.textContent).not.toContain("fix-first");
  });

  it("retires old inventory before another toggle can target a replacement session", async () => {
    await h.open();
    h.element.sessionId = "replacement";
    h.checkbox("autoMerge").click();
    expect(h.calls("cron.add")).toHaveLength(0);
    await h.settle();
    expect(h.root.open).toBe(false);
  });

  it("settles an admitted write while hidden and refreshes when presented again", async () => {
    const pending = createDeferred<{ job: CronJob }>();
    h.writes["cron.add"] = pending.promise;
    await h.open();
    h.checkbox().click();
    await h.element.updateComplete;
    h.element.presented = false;
    await h.settle();
    expect(h.checkbox()).toMatchObject({ checked: true, disabled: true });
    h.element.presented = true;
    await h.settle();
    expect(h.checkbox().disabled).toBe(true);
    expect(h.calls("cron.list")).toHaveLength(1);
    h.element.presented = false;
    h.jobs = [job("first")];
    pending.resolve({ job: h.jobs[0]! });
    await h.settle();
    expect(h.calls("cron.add")).toHaveLength(1);
    expect(h.calls("cron.list")).toHaveLength(1);
    expect(h.checkbox()).toMatchObject({ checked: true, disabled: false });
    h.element.presented = true;
    await h.settle();
    expect(h.root.open).toBe(true);
    expect(h.calls("cron.list")).toHaveLength(2);
    expect(h.calls("cron.add")).toHaveLength(1);
  });

  it.each(["session", "auth", "gateway"])(
    "ignores a rejected write after %s replacement",
    async (change) => {
      const pending = createDeferred<{ job: CronJob }>();
      h.writes["cron.add"] = pending.promise;
      await h.open();
      h.checkbox().click();
      await h.element.updateComplete;
      if (change === "session") {
        await h.paint("replacement");
        await h.open(false);
      } else if (change === "auth") {
        h.snapshot({ hello: hello(["operator.read"]) });
      } else {
        h.element.gateway = createGatewayHarness().gateway;
      }
      await h.settle();
      await waitForSolid(() =>
        expect(h.checkbox()).toMatchObject({ checked: false, disabled: false }),
      );
      if (change === "session") {
        expect(h.checkbox().closest("fieldset")?.disabled).toBe(false);
      }
      pending.reject(new Error("Old context failure"));
      await h.settle();
      expect(h.root.textContent).not.toContain("Old context failure");
      expect(h.checkbox().checked).toBe(false);
      expect(h.calls("cron.add")).toHaveLength(1);
    },
  );

  it("does not apply an old write to a reconnected Gateway or replay it", async () => {
    const pending = createDeferred<CronJob>();
    h.jobs = [job("first")];
    h.writes["cron.update"] = pending.promise;
    await h.open();
    expect(h.checkbox().checked).toBe(true);
    h.checkbox().checked = false;
    h.checkbox().dispatchEvent(new Event("change"));
    await h.element.updateComplete;
    expect(h.calls("cron.update")).toHaveLength(1);
    h.snapshot({ phase: "reconnecting" });
    await h.element.updateComplete;
    h.writes = {};
    h.snapshot({ phase: "connected" });
    await waitForSolid(() =>
      expect(h.checkbox()).toMatchObject({ checked: true, disabled: false }),
    );
    expect(h.checkbox().closest("fieldset")?.disabled).toBe(false);
    pending.resolve({ ...job("first"), enabled: false });
    await h.settle();
    expect(h.checkbox().checked).toBe(true);
    expect(h.calls("cron.update")).toHaveLength(1);
  });
});
