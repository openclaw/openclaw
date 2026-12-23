import { describe, expect, it } from "vitest";
import { createControlUiInjectionCommitOwner } from "../../../scripts/lib/control-ui-injection-commit.ts";

function createFixture() {
  const iframe = document.createElement("iframe");
  document.body.append(iframe);
  const target = iframe.contentWindow;
  const doc = iframe.contentDocument;
  if (!target || !doc) {
    iframe.remove();
    throw new Error("Injection fixture realm was not created");
  }
  const script = doc.createElement("script");
  script.textContent = `
    const __name = fn => fn;
    const pane = document.createElement("openclaw-chat-pane");
    pane.className = "chat-pane-cache__pane--active";
    pane.sessionKey = "synthetic-session";
    pane.transcriptLoading = false;
    pane.state = {client: {}, connectionEpoch: 1, connected: true, chatMessages: []};
    let resolveEarly, resolveCurrent, rejectCurrent;
    const early = new Promise(resolve => { resolveEarly = resolve; });
    const current = new Promise((resolve, reject) => {
      resolveCurrent = resolve;
      rejectCurrent = reject;
    });
    let commit = early, reads = 0;
    Object.defineProperty(pane, "updateComplete", {get() { reads++; return commit; }});
    document.body.append(pane);
    const owner = (${createControlUiInjectionCommitOwner.toString()})(pane.sessionKey);
    window.injectionFixture = {
      pane, owner, resolveEarly, resolveCurrent, rejectCurrent,
      useCurrent() { commit = current; },
      ready() { pane.state.chatMessages = [{__openclaw: {id: "injected", seq: 7}}]; },
      get reads() { return reads; }
    };
  `;
  doc.body.append(script);
  const fixture = Reflect.get(target, "injectionFixture") as {
    pane: HTMLElement & {
      transcriptLoading: boolean;
      state: { client: object; chatMessages: unknown[] };
    };
    owner: ReturnType<typeof createControlUiInjectionCommitOwner>;
    resolveEarly: () => void;
    resolveCurrent: () => void;
    rejectCurrent: (error: Error) => void;
    useCurrent: () => void;
    ready: () => void;
    reads: number;
  };
  return { fixture, dispose: () => iframe.remove() };
}

describe("serialized injection commit owner", () => {
  it("waits for the ready publication's commit rather than an earlier settled frame", async () => {
    const { fixture, dispose } = createFixture();
    try {
      const beforeReady = fixture.owner.isCommitted("injected", 7);
      fixture.resolveEarly();
      await Promise.resolve();
      const afterEarly = fixture.owner.isCommitted("injected", 7);
      fixture.useCurrent();
      fixture.ready();
      const beforeCurrent = fixture.owner.isCommitted("injected", 7);
      const reads = fixture.reads;
      fixture.resolveCurrent();
      await Promise.resolve();
      const afterCurrent = fixture.owner.isCommitted("injected", 7);
      expect([beforeReady, afterEarly, beforeCurrent, afterCurrent]).toEqual([
        false,
        false,
        false,
        true,
      ]);
      expect(reads).toBe(1);
    } finally {
      dispose();
    }
  });

  it("does not capture a frame while the exact history is still loading", async () => {
    const { fixture, dispose } = createFixture();
    try {
      fixture.ready();
      fixture.pane.transcriptLoading = true;
      fixture.useCurrent();
      expect(fixture.owner.isCommitted("injected", 7)).toBe(false);
      expect(fixture.reads).toBe(0);
      fixture.pane.transcriptLoading = false;
      expect(fixture.owner.isCommitted("injected", 8)).toBe(false);
      expect(fixture.reads).toBe(0);
      expect(fixture.owner.isCommitted("injected", 7)).toBe(false);
      fixture.resolveCurrent();
      await Promise.resolve();
      expect(fixture.owner.isCommitted("injected", 7)).toBe(true);
    } finally {
      dispose();
    }
  });

  it.each(["pending", "settled"])(
    "permanently rejects a replaced publication after its commit is %s",
    async (phase) => {
      const { fixture, dispose } = createFixture();
      try {
        fixture.useCurrent();
        fixture.ready();
        expect(fixture.owner.isCommitted("injected", 7)).toBe(false);
        if (phase === "settled") {
          fixture.resolveCurrent();
          await Promise.resolve();
          expect(fixture.owner.isCommitted("injected", 7)).toBe(true);
        }
        const publication = fixture.pane.state.chatMessages;
        fixture.ready();
        expect(() => fixture.owner.isCommitted("injected", 7)).toThrow(
          "Injection commit fence failed",
        );
        fixture.pane.state.chatMessages = publication;
        fixture.resolveCurrent();
        await Promise.resolve();
        expect(() => fixture.owner.isCommitted("injected", 7)).toThrow(
          "Injection commit fence failed",
        );
        expect(fixture.reads).toBe(1);
      } finally {
        dispose();
      }
    },
  );

  it("records lost readiness inside fulfillment without an unhandled rejection", async () => {
    const { fixture, dispose } = createFixture();
    try {
      fixture.ready();
      fixture.useCurrent();
      expect(fixture.owner.isCommitted("injected", 7)).toBe(false);
      fixture.pane.transcriptLoading = true;
      fixture.resolveCurrent();
      await Promise.resolve();
      fixture.pane.transcriptLoading = false;
      expect(() => fixture.owner.isCommitted("injected", 7)).toThrow(
        "Injection commit fence failed",
      );
    } finally {
      dispose();
    }
  });

  it.each(["owner", "rejection"])("records commit %s failures", async (failure) => {
    const { fixture, dispose } = createFixture();
    try {
      fixture.ready();
      fixture.useCurrent();
      expect(fixture.owner.isCommitted("injected", 7)).toBe(false);
      if (failure === "owner") {
        fixture.pane.state.client = {};
        fixture.resolveCurrent();
      } else {
        fixture.rejectCurrent(new Error("Synthetic commit failure"));
      }
      await Promise.resolve();
      expect(() => fixture.owner.isCommitted("injected", 7)).toThrow(
        "Injection commit fence failed",
      );
    } finally {
      dispose();
    }
  });
});
