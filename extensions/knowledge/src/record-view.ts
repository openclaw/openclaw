import { ask } from "./ask-dialog.js";
import { renderClaim, summaryLink } from "./claim-view.js";
import { evidenceView } from "./evidence-view.js";
import { t } from "./i18n/index.js";
import { displayAliases, identityTag } from "./knowledge-presentation.js";
import { markdownView } from "./markdown-view.js";
import type { Page } from "./page-context.js";
import {
  button,
  chip,
  date,
  disclosureLabel,
  el,
  human,
  identificationDetails,
  label,
  longBodyChars,
  tile,
  withoutTitleHeading,
} from "./page-dom.js";
import { fileDetails } from "./record-files.js";
import { versionMenu } from "./record-history.js";
import { recordPanels } from "./record-panels.js";
import { sourcesRail } from "./record-sources.js";
import { recordTimeline } from "./record-timeline.js";
import { claimVersions } from "./record-versions.js";
import { formatSourceDate, validSourceDate } from "./temporal.js";
import { foldTimeline } from "./timeline-fold.js";
import { icon } from "./ui-icons.js";

const fieldText = (name: string, value: unknown) =>
  name === "occurred_at" && typeof value === "string"
    ? formatSourceDate(value)
    : typeof value === "string" || typeof value === "number" || typeof value === "boolean"
      ? String(value)
      : JSON.stringify(value);

function sourceDateNote(value: string): string {
  if (!validSourceDate(value)) {
    return "";
  }
  if (/^\d{4}-\d{2}-\d{2}$/.test(value)) {
    return t("knowledge.record.dateOnlyNote");
  }
  const instant = new Date(value);
  const local = [
    instant.getFullYear(),
    String(instant.getMonth() + 1).padStart(2, "0"),
    String(instant.getDate()).padStart(2, "0"),
  ].join("-");
  return local !== instant.toISOString().slice(0, 10)
    ? t("knowledge.record.storedAs", {
        time: instant.toISOString().slice(0, 16).replace("T", " "),
      })
    : "";
}

