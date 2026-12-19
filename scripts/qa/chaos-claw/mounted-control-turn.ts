import type { ElementHandle, Locator } from "playwright";

const sendButton =
  'button.chat-send-btn--send[aria-label="Send message"]:not(.chat-send-btn--dictation-commit):not([aria-busy="true"]):not(:disabled)';
const answerGroup =
  '.chat-group.assistant:not(.chat-group--peer,.chat-group--forwarded):not([data-chat-streaming="true"]) .chat-bubble';

export async function runMountedControlTurn<T, P, D>(o: {
  pane: Locator;
  key: string;
  prompt: string;
  answer: string;
  onlyAnswer: boolean;
  bound: <V>(p: Promise<V>) => Promise<V>;
  belongsToOriginal?: (button: ElementHandle<HTMLElement | SVGElement>) => Promise<boolean>;
  sendMs: () => number;
  answerMs: () => number;
  prepare: () => Promise<P>;
  beforeDispatch: (prepared: P) => D;
  returned: () => void;
  terminal: () => Promise<T>;
  rendering: () => void;
}) {
  const { pane, bound } = o;
  const guard = (ok: unknown) => {
    if (!ok) throw new Error("unbound mounted control turn");
  };
  const box = pane.locator(".agent-chat__composer-combobox textarea");
  const send = pane.locator(sendButton);
  guard(
    (await bound(pane.count())) === 1 &&
      (await bound(pane.getAttribute("data-chat-session-key"))) === o.key,
  );
  guard((await bound(box.inputValue())) === "");
  await bound(box.fill(o.prompt, { timeout: o.sendMs() }));
  await bound(send.waitFor({ state: "visible", timeout: o.sendMs() }));
  guard((await bound(box.inputValue())) === o.prompt);
  const prepared = await o.prepare();
  await bound(
    pane.locator("button.chat-send-btn--stop").waitFor({ state: "hidden", timeout: o.sendMs() }),
  );
  const button = await bound(send.elementHandle({ timeout: o.sendMs() }));
  if (!button) throw new Error("missing mounted control send");
  let dispatch: D;
  try {
    guard(
      (await bound(box.inputValue())) === o.prompt &&
        (await bound(
          button.evaluate(
            (el, k) =>
              el.isConnected &&
              el.closest("section.chat")?.getAttribute("data-chat-session-key") === k,
            o.key,
          ),
        )),
    );
    if (o.belongsToOriginal) guard(await bound(o.belongsToOriginal(button)));
    const timeout = o.sendMs();
    dispatch = o.beforeDispatch(prepared);
    await bound(button.click({ timeout }));
    o.returned();
  } finally {
    const disposal = button.dispose();
    void disposal.catch(() => {});
    await bound(disposal);
  }
  const terminal = await o.terminal();
  o.rendering();
  const answers = pane.locator(
    answerGroup + (o.onlyAnswer ? "" : "[data-message-id][data-entry-id]") + " .chat-text",
  );
  const escaped = o.answer.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  const matching = answers.filter({ hasText: new RegExp("^\\s*" + escaped + "\\s*$") });
  await bound(matching.waitFor({ state: "visible", timeout: o.answerMs() }));
  guard(
    (await bound(matching.count())) === 1 &&
      (!o.onlyAnswer || (await bound(answers.filter({ visible: true }).count())) === 1),
  );
  const rendered = await bound(
    matching.evaluate((el) => ({
      text: (el as HTMLElement).innerText,
      entry: el.closest<HTMLElement>(".chat-bubble")?.dataset.entryId ?? null,
    })),
  );
  guard(rendered.text === o.answer && (o.onlyAnswer || Boolean(rendered.entry)));
  return { prepared, dispatch, terminal, rendered, answers, matching };
}
