import { createHash } from "node:crypto";
import type { Page, WebSocket } from "playwright";
import type { Stamp, StorageWindow } from "./storage-outcome.ts";

type Turn = "C" | "F" | "R";
type Markers = Record<Turn, { input: string; answer: string }>;
const turns = ["C", "F", "R"] as const;
const digest = (s: string) => createHash("sha256").update(s).digest("hex");
type Chat = NonNullable<StorageWindow["chat"][Turn]>;
type Fields<K extends keyof Chat> = Omit<NonNullable<Chat[K]>, keyof Stamp>;
type Request = {
  turn: Turn;
  sessionKey: string;
  key: string;
  rpc: string;
  sessionId: string | null;
  input: string;
};
type Reply = { ok: boolean; run: string | null; status: string | null; otherStatusHash?: string };
type Terminal = {
  turn: Turn;
  sessionKey: string;
  run: string;
  session: string;
  seq: number;
  state: string;
  answer: string | null;
  entry: string | null;
  yielded: boolean;
};
type Fact =
  | { kind: "send"; req: Request }
  | { kind: "reply"; req: Request; reply: Reply }
  | { kind: "event"; event: Terminal }
  | { kind: "abort-request"; rpc: string; run: string | null }
  | { kind: "abort-reply"; rpc: string; run: string | null; ok: boolean; aborted: boolean | null }
  | { kind: "open" | "close" | "capture-gap" };

type RecordValue = Record<string, unknown>;
const record = (x: unknown): RecordValue | undefined =>
  x !== null && typeof x === "object" && !Array.isArray(x) ? (x as RecordValue) : undefined;
const id = (x: unknown) => (typeof x === "string" && x.length > 0 ? x : null);

export function rawReply(ok: boolean, payload: unknown): Reply {
  const p = record(payload);
  const status = p?.status;
  if (typeof status !== "string") return { ok, run: id(p?.runId), status: null };
  const known = ["started", "in_flight", "ok", "error", "timeout"].includes(status);
  return {
    ok,
    run: id(p?.runId),
    status: known ? status : null,
    ...(!known ? { otherStatusHash: digest(status) } : {}),
  };
}

// Only the backend supplies admission branch evidence. Never manufacture a started ACK.
export function sendFields(req: Request, physicalSession: string): Fields<"send"> | undefined {
  if (!physicalSession || req.sessionId !== physicalSession) return undefined;
  return {
    session: physicalSession,
    run: req.key,
    rpc: req.rpc,
    requestKey: req.key,
    input: req.input,
  };
}
export function ackFields(
  req: Request,
  reply: Reply,
  physicalSession: string,
): Omit<Fields<"ack">, "branch"> | undefined {
  if (!sendFields(req, physicalSession) || !reply.ok || !reply.run || !reply.status)
    return undefined;
  return {
    session: physicalSession,
    run: reply.run,
    rpc: req.rpc,
    requestKey: req.key,
    rawStatus: reply.status,
  };
}

function uniqueMarkers(m: Markers) {
  const all = turns.flatMap((t) => [m[t].input, m[t].answer]);
  if (all.some((x) => !x.trim()) || new Set(all).size !== all.length)
    throw new Error("Need six distinct plain synthetic markers");
}

