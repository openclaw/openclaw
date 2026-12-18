import { DocReviewError } from "../errors.js";
import { contributesToRevision, isOpen, type Annotation } from "./model.js";
import type { SpeechAlignment } from "./speech.js";
import type { Verdict } from "./verdict.js";

export type ReviewSnapshot = {
  document: { id: string; name: string; format: string; sha256: string };
  revisionId: string;
  annotations: readonly Annotation[];
  verdict?: Verdict;
  speech?: {
    sessionId: string;
    granularity: string | null;
    links: SpeechAlignment["links"];
    notes: string[];
  };
  revisions: readonly {
    id: string;
    sha256: string;
    createdAt: string;
    appliedAnnotationIds: readonly string[];
    skipped?: readonly { annotationId: string; reason: string }[];
  }[];
};

function line(value: string): string {
  return value.length === 0 ? "" : value;
}

function annotationBlock(annotation: Annotation): string {
  const parts: string[] = [];
  parts.push(`### ${annotation.tool} — ${annotation.id}`);
  parts.push("");
  parts.push(`- Herkunft: ${annotation.origin} (${annotation.author})`);
  parts.push(`- Triage: ${annotation.triage} · Aufloesung: ${annotation.resolution}`);
  parts.push(
    `- Zeit: ${annotation.createdAt} (+${annotation.offsetMs} ms ab Sitzungsstart) ueber ${annotation.via}`,
  );
  if (annotation.severity) {
    parts.push(`- Schweregrad: ${annotation.severity}`);
  }
  parts.push(`- Anker: ${describeAnchor(annotation)}`);
  if (annotation.body.trim().length > 0) {
    parts.push("");
    parts.push(line(annotation.body.trim()));
  }
  if (annotation.proposal) {
    parts.push("");
    parts.push(`Vorschlag: ${annotation.proposal.replacement}`);
    if (annotation.proposal.note) {
      parts.push(`Begruendung: ${annotation.proposal.note}`);
    }
  }
  for (const reply of annotation.replies) {
    parts.push("");
    parts.push(`> ${reply.origin}/${reply.author} (+${reply.offsetMs} ms): ${reply.body}`);
  }
  parts.push("");
  parts.push(
    `Historie: ${annotation.history.map((entry) => `${entry.action}@${entry.at}~${entry.by}`).join(", ")}`,
  );
  return parts.join("\n");
}

function describeAnchor(annotation: Annotation): string {
  const anchor = annotation.anchor;
  switch (anchor.kind) {
    case "pdf-rect":
      return `Seite ${anchor.page}, Rechteck (${anchor.rect.x},${anchor.rect.y},${anchor.rect.width},${anchor.rect.height})`;
    case "text-quote":
      return `Zitat "${anchor.quote}" (Datei ${anchor.fileSha256.slice(0, 12)})`;
    case "office-range":
      return `${anchor.part}[${anchor.start},${anchor.end}) (Datei ${anchor.fileSha256.slice(0, 12)})`;
    case "document":
      return "Allgemeine Notiz (ganzes Dokument)";
  }
  // Exhaustiveness guard: every union member returned above, so this is unreachable.
  const unhandled: never = anchor;
  throw new DocReviewError(
    "invalid-input",
    `unknown annotation anchor kind: ${JSON.stringify(unhandled)}`,
  );
}

/**
 * The hand-back to the editing agent. Rejected remarks stay in the protocol, but only
 * accepted and edited ones are listed as changes that entered a revision.
 */