export async function showDetail(
  ui: Page,
  id: string,
  n: number,
  detailTarget: HTMLElement,
  pages = 1,
  waitForPanels = false,
) {
  const {
    s,
    feature,
    live,
    failure,
    errorText,
    empty,
    agentName,
    askLabel,
    open,
    load,
    renderToolbar,
    content,
  } = ui;
  const pending: Promise<unknown>[] = [];
  let historyError: unknown;
  const [result, history] = await Promise.all([
    feature.invoke("record_detail", {
      id,
      maxChars: 65536,
      includeEvidence: true,
      metadataView: "compact",
      includeReferences: true,
      referenceLimit: 20,
    }),
    feature.invoke("history", { id, limit: 50 }).catch((error: unknown) => {
      if (s.version) {
        throw error;
      }
      historyError = error;
      return undefined;
    }),
  ]);
  if (!live(n)) {
    return;
  }
  if (!result.record) {
    detailTarget.replaceChildren(
      empty(t("knowledge.record.unavailable"), t("knowledge.record.unavailableBody")),
    );
    return;
  }
  const r = result.record,
    meta = r.metadata;
  const head = el("header", undefined, "knowledge-entity-header"),
    heading = el("div");
  heading.append(el("h2", r.title));
  const occurred =
    r.occurredAt ??
    meta?.occurred_at ??
    (typeof meta?.fields?.occurred_at === "string" ? meta.fields.occurred_at : undefined);
  if (occurred) {
    heading.append(
      el(
        "p",
        t("knowledge.common.occurred", { date: formatSourceDate(occurred) }),
        "knowledge-occurred",
      ),
    );
    const note = sourceDateNote(occurred);
    if (note) {
      heading.append(el("p", note, "knowledge-muted"));
    }
  }
  const facts = el("div", undefined, "knowledge-inline-facts");
  facts.append(el("span", label(r.type)));
  const names = displayAliases(
    r.title,
    meta?.aliases ?? [],
    (result.mergedFrom ?? []).map((page) => page.title),
  );
  if (names.length) {
    const aliases = el("span", `${t("knowledge.record.aliases")} `, "knowledge-aliases");
    for (const alias of names) {
      aliases.append(chip(alias));
    }
    facts.append(aliases);
  }
  facts.append(identityTag(meta?.identity?.status));
  const fieldNodes = new Map<string, HTMLElement>();
  for (const [name, value] of Object.entries(meta?.fields ?? {})) {
    if (name === "occurred_at" || value === "" || value == null) {
      continue;
    }
    const node = el("span", `${human(name)}: ${fieldText(name, value)}`);
    fieldNodes.set(name, node);
    facts.append(node);
  }
  if (fieldNodes.size) {
    pending.push(
      feature
        .invoke("ontology", { view: "definitions", name: r.type, limit: 1 })
        .then((schema) => {
          if (!live(n)) {
            return;
          }
          for (const field of schema.definitions?.[0]?.fields ?? []) {
            const node = fieldNodes.get(field.name),
              value = meta?.fields?.[field.name];
            if (node) {
              node.textContent = `${field.label}: ${fieldText(field.name, value)}`;
            }
          }
        })
        .catch(() => {}),
    );
  }
  const askButton = button(askLabel(), () => ask(ui, r));
  askButton.prepend(icon("messageSquare", 14));
  heading.append(facts);
  const entityTile = tile(r.type, 48, r.kind);
  entityTile.classList.remove("knowledge-tile-plain");
  head.append(entityTile, heading, askButton);
  const back = button(
    t("knowledge.record.back"),
    () => {
      s.selectedId = "";
      renderToolbar();
      void load();
      content.focus();
    },
    "knowledge-back",
  );
  back.setAttribute("aria-label", t("knowledge.record.backLabel"));
  back.replaceChildren(icon("arrowLeft", 14), el("span", t("knowledge.common.knowledge")));
  const breadcrumb = el("nav", undefined, "knowledge-breadcrumb");
  breadcrumb.setAttribute("aria-label", t("knowledge.record.breadcrumb"));
  breadcrumb.append(back, icon("chevronRight", 12), el("span", label(r.type)));
  const grid = el("div", undefined, "knowledge-entity-grid"),
    main = el("div", undefined, "knowledge-entity-main"),
    aside = el("aside", undefined, "knowledge-entity-aside");
  if (!r.valid) {
    main.append(el("p", t("knowledge.record.invalid"), "knowledge-notice"));
  }
  if (r.lifecycle === "merged") {
    const into = result.mergedInto,
      notice = el(
        "p",
        t(meta?.lifecycle_change?.at ? "knowledge.record.mergedOn" : "knowledge.record.merged", {
          date: meta?.lifecycle_change?.at ? date(meta.lifecycle_change.at) : "",
          page: into?.title ?? t("knowledge.record.anotherPage"),
        }),
        "knowledge-notice",
      );
    head.classList.add("knowledge-historical");
    main.append(notice);
    askButton.remove();
    if (into) {
      main.append(
        button(
          t("knowledge.record.openMerged", { page: into.title }),
          () => open(into.id),
          "knowledge-quiet",
        ),
      );
    }
  } else if (r.lifecycle !== "active") {
    head.classList.add("knowledge-historical");
    main.append(
      el(
        "p",
        t(
          `knowledge.record.history.${r.lifecycle === "withdrawn" ? "withdrawn" : "replaced"}${meta?.lifecycle_change?.at ? "On" : ""}`,
          {
            date: meta?.lifecycle_change?.at ? date(meta.lifecycle_change.at) : "",
          },
        ),
        "knowledge-notice",
      ),
    );
    askButton.remove();
  }
  if (result.mergedFrom?.length) {
    const from = el(
      "p",
      `${t("knowledge.record.mergedFrom")} `,
      "knowledge-merged-from knowledge-muted",
    );
    for (const page of result.mergedFrom) {
      from.append(summaryLink(ui, page));
    }
    main.append(from);
  }
  const change = meta?.lifecycle_change;
  const reason =
    change && typeof change === "object" && "reason" in change && typeof change.reason === "string"
      ? change.reason
      : undefined;
  const reasonInVersions =
    r.kind === "claim" && r.lifecycle === "active" && Boolean(meta?.supersedes);
  if (reason && r.lifecycle === "merged") {
    main.append(
      el("p", t("knowledge.record.reason", { reason }), "knowledge-muted knowledge-merge-reason"),
    );
  } else if (reason && !reasonInVersions) {
    main.append(el("p", reason, "knowledge-notice"));
  }
  const supersededBy = meta?.superseded_by;
  if (typeof supersededBy === "string") {
    main.append(
      button(t("knowledge.record.viewReplacement"), () => open(supersededBy), "knowledge-quiet"),
    );
  }
  const supersedes = meta?.supersedes;
  if (typeof supersedes === "string" && r.kind !== "claim") {
    main.append(
      button(t("knowledge.record.viewOriginal"), () => open(supersedes), "knowledge-quiet"),
    );
  }
  let versionsNode: HTMLElement | undefined;
  if (
    r.kind === "claim" &&
    (meta?.supersedes ||
      meta?.superseded_by ||
      (history &&
        (history.nextOffset !== null ||
          history.mutations.some(
            (receipt) => receipt.operation === "correct" && receipt.replacementId === r.id,
          ))))
  ) {
    const versions = el("section", undefined, "knowledge-versions");
    versions.hidden = true;
    versionsNode = versions;
    versions.append(el("h3", t("knowledge.record.versions")));
    if (reason && reasonInVersions) {
      versions.append(
        el("p", t("knowledge.record.correctionReason", { reason }), "knowledge-muted"),
      );
    }
    pending.push(claimVersions(ui, r, n, versions, history));
  }
  const body = el("div", undefined, "knowledge-summary"),
    bodyText = withoutTitleHeading(r.body ?? "", r.title);
  let notesText = r.body ?? "",
    notesLinks = result.links ?? [];
  const navigateNotes = (targetId: string) => {
    if (targetId !== id) {
      open(targetId);
      return;
    }
    files.open = true;
    const originals = files.querySelector<HTMLDetailsElement>(".knowledge-retained-originals");
    if (originals) {
      originals.open = true;
      originals.scrollIntoView({ block: "nearest" });
    }
  };
  let renderedNotes = foldTimeline(markdownView(bodyText, navigateNotes, notesLinks));
  body.append(renderedNotes);
  if (result.content.nextOffset !== null) {
    let next = result.content.nextOffset;
    const readMore = async () => {
      more.disabled = true;
      try {
        const page = await feature.invoke("record_detail", {
          id,
          offset: next,
          metadataView: "none",
          maxChars: 65536,
        });
        if (!live(n) || !body.isConnected) {
          return;
        }
        if (page.record?.hash !== r.hash) {
          throw new Error(t("knowledge.record.notesChanged"));
        }
        notesText += page.record.body ?? "";
        notesLinks = [
          ...new Map(
            [...notesLinks, ...(page.links ?? [])].map((link) => [link.href, link]),
          ).values(),
        ];
        const rendered = foldTimeline(
          markdownView(withoutTitleHeading(notesText, r.title), navigateNotes, notesLinks),
        );
        renderedNotes.replaceWith(rendered);
        renderedNotes = rendered;
        if (page.content.nextOffset === null) {
          more.remove();
        } else {
          next = page.content.nextOffset;
          more.disabled = false;
        }
      } catch (error) {
        if (live(n)) {
          body.append(failure(error));
          more.disabled = false;
        }
      }
    };
    const more = button(
      t("knowledge.record.readMore"),
      () => {
        void readMore();
      },
      "knowledge-quiet",
    );
    body.append(more);
  }
  if (bodyText.length > longBodyChars) {
    const notes = el("details", undefined, "knowledge-notes-toggle"),
      summary = el("summary");
    notes.dataset.readingKey = `notes:${id}`;
    summary.append(
      disclosureLabel(t("knowledge.record.showFullNotes"), t("knowledge.common.showLess")),
    );
    notes.append(summary);
    body.dataset.clamped = "true";
    body.append(notes);
  }
  body.append(
    el(
      "span",
      [
        r.writtenByAgentId
          ? t("knowledge.record.savedBy", {
              agent: agentName(r.writtenByAgentId) ?? r.writtenByAgentId,
            })
          : t("knowledge.record.authorUnknown"),
        t("knowledge.record.revision", { revision: String(r.revision) }),
        meta?.updated_at ? t("knowledge.record.updatedOn", { date: date(meta.updated_at) }) : "",
      ]
        .filter(Boolean)
        .join(" · "),
      "knowledge-summary-meta",
    ),
  );
  const identification = identificationDetails(
    meta?.identity?.context,
    meta?.attribution_confidence,
  );
  if (identification) {
    main.append(identification);
  }
  if (meta?.identity?.candidates?.length) {
    const candidates = el("section");
    candidates.append(el("h3", t("knowledge.record.candidates")));
    for (const candidate of meta.identity.candidates) {
      const match = result.references?.find((ref) => ref.id === candidate.id);
      const card = el("section", undefined, "knowledge-candidate knowledge-surface");
      card.append(
        button(
          t("knowledge.record.candidate", {
            title: match?.title ?? t("knowledge.record.candidateUnknown"),
          }),
          () => open(candidate.id),
          "knowledge-quiet",
        ),
        el("p", candidate.basis),
        el(
          "p",
          t("knowledge.record.candidateBody", {
            agent: agentName() ?? t("knowledge.common.yourAgent"),
          }),
          "knowledge-muted",
        ),
        button(
          t("knowledge.record.askCheck", { agent: agentName() ?? t("knowledge.common.yourAgent") }),
          () => ask(ui, r, false, { id: candidate.id, title: match?.title ?? candidate.id }),
          "knowledge-quiet",
        ),
      );
      for (const evidence of result.identityEvidence?.find((item) => item.id === candidate.id)
        ?.evidence ?? []) {
        if (evidence.verified) {
          card.append(
            evidenceView(
              feature,
              {
                ...result,
                evidence: [evidence],
                evidenceTotal: 1,
                evidenceSourceTotal: 1,
                nextEvidenceOffset: null,
              },
              () => live(n),
            ),
          );
        } else {
          card.append(
            el(
              "p",
              t("knowledge.record.candidateEvidence", {
                file: evidence.start_line
                  ? `${evidence.filename ?? evidence.path} · ${t("knowledge.common.lines", {
                      from: String(evidence.start_line),
                      to: String(evidence.end_line ?? evidence.start_line),
                    })}`
                  : (evidence.filename ?? evidence.path),
              }),
              "knowledge-muted",
            ),
          );
        }
      }
      candidates.append(card);
    }
    main.append(candidates);
  }
  const merged = r.lifecycle === "merged";
  if (r.kind === "page" && merged) {
    const notes = el("details", undefined, "knowledge-merged-notes"),
      summary = el("summary");
    notes.dataset.readingKey = `merged-notes:${id}`;
    summary.append(
      disclosureLabel(t("knowledge.record.mergedNotes"), t("knowledge.record.hideNotes")),
    );
    notes.append(summary, body);
    main.append(notes);
  } else if (r.kind === "page") {
    main.append(body);
  } else {
    const statement = el("section", undefined, "knowledge-statement"),
      surface = el("div", undefined, "knowledge-surface knowledge-claim-groups");
    if (r.kind !== "claim") {
      statement.append(el("h3", t("knowledge.record.relationship")));
    }
    surface.append(
      renderClaim(
        ui,
        {
          record: r,
          truncated: result.content.nextOffset !== null,
          evidenceTotal: result.evidenceTotal,
          evidenceSourceTotal: result.evidenceSourceTotal,
        },
        n,
        undefined,
        result,
      ),
    );
    statement.append(surface);
    main.append(statement);
    if (versionsNode) {
      main.append(versionsNode);
    }
  }
  const attended = el("section", undefined, "knowledge-attended"),
    attendanceRows = el("div", undefined, "knowledge-surface");
  const attendanceIds = new Set<string>();
  if (r.type === "meeting") {
    attended.append(el("h3", t("knowledge.record.attended")), attendanceRows);
    main.append(attended);
  }
  const knownFrom = el("span");
  if (r.type === "person") {
    facts.append(knownFrom);
  }
  const owned = el("section");
  owned.append(el("h3", t("knowledge.record.owned", { title: r.title })));
  const claims = el("section"),
    connections = el("section");
  if (r.kind === "page" && !merged) {
    if (r.type !== "meeting") {
      main.append(recordTimeline(ui, id, n, pending));
    }
    claims.append(
      el(
        "h3",
        t("knowledge.record.knows", { agent: agentName() ?? t("knowledge.common.yourAgent") }),
      ),
    );
    main.append(claims, owned);
    owned.hidden = true;
  }
  connections.append(el("h3", t("knowledge.record.connections")));
  if (merged) {
    const survivor = result.mergedInto,
      moved = el(
        "p",
        survivor
          ? `${t("knowledge.record.connectionsMoved")} `
          : t("knowledge.record.connectionsMovedUnknown"),
        "knowledge-muted",
      );
    if (survivor) {
      moved.append(button(survivor.title, () => open(survivor.id), "knowledge-quiet"));
    }
    connections.append(moved);
  }
  const { files, filePanel, checkpointValue, technical } = fileDetails(ui, r, id, n);
  aside.append(connections, files);
  if (!history) {
    const retry = el("div", undefined, "knowledge-file-actions");
    retry.append(
      el("p", `${t("knowledge.files.history")}: ${errorText(historyError)}`, "knowledge-error"),
      button(t("knowledge.common.retry"), () => void load()),
    );
    main.prepend(retry);
  }
  if (r.kind === "page") {
    const sources = sourcesRail(ui, result, r.type, id, n);
    if (sources) {
      aside.insertBefore(sources, files);
    }
  }
  if (r.kind === "page" && result.evidence?.length) {
    const originals = el("details", undefined, "knowledge-retained-originals");
    originals.append(
      el("summary", t("knowledge.record.originals")),
      evidenceView(feature, result, () => live(n)),
    );
    filePanel.append(originals);
  }
  grid.append(main, aside);
  detailTarget.replaceChildren(breadcrumb, head, grid);
  if (history) {
    await versionMenu(ui, r, result, history, { head, askButton, grid });
    if (!live(n)) {
      return;
    }
  }
  if (r.kind === "claim" && meta?.entities?.length) {
    const about = el("section", undefined, "knowledge-about"),
      targets = el("div", undefined, "knowledge-surface knowledge-connections");
    about.append(el("h3", t("knowledge.claim.about")), targets);
    aside.prepend(about);
    const ids = [...new Set(meta.entities)].slice(0, 20);
    pending.push(
      Promise.all(
        ids.map(
          async (entityId) =>
            result.references?.find((ref) => ref.id === entityId) ??
            (await feature.invoke("record_detail", { id: entityId, view: "summary" })).record,
        ),
      )
        .then((records) => {
          if (!live(n)) {
            return;
          }
          for (const record of records) {
            if (record) {
              const row = el("div", undefined, "knowledge-connection");
              row.append(summaryLink(ui, record));
              targets.append(row);
            }
          }
          if (!targets.children.length) {
            targets.append(
              el("p", t("knowledge.record.linkedUnavailable"), "knowledge-aside-empty"),
            );
          }
          if (meta.entities!.length > ids.length) {
            about.append(el("p", t("knowledge.record.linkedLimit"), "knowledge-muted"));
          }
        })
        .catch((error: unknown) => {
          if (live(n)) {
            targets.append(failure(error));
          }
        }),
    );
  }
  const refs = el("div", undefined, "knowledge-surface knowledge-connections");
  connections.append(refs);
  if (r.kind === "relationship") {
    for (const [role, endpointId] of [
      [t("knowledge.record.from"), meta?.from],
      [t("knowledge.record.to"), meta?.to],
    ] as const) {
      const row = el("div", undefined, "knowledge-connection"),
        copy = el("span", undefined, "knowledge-connection-copy");
      copy.append(
        el("small", role),
        el("span", t(endpointId ? "knowledge.common.loading" : "knowledge.record.pageUnknown")),
      );
      row.append(copy);
      refs.append(row);
      if (!endpointId) {
        continue;
      }
      pending.push(
        (async () => {
          const target =
            result.references?.find((ref) => ref.id === endpointId) ??
            (await feature.invoke("record_detail", { id: endpointId, view: "summary" })).record;
          if (!live(n)) {
            return;
          }
          copy.replaceChildren(
            el("small", role),
            el("span", target?.title ?? t("knowledge.record.pageUnavailable")),
          );
          if (target) {
            const destination = button("", () => open(target.id), "knowledge-connection-link");
            destination.append(tile(target.type, 24, target.kind), copy);
            row.replaceChildren(destination);
          }
        })().catch((error: unknown) => {
          if (live(n)) {
            copy.replaceChildren(
              el("small", role),
              el("span", t("knowledge.record.pageUnavailable")),
            );
            row.append(failure(error));
          }
        }),
      );
    }
  }
  await recordPanels(ui, {
    id,
    n,
    r,
    result,
    pages,
    waitForPanels,
    pending,
    claims,
    owned,
    connections,
    refs,
    attended,
    attendanceRows,
    attendanceIds,
    knownFrom,
    merged,
    technical,
    checkpointValue,
    history,
  });
}
