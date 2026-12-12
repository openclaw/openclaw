import { t } from "./i18n/index.js";
/** Settings → Stores & sharing: owner grants that let a group or channel
 * conversation use an agent's private knowledge. */
import { button, el } from "./page-dom.js";
import type { Snapshot } from "./store-entries.js";
import type { GrantChangeInput, GrantEntry } from "./stores-contract.js";
import { icon } from "./ui-icons.js";

type Access = GrantEntry["access"];
/** A conversation the operator can see, for labels and the grant picker. */
type GrantSession = { key: string; label?: string; displayName?: string; archived?: boolean };
/** Only the scoped list supplies picker and status facts. The already-loaded
 * application roster may supply an exact title when that list is incomplete. */
export type GrantSessions = {
  rows: GrantSession[];
  complete: boolean;
  roster: () => readonly GrantSession[];
};
const title = (s: GrantSession) => s.label?.trim() || s.displayName?.trim() || s.key;

const ACCESS: Access[] = ["read", "read-write"];

// A grant also covers keys that extend it with ":" (threads, topics), matching
// Knowledge's own lookup.
const covers = (grant: string, key: string) => key === grant || key.startsWith(grant + ":");

/** Conversation access for one agent: current grants, their mode, and adding one. */
export function conversationAccessSection(
  snapshot: Snapshot,
  agentId: string,
  agentName: string,
  sessions: GrantSessions | undefined,
  save: (sessionKey: string, access: GrantChangeInput["access"]) => Promise<string | undefined>,
  appliedMessage = "",
) {
  const root = el("section", undefined, "knowledge-store-inventory knowledge-grants");
  root.append(
    el("h3", t("knowledge.access.title"), "knowledge-eyebrow"),
    el("p", t("knowledge.access.intro", { agent: agentName }), "knowledge-muted"),
  );
  const entries = snapshot.grants.entries.filter((g) => g.agent === agentId),
    rows = sessions?.rows ?? [],
    byKey = new Map(rows.map((s) => [s.key, s])),
    feedback = el("p", appliedMessage, "knowledge-dialog-feedback");
  const rosterNames = new Map<string, string>();
  if (sessions && !sessions.complete) {
    const unresolved = new Set(
      entries.filter((g) => !byKey.has(g.sessionKey)).map((g) => g.sessionKey),
    );
    if (unresolved.size) {
      for (const row of sessions.roster()) {
        if (unresolved.has(row.key)) {
          rosterNames.set(row.key, title(row));
        }
      }
    }
  }
  feedback.setAttribute("role", "status");
  feedback.setAttribute("aria-live", "polite");
  const disabled = !snapshot.canChange;
  let busy = false;
  const run = async (
    key: string,
    access: GrantChangeInput["access"],
    controls: (HTMLButtonElement | HTMLSelectElement)[],
  ) => {
    if (busy) {
      return;
    }
    busy = true;
    for (const c of controls) {
      c.disabled = true;
    }
    feedback.textContent = t("knowledge.common.saving");
    feedback.className = "knowledge-dialog-feedback knowledge-muted";
    const error = await save(key, access);
    busy = false;
    // On success the caller re-renders; on failure keep the inputs and say why.
    if (error) {
      for (const c of controls) {
        c.disabled = false;
      }
      feedback.textContent = error;
      feedback.className = "knowledge-dialog-feedback knowledge-error";
    }
  };

  const list = el("div", undefined, "knowledge-surface");
  list.setAttribute("role", "list");
  list.setAttribute("aria-label", t("knowledge.access.listLabel", { agent: agentName }));
  if (!entries.length) {
    list.append(el("p", t("knowledge.access.empty"), "knowledge-grant-empty knowledge-muted"));
  }
  for (const entry of entries) {
    const row = el("div", undefined, "knowledge-store-row knowledge-grant-row");
    row.setAttribute("role", "listitem");
    const badge = el("span", undefined, "knowledge-store-icon");
    badge.append(icon("users", 14));
    const copy = el("span", undefined, "knowledge-store-copy"),
      titleLine = el("span"),
      known = byKey.get(entry.sessionKey),
      name = known ? title(known) : (rosterNames.get(entry.sessionKey) ?? entry.sessionKey);
    titleLine.append(el("strong", name));
    if (sessions?.complete && !known && !rows.some((s) => covers(entry.sessionKey, s.key))) {
      titleLine.append(el("span", t("knowledge.access.unknown"), "chip knowledge-chip"));
    } else if (known?.archived) {
      titleLine.append(el("span", t("knowledge.access.archived"), "chip knowledge-chip"));
    }
    copy.append(titleLine);
    if (known || name !== entry.sessionKey) {
      copy.append(el("small", entry.sessionKey, "knowledge-muted knowledge-grant-key"));
    }
    const mode = accessSelect(entry.access, t("knowledge.access.accessFor", { name })),
      remove = button(
        t("knowledge.access.remove"),
        () => undefined,
        "knowledge-button knowledge-small",
      );
    remove.setAttribute("aria-label", t("knowledge.access.removeFor", { name }));
    mode.select.disabled = remove.disabled = disabled;
    mode.select.addEventListener("change", () => {
      // SAFETY: the select's options are exactly the Access values.
      void run(entry.sessionKey, mode.select.value as Access, [mode.select, remove]);
    });
    remove.addEventListener("click", () => {
      void run(entry.sessionKey, "none", [mode.select, remove]);
    });
    const actions = el("span", undefined, "knowledge-grant-actions");
    actions.append(mode.wrap, remove);
    row.append(badge, copy, actions);
    list.append(row);
  }
  root.append(list);

  // Group and channel conversations not yet covered by a grant; threads
  // inherit, so only the outermost conversation of a tree is offered.
  const candidates = rows.filter(
    (s) =>
      !s.archived &&
      !entries.some((g) => covers(g.sessionKey, s.key)) &&
      !rows.some((other) => other.key !== s.key && covers(other.key, s.key)),
  );
  const add = el("div", undefined, "knowledge-grant-add");
  const pickWrap = el("span", undefined, "knowledge-select"),
    pick = el("select");
  pick.setAttribute("aria-label", t("knowledge.access.conversation"));
  const placeholder = el(
    "option",
    sessions === undefined
      ? t("knowledge.access.loadFailed")
      : candidates.length
        ? t("knowledge.access.choose")
        : t("knowledge.access.noCandidates"),
  );
  placeholder.value = "";
  pick.append(placeholder);
  for (const s of candidates) {
    const option = el("option", title(s));
    option.value = s.key;
    pick.append(option);
  }
  pickWrap.append(pick, icon("chevronDown", 13));
  const mode = accessSelect("read", t("knowledge.access.grantMode")),
    grant = button(
      t("knowledge.access.grant"),
      () => undefined,
      "knowledge-button knowledge-small",
    );
  const sync = () => {
    grant.disabled = disabled || busy || !pick.value;
  };
  pick.disabled = mode.select.disabled = disabled || !candidates.length;
  pick.addEventListener("change", sync);
  grant.addEventListener("click", () => {
    if (pick.value) {
      // SAFETY: the select's options are exactly the Access values.
      void run(pick.value, mode.select.value as Access, [pick, mode.select, grant]);
    }
  });
  sync();
  add.append(pickWrap, mode.wrap, grant);
  root.append(add, feedback, el("p", t("knowledge.access.footnote"), "knowledge-muted"));
  return root;
}

function accessSelect(current: Access, label: string) {
  const wrap = el("span", undefined, "knowledge-select"),
    select = el("select");
  select.setAttribute("aria-label", label);
  for (const value of ACCESS) {
    const option = el("option", t(`knowledge.access.modes.${value}`));
    option.value = value;
    option.title = t(`knowledge.access.notes.${value}`);
    option.selected = value === current;
    select.append(option);
  }
  wrap.append(select, icon("chevronDown", 13));
  return { wrap, select };
}