// Register on the suite-owned Page BEFORE its initial navigation. Never retain a whole frame.
export function watchChatSocket(
  page: Page,
  url: string,
  key: string,
  sessionId: string,
  m: Markers,
  emit: (epoch: number, receivedAt: number, fact: Fact) => void,
) {
  uniqueMarkers(m);
  let epoch = 0;
  const detach = new Set<() => void>();
  const observe = (ws: WebSocket) => {
    if (new URL(ws.url()).href !== new URL(url).href) return;
    const n = ++epoch;
    const runs = new Map<string, Turn | null>(),
      ambiguous = new Set<string>();
    const remember = (run: string, t: Turn) =>
      runs.set(run, !runs.has(run) || runs.get(run) === t ? t : null);
    const note = (fact: Fact) => emit(n, performance.now(), fact);
    const sends = new Map<string, Request>(),
      aborts = new Map<string, string | null>();
    const handle = (out: boolean, payload: string | Buffer) => {
      let f: RecordValue | undefined;
      try {
        f = record(JSON.parse(typeof payload === "string" ? payload : payload.toString("utf8")));
      } catch {
        note({ kind: "capture-gap" });
        return;
      }
      if (!f) return;
      const rpc = id(f.id);
      if (out && f.type === "req" && rpc) {
        const p = record(f.params);
        if (!p) return;
        if (sends.has(rpc) || aborts.has(rpc) || ambiguous.has(rpc)) {
          sends.delete(rpc);
          aborts.delete(rpc);
          ambiguous.add(rpc);
          note({ kind: "capture-gap" });
          return;
        }
        if (f.method === "chat.send" && p.sessionKey === key && p.deliver === false && !p.intent) {
          const turn = turns.find((t) => p.message === m[t].input);
          const k = id(p.idempotencyKey);
          if (!turn || !k) {
            note({ kind: "capture-gap" });
            return;
          }
          const req = {
            turn,
            sessionKey: key,
            key: k,
            rpc,
            sessionId: id(p.sessionId),
            input: digest(m[turn].input),
          };
          sends.set(rpc, req);
          if (req.sessionId === sessionId) remember(k, turn);
          note({ kind: "send", req });
        } else if (
          (f.method === "chat.abort" && p.sessionKey === key) ||
          (f.method === "sessions.abort" && p.key === key)
        ) {
          const run = id(p.runId);
          aborts.set(rpc, run);
          note({ kind: "abort-request", rpc, run });
        }
      } else if (!out && f.type === "res" && rpc && typeof f.ok === "boolean") {
        const req = sends.get(rpc);
        if (req) {
          const reply = rawReply(f.ok, f.payload);
          if (reply.ok && reply.run && req.sessionId === sessionId) remember(reply.run, req.turn);
          note({ kind: "reply", req, reply });
        } else if (aborts.has(rpc)) {
          const value = record(f.payload)?.aborted;
          note({
            kind: "abort-reply",
            rpc,
            run: aborts.get(rpc) ?? null,
            ok: f.ok,
            aborted: typeof value === "boolean" ? value : null,
          });
        }
      } else if (!out && f.type === "event" && f.event === "chat") {
        const p = record(f.payload),
          run = id(p?.runId);
        const turn = run && runs.get(run);
        if (
          !p ||
          !run ||
          !turn ||
          p.sessionKey !== key ||
          typeof p.seq !== "number" ||
          typeof p.state !== "string" ||
          !["status", "delta", "final", "error", "aborted"].includes(p.state)
        )
          return;
        const msg = record(p.message),
          content = msg?.content;
        const block =
          Array.isArray(content) && content.length === 1 ? record(content[0]) : undefined;
        const text =
          typeof content === "string" ? content : block?.type === "text" ? block.text : null;
        const matched =
          msg?.role === "assistant" ? turns.find((t) => m[t].answer === text) : undefined;
        note({
          kind: "event",
          event: {
            turn,
            run,
            sessionKey: key,
            session: sessionId,
            seq: p.seq,
            state: p.state,
            yielded: p.yielded === true,
            answer: matched ? digest(m[matched].answer) : null,
            entry: id(record(msg?.__openclaw)?.id),
          },
        });
      }
    };
    const sent = (f: { payload: string | Buffer }) => handle(true, f.payload);
    const received = (f: { payload: string | Buffer }) => handle(false, f.payload);
    const gap = () => note({ kind: "capture-gap" });
    const remove = () => {
      ws.off("framesent", sent)
        .off("framereceived", received)
        .off("socketerror", gap)
        .off("close", closed);
      detach.delete(remove);
    };
    const closed = () => {
      note({ kind: "close" });
      remove();
    };
    note({ kind: "open" });
    ws.on("framesent", sent)
      .on("framereceived", received)
      .on("socketerror", gap)
      .on("close", closed);
    detach.add(remove);
  };
  page.on("websocket", observe);
  return () => {
    page.off("websocket", observe);
    for (const remove of detach) remove();
  };
}