export function renderReviewMarkdown(snapshot: ReviewSnapshot): string {
  const lines: string[] = [];
  lines.push(`# OpenReview — ${snapshot.document.name}`);
  lines.push("");
  lines.push(`- Dokument: ${snapshot.document.id} (${snapshot.document.format})`);
  lines.push(`- Hash: ${snapshot.document.sha256}`);
  lines.push(`- Fassung: ${snapshot.revisionId}`);
  lines.push(`- Anmerkungen: ${snapshot.annotations.length}`);
  lines.push("");
  if (snapshot.verdict) {
    lines.push("## Urteil");
    lines.push("");
    lines.push(`- Entscheidung: ${snapshot.verdict.decision}`);
    lines.push(`- Von: ${snapshot.verdict.decidedBy} am ${snapshot.verdict.decidedAt}`);
    lines.push(
      `- Offene Anmerkungen beim Urteil: ${snapshot.verdict.unresolvedAnnotationIds.length === 0 ? "keine" : snapshot.verdict.unresolvedAnnotationIds.join(", ")}`,
    );
    for (const [key, hash] of Object.entries(snapshot.verdict.documentHashes)) {
      lines.push(`- Dokument-Hash ${key}: ${hash}`);
    }
    if (snapshot.verdict.note) {
      lines.push(`- Notiz: ${snapshot.verdict.note}`);
    }
    lines.push("");
  }
  if (snapshot.speech) {
    lines.push("## Sprache");
    lines.push("");
    lines.push(`- Sitzung: ${snapshot.speech.sessionId}`);
    lines.push(
      `- Granularitaet: ${snapshot.speech.granularity ?? "keine (Transkript ohne Zeitmarken)"}`,
    );
    for (const link of snapshot.speech.links) {
      lines.push(
        `- ${link.annotationId} <- ${link.method} ${link.startMs}-${link.endMs} ms: "${link.text}"`,
      );
    }
    for (const note of snapshot.speech.notes) {
      lines.push(`- Hinweis: ${note}`);
    }
    lines.push("");
  }
  lines.push("## Fassungen");
  lines.push("");
  for (const revision of snapshot.revisions) {
    lines.push(
      `- ${revision.id} (${revision.createdAt}) Hash ${revision.sha256.slice(0, 12)} · uebernommen: ${revision.appliedAnnotationIds.length}`,
    );
  }
  lines.push("");
  const changes = snapshot.annotations.filter(contributesToRevision);
  const rejected = snapshot.annotations.filter((annotation) => annotation.triage === "rejected");
  const pending = snapshot.annotations.filter((annotation) => annotation.triage === "pending");
  lines.push("## Uebernommene Aenderungen");
  lines.push("");
  lines.push(
    changes.length === 0
      ? "Keine."
      : changes.map((annotation) => annotationBlock(annotation)).join("\n\n"),
  );
  lines.push("");
  lines.push("## Verworfene Vermerke (nur Protokoll)");
  lines.push("");
  lines.push(
    rejected.length === 0
      ? "Keine."
      : rejected
          .map((annotation) => `- ${annotation.id}: ${annotation.body.replace(/\n/g, " ")}`)
          .join("\n"),
  );
  lines.push("");
  lines.push("## Offene Vermerke");
  lines.push("");
  lines.push(
    pending.length === 0
      ? "Keine."
      : pending
          .map((annotation) => `- ${annotation.id}: ${annotation.body.replace(/\n/g, " ")}`)
          .join("\n"),
  );
  lines.push("");
  lines.push(
    `Aufloesung noch offen (getrennt von der Triage): ${snapshot.annotations.filter(isOpen).length}`,
  );
  lines.push("");
  return lines.join("\n");
}

/** The message to the people involved. Visible and editable before anything is sent. */
export function buildFeedbackText(input: {
  documentName: string;
  decision: Verdict["decision"];
  annotations: readonly Annotation[];
  note?: string;
}): string {
  const changes = input.annotations.filter(contributesToRevision);
  const rejected = input.annotations.filter((annotation) => annotation.triage === "rejected");
  // "Still open" means "no triage decision yet"; a decided remark counts as handled even
  // while its resolution flag is untouched.
  const open = input.annotations.filter((annotation) => annotation.triage === "pending");
  const lines: string[] = [];
  lines.push(`Rueckmeldung zu "${input.documentName}"`);
  lines.push("");
  lines.push(`Ergebnis: ${input.decision}`);
  lines.push("");
  lines.push(`Uebernommen: ${changes.length} Vermerk(e)`);
  for (const annotation of changes) {
    lines.push(`- ${annotation.tool}: ${annotation.body.replace(/\n/g, " ")}`);
  }
  if (rejected.length > 0) {
    lines.push("");
    lines.push(`Verworfen: ${rejected.length}`);
    for (const annotation of rejected) {
      lines.push(`- ${annotation.body.replace(/\n/g, " ")}`);
    }
  }
  if (open.length > 0) {
    lines.push("");
    lines.push(`Offen geblieben: ${open.length}`);
    for (const annotation of open) {
      lines.push(`- ${annotation.body.replace(/\n/g, " ")}`);
    }
  }
  if (input.note) {
    lines.push("");
    lines.push(input.note);
  }
  return lines.join("\n");
}

export type DeliveryRecipient = { channel: string; address: string };

export type DeliveryItem = {
  recipient: DeliveryRecipient;
  text: string;
  attachments: readonly { name: string; path?: string }[];
};

export type DeliveryPlan = {
  requiresConfirmation: true;
  items: DeliveryItem[];
  blocked: string[];
};

/**
 * Builds the delivery proposal. It is data: nothing here sends. Recipients outside the
 * configured channels are reported as blocked instead of being dropped.
 */
export function planDelivery(input: {
  recipients: readonly DeliveryRecipient[];
  feedbackText: string;
  attachments: readonly { name: string; path?: string }[];
  supportedChannels: readonly string[];
}): DeliveryPlan {
  const items: DeliveryItem[] = [];
  const blocked: string[] = [];
  for (const recipient of input.recipients) {
    if (recipient.channel.trim().length === 0 || recipient.address.trim().length === 0) {
      throw new DocReviewError("invalid-input", "every recipient needs a channel and an address");
    }
    if (!input.supportedChannels.includes(recipient.channel)) {
      blocked.push(
        `${recipient.channel}:${recipient.address} (no delivery route for this channel)`,
      );
      continue;
    }
    items.push({
      recipient,
      text: input.feedbackText,
      attachments: input.attachments,
    });
  }
  return { requiresConfirmation: true, items, blocked };
}

export function assertDeliveryConfirmed(confirmation: { confirmed: boolean }): void {
  if (!confirmation.confirmed) {
    throw new DocReviewError(
      "confirmation-required",
      "nothing is sent without an explicit confirmation",
    );
  }
}