// Keep a handle to this exact pane; sampling a replacement pane would mask loss.
export async function bindChatPane(page: Page, key: string, m: Markers) {
  uniqueMarkers(m);
  const panes = await page.locator("section.chat[data-chat-session-key]:visible").elementHandles();
  if (panes.length !== 1) {
    await Promise.all(panes.map((p) => p.dispose()));
    throw new Error("Unbound visible chat pane");
  }
  const pane = panes[0];
  const source = await pane
    .evaluateHandle(
      (root, { key, m }) => {
        if (!(root instanceof HTMLElement) || root.dataset.chatSessionKey !== key)
          throw new Error("Wrong chat pane");
        const ts = ["C", "F", "R"] as const;
        const composer = () =>
          root.querySelector<HTMLTextAreaElement>(".agent-chat__composer-combobox textarea");
        const visible = (e: Element) => {
          if (!e.checkVisibility({ checkOpacity: true, checkVisibilityCSS: true })) return false;
          const r = e.getBoundingClientRect(),
            tree = e.getRootNode();
          const x0 = Math.max(0, r.left),
            x1 = Math.min(innerWidth, r.right);
          const y0 = Math.max(0, r.top),
            y1 = Math.min(innerHeight, r.bottom);
          if (x0 >= x1 || y0 >= y1 || !(tree instanceof Document || tree instanceof ShadowRoot))
            return false;
          return e.contains(tree.elementFromPoint((x0 + x1) / 2, (y0 + y1) / 2));
        };
        const button = (sel: string) =>
          Array.from(root.querySelectorAll<HTMLButtonElement>(sel)).find(visible);
        const draft = () => ts.find((t) => m[t].input === composer()?.value) ?? null;
        let edits = 0;
        const clicks: { at: number; action: "send" | "stop"; draft: (typeof ts)[number] | null }[] =
          [];
        const input = (e: Event) => {
          if (e.target === composer()) edits++;
        };
        const click = (e: MouseEvent) => {
          const target = e.composedPath().find((el) => el instanceof HTMLButtonElement);
          if (
            !e.isTrusted ||
            !(target instanceof HTMLButtonElement) ||
            root.dataset.chatSessionKey !== key
          )
            return;
          if (target.matches(".chat-send-btn--send,.chat-send-btn--stop")) {
            clicks.push({
              at: e.timeStamp,
              action: target.matches(".chat-send-btn--stop") ? "stop" : "send",
              draft: draft(),
            });
          }
        };
        let rerouted = false;
        const changed = (records: MutationRecord[]) => {
          if (records.some((r) => r.oldValue !== key) || root.dataset.chatSessionKey !== key)
            rerouted = true;
        };
        const route = new MutationObserver(changed);
        route.observe(root, {
          attributes: true,
          attributeFilter: ["data-chat-session-key"],
          attributeOldValue: true,
        });
        root.addEventListener("input", input, true);
        root.addEventListener("click", click, true);
        return {
          close() {
            route.disconnect();
            root.removeEventListener("input", input, true);
            root.removeEventListener("click", click, true);
          },
          read() {
            changed(route.takeRecords());
            if (
              rerouted ||
              !root.isConnected ||
              root.ownerDocument !== document ||
              root.dataset.chatSessionKey !== key ||
              !root.checkVisibility()
            )
              throw new Error("Lost mounted chat pane");
            const rows = [];
            for (const el of root.querySelectorAll<HTMLElement>(
              ".chat-group .chat-bubble[data-message-id] .chat-text",
            )) {
              const bubble = el.closest<HTMLElement>("[data-message-id]"),
                group = el.closest<HTMLElement>(".chat-group");
              if (
                !bubble ||
                !group ||
                !visible(el) ||
                group.matches(".chat-group--peer,.chat-group--forwarded")
              )
                continue;
              const role = group.classList.contains("assistant")
                ? "answer"
                : group.classList.contains("user")
                  ? "input"
                  : null;
              if (!role) continue;
              const marker = ts.find((t) => el.innerText === m[t][role]);
              if (!marker) continue;
              const badge = group.querySelector<HTMLElement>(".chat-send-status[data-send-state]");
              const label = badge?.querySelector<HTMLElement>('[role="status"]');
              const copy = label && visible(label) ? label.innerText : null;
              const state = badge && visible(badge) ? badge.dataset.sendState : null;
              const single = group.querySelectorAll(".chat-bubble[data-message-id]").length === 1;
              rows.push({
                turn: marker,
                role,
                entry: bubble.dataset.entryId ?? null,
                streaming: group.dataset.chatStreaming === "true",
                badge:
                  role === "input" && single && state
                    ? {
                        state: [
                          "failed",
                          "held",
                          "waiting-model",
                          "submitting",
                          "waiting-idle",
                          "waiting-reconnect",
                          "sending",
                        ].includes(state)
                          ? state
                          : null,
                        copy:
                          copy &&
                          [
                            "Not sent",
                            "Needs review",
                            "Applying session settings",
                            "Waiting to send",
                            "Waiting for reconnect",
                            "Sending…",
                          ].includes(copy)
                            ? copy
                            : null,
                        retry:
                          !!badge &&
                          Array.from(badge.querySelectorAll("button.chat-send-status__retry")).some(
                            visible,
                          ),
                      }
                    : null,
              });
            }
            const box = composer(),
              stop = button(".chat-send-btn--stop");
            return {
              key,
              rows,
              clicks: clicks.slice(),
              edits,
              documentClock: performance.timeOrigin,
              draft: draft(),
              emptyDraft: box && visible(box) ? box.value === "" : null,
              disabled: box && visible(box) ? box.disabled : null,
              stop: stop ? (stop.disabled ? "disabled" : "enabled") : "not-observed",
              sendBusy: button(".chat-send-btn--send")?.getAttribute("aria-busy") ?? null,
              failures: Array.from(
                root.querySelectorAll<HTMLElement>(".chat-run-failure-row[data-run-failure]"),
              )
                .filter(visible)
                .map((x) => x.dataset.runFailure),
            };
          },
        };
      },
      { key, m },
    )
    .finally(() => pane.dispose());
  return {
    async sample() {
      const lo = performance.now(),
        value = await source.evaluate((s) => s.read()),
        hi = performance.now();
      return {
        lo,
        hi,
        value: {
          ...value,
          rows: value.rows.map((row) => ({
            ...row,
            digest: digest(row.role === "answer" ? m[row.turn].answer : m[row.turn].input),
          })),
        },
      };
    },
    close: async () => {
      try {
        await source.evaluate((s) => s.close());
      } finally {
        await source.dispose();
      }
    },
  };
}
type Sample = Awaited<ReturnType<Awaited<ReturnType<typeof bindChatPane>>["sample"]>>["value"];
// The row contributes its own digest; a public final may not supply an entry ID at all.
export function renderedAnswer(
  sample: Pick<Sample, "key" | "rows">,
  terminal: Terminal,
): Fields<"view"> | undefined {
  if (
    sample.key !== terminal.sessionKey ||
    terminal.state !== "final" ||
    terminal.yielded ||
    !terminal.entry ||
    !terminal.answer
  )
    return undefined;
  const matches = sample.rows.filter((r) => r.role === "answer" && r.entry === terminal.entry);
  if (matches.length !== 1) return undefined;
  return {
    session: terminal.session,
    run: terminal.run,
    state: matches[0].streaming ? "preview" : "final",
    answer: matches[0].digest,
  };
}

export function terminalFields(event: Terminal): Fields<"terminal"> | undefined {
  const { run, session, state, answer } = event;
  if (state === "error" || state === "aborted") return { run, session, state };
  if (state === "final" && !event.yielded && answer) return { run, session, state, answer };
  return undefined;
}

// Only the badge's queue-level claim. A Retry button does not assert repeat safety.
export function queuePresentation(badge: NonNullable<Sample["rows"][number]["badge"]>) {
  if (!badge.state || !badge.copy) return "unknown";
  if (badge.state === "failed") return badge.copy === "Not sent" ? "queue-error" : "copy-conflict";
  if (badge.state === "held")
    return badge.copy === "Needs review" ? "queue-uncertain" : "copy-conflict";
  const expected: Record<string, readonly string[]> = {
    "waiting-model": ["Applying session settings"],
    submitting: ["Waiting to send"],
    "waiting-idle": ["Waiting to send"],
    "waiting-reconnect": ["Waiting for reconnect", "Waiting to send"],
    sending: ["Sending…", "Waiting to send"],
  };
  return expected[badge.state]?.includes(badge.copy) ? "pending" : "copy-conflict";
}

export function inputView(
  sample: Pick<Sample, "key" | "rows">,
  req: Request,
  physicalSession: string,
): Fields<"view"> | undefined {
  const send = sendFields(req, physicalSession);
  if (!send || sample.key !== req.sessionKey) return undefined;
  const rows = sample.rows.filter(
    (r) =>
      r.role === "input" &&
      r.turn === req.turn &&
      r.entry === req.key + ":user" &&
      r.digest === req.input,
  );
  if (rows.length !== 1 || !rows[0].badge) return undefined;
  const status = queuePresentation(rows[0].badge);
  if (status !== "queue-error" && status !== "queue-uncertain") return undefined;
  return {
    session: send.session,
    run: send.run,
    state: status === "queue-error" ? "error" : "uncertain",
  };
}
