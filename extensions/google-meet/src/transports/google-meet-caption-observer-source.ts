import { CAPTION_LINE_COMMIT_SOURCE } from "./google-meet-caption-scripts.js";
import { GOOGLE_MEET_TRANSCRIPT_MAX_LINES } from "./types.js";

const GOOGLE_MEET_CAPTION_SETTLE_MS = 1_000;
const GOOGLE_MEET_CAPTION_ENABLE_MAX_CLICKS = 6;
const GOOGLE_MEET_CAPTION_ENABLE_RETRY_MS = 10_000;

// Provider-local observer state; retained row provenance never supplies action authority.
export const GOOGLE_MEET_CAPTION_OBSERVER_SOURCE = `
  let captioning = false;
  let captionsEnabledAttempted = false;
  let transcriptLines = 0;
  let lastCaptionAt;
  let lastCaptionSpeaker;
  let lastCaptionText;
  let recentTranscript = [];
  const captionSelector = '[role="region"][aria-label*="aption" i], [aria-live="polite"][aria-label*="aption" i]';
  const captionState = (() => {
    if (!captureCaptions) return undefined;
    const w = window;
    if (!inCall && !w.__openclawMeetCaptions) return undefined;
    // A reused tab starts a fresh logical transcript for each OpenClaw session.
    // Status refreshes omit the id, so they preserve the active page-owned buffer.
    if (!w.__openclawMeetCaptions || (captionSessionId && w.__openclawMeetCaptions.sessionId !== captionSessionId)) {
      if (w.__openclawMeetCaptions?.settleTimer !== undefined) {
        clearTimeout(w.__openclawMeetCaptions.settleTimer);
      }
      w.__openclawMeetCaptions?.observer?.disconnect?.();
      w.__openclawMeetCaptions = {
        sessionId: captionSessionId,
        // Epochs cross document lifetimes in the runtime transcript cursor.
        // Strong UUIDs keep a reloaded page distinct from its prior buffer.
        epoch: crypto.randomUUID(),
        enabledAttempted: false,
        enableClicks: 0,
        enableSettled: false,
        activationAllowed: false,
        captionsOffSince: undefined,
        lastEnableCheckAt: undefined,
        lastEnableClickAt: undefined,
        lastToggleClickAt: undefined,
        observerInstalled: false,
        observer: undefined,
        droppedLines: 0,
        nextSourceId: 0,
        nextObservationId: 0,
        sourceNodes: new WeakMap(),
        sourceHistory: new Map(),
        sourceRevisions: new Map(),
        lines: [],
        settleTimer: undefined,
        visible: []
      };
    }
    return w.__openclawMeetCaptions;
  })();
  const normalizeCaption = (speaker, captionText) => {
    const clean = String(captionText || "").replace(/\\s+/g, " ").trim();
    const cleanSpeaker = String(speaker || "").replace(/\\s+/g, " ").trim();
    if (!clean || clean.length < 2) return undefined;
    if (/^(turn on captions|turn off captions|captions)$/i.test(clean)) return undefined;
    if (!cleanSpeaker && /^(?:(?:live )?captions are (?:on|off)|your (?:camera|microphone|mic) is (?:on|off|muted)|.+ (?:has )?(?:joined|left)(?: the (?:meeting|call))?|(?:arrow_downward\\s*)?jump to (?:the )?(?:bottom|most recent captions))[.!]?$/i.test(clean)) return undefined;
    return { speaker: cleanSpeaker || undefined, text: clean };
  };
  ${CAPTION_LINE_COMMIT_SOURCE}
  const captionOwnEcho = (node) => {
    const marked = node?.closest?.('[data-is-self]') || node;
    const value = marked?.getAttribute?.("data-is-self");
    return value === "true" ? true : value === "false" ? false : undefined;
  };
  const sourceForCaption = (row, continuing) => {
    // Text is only a replay lookup, never the minted identity. Keep the original
    // handle for ambiguous repeated utterances; their transcript entries remain.
    const known = captionState.sourceNodes?.get(row.node);
    const sameLifecycle = known && captionOriginMatches(known, row) && (continuing || known.text === row.text ||
      known.text.startsWith(row.text) || row.text.startsWith(known.text));
    if (sameLifecycle && !known.source) return undefined;
    if (sameLifecycle && known.text !== row.text && known.text.startsWith(row.text)) return undefined;
    const remembered = sameLifecycle ? known.source : captionState.sourceHistory?.get(captionHistoryKey(row.text, row.ownEcho));
    if (remembered) {
      if (Number(remembered.revision) < (captionState.sourceRevisions?.get(remembered.id) || 0)) return undefined;
      return sameLifecycle && known.text !== row.text
        ? { ...remembered, revision: String(Number(remembered.revision) + 1), finalized: false }
        : { ...remembered };
    }
    // Missing attribution cannot turn remembered speech into fresh authority.
    const unknown = captionState.sourceHistory?.get(captionHistoryKey(row.text, undefined));
    // A text correction does not resolve the native attribution of its older observation.
    if (unknown || (row.ownEcho === undefined && [true, false].some((self) => captionState.sourceHistory?.has(captionHistoryKey(row.text, self))))) return undefined;
    // At the replay bound, retain row provenance but do not mint new authority.
    if (!captionState.sessionId || !captionState.sourceHistory || row.text.length > 16_384 || captionState.sourceHistory.size >= ${GOOGLE_MEET_TRANSCRIPT_MAX_LINES}) return undefined;
    captionState.nextSourceId += 1;
    return {
      id: captionState.sessionId + ":" + captionState.epoch + ":" + captionState.nextSourceId,
      epoch: captionState.epoch,
      revision: "1",
      finalized: false,
      ...(row.ownEcho === undefined ? {} : { ownEcho: row.ownEcho })
    };
  };
  const captionPieces = (value) => String(value || "").split(/\\n+/).map((part) => part.trim()).filter(Boolean);
  const captionRows = (region) => {
    const blocks = [...region.children].filter((block) => block.children.length >= 2);
    if (blocks.length === 0) {
      const raw = text(region);
      const pieces = captionPieces(raw);
      const row = pieces.length >= 2
        ? normalizeCaption(pieces[0], pieces.slice(1).join(" "))
        : normalizeCaption("", pieces[0] || raw);
      return row ? [{ ...row, node: region, ownEcho: captionOwnEcho(region) }] : [];
    }
    return blocks.flatMap((block) => {
      const [header, ...body] = block.children;
      const hidden = new Set([...header.querySelectorAll('[aria-hidden="true"]')].map(text));
      const speaker = captionPieces(text(header)).filter((piece) => !hidden.has(piece)).join(" ");
      const row = normalizeCaption(speaker, body.map(text).join(" "));
      return row ? [{ ...row, node: block, ownEcho: captionOwnEcho(block) }] : [];
    });
  };
  const scrapeCaptions = () => {
    if (!captionState) return;
    const rows = [];
    for (const region of document.querySelectorAll(captionSelector)) {
      rows.push(...captionRows(region));
    }
    if (rows.length === 0) {
      // Meet briefly removes caption rows while rerendering. Keep them mutable
      // for one settle window so a DOM gap cannot fabricate a repeated line.
      if (captionState.visible.length > 0 && captionState.settleTimer === undefined) {
        const pendingState = captionState;
        pendingState.settleTimer = setTimeout(() => {
          if (window.__openclawMeetCaptions !== pendingState) return;
          commitLines(pendingState, pendingState.visible);
          pendingState.visible = [];
          pendingState.settleTimer = undefined;
        }, ${GOOGLE_MEET_CAPTION_SETTLE_MS});
      }
      return;
    }
    if (captionState.settleTimer !== undefined) {
      clearTimeout(captionState.settleTimer);
      captionState.settleTimer = undefined;
    }
    const unmatchedPrevious = [...captionState.visible];
    const nextVisible = [];
    const retired = [];
    const now = Date.now();
    for (const row of rows) {
      const sameNodeIndex = unmatchedPrevious.findIndex((candidate) => candidate.node === row.node);
      const matchesPrior = (candidate) => {
        const sameTextLifecycle = row.text.startsWith(candidate.text) || candidate.text.startsWith(row.text);
        const sameDomLifecycle = candidate.node === row.node || now - candidate.seenAt <= ${GOOGLE_MEET_CAPTION_SETTLE_MS};
        const [before, after] = [candidate.text, row.text].map((value) => value.toLowerCase().replace(/[.,!?]/g, "").split(/\\s+/));
        let nextIndex = 0;
        // Each word occurrence contributes once, in order, including repeated words.
        const overlap = before.filter((word) => {
          const match = after.indexOf(word, nextIndex);
          if (match < 0) return false;
          nextIndex = match + 1;
          return true;
        }).length;
        const correction = candidate.node === row.node && now - candidate.seenAt <= ${GOOGLE_MEET_CAPTION_SETTLE_MS} && Math.abs(before.length - after.length) <= 1 &&
          overlap >= Math.max(before.length, after.length) * 2 / 3;
        return candidate.speaker === row.speaker && captionOriginMatches(candidate, row) && (sameTextLifecycle || correction) && sameDomLifecycle;
      };
      const priorIndex = sameNodeIndex >= 0
        ? (matchesPrior(unmatchedPrevious[sameNodeIndex]) ? sameNodeIndex : -1)
        : unmatchedPrevious.findIndex(matchesPrior);
      const prior = priorIndex >= 0 ? unmatchedPrevious.splice(priorIndex, 1)[0] : undefined;
      if (prior) {
        if (prior.source && Number(prior.source.revision) < (captionState.sourceRevisions?.get(prior.source.id) || 0)) prior.source = undefined;
        // A shortening often accompanies a DOM redraw; preserve the fuller line.
        const changed = prior.text !== row.text && !prior.text.startsWith(row.text);
        const ownEcho = prior.source?.ownEcho === true || row.ownEcho === true
          ? true : prior.source?.ownEcho ?? row.ownEcho;
        if (prior.source && (changed || ownEcho !== prior.source.ownEcho)) {
          reviseCaptionSource(captionState, prior, { finalized: changed ? false : prior.source.finalized, ...(ownEcho === undefined ? {} : { ownEcho }) });
        }
        if (changed || prior.node !== row.node || prior.provenance?.self !== captionSelf(row.ownEcho)) prior.provenance = captionProvenance(captionState, row);
        if (changed) prior.text = row.text;
        prior.node = row.node;
        prior.seenAt = now;
        captionState.sourceNodes?.set(row.node, prior);
        rememberCaptionSource(captionState, prior);
        nextVisible.push(prior);
        continue;
      }
      // Keep divergent or stale text as a separate turn, while a reused
      // live DOM row cannot turn a correction into a fresh participation source.
      const continuing = sameNodeIndex >= 0 ? unmatchedPrevious.splice(sameNodeIndex, 1)[0] : undefined;
      if (continuing) retired.push(continuing);
      const entry = {
        at: new Date().toISOString(),
        node: row.node,
        seenAt: now,
        speaker: row.speaker,
        text: row.text,
        source: sourceForCaption(row, Boolean(continuing)),
        provenance: captionProvenance(captionState, row)
      };
      const ownEcho = entry.source?.ownEcho === true || row.ownEcho === true
        ? true : entry.source?.ownEcho ?? row.ownEcho;
      if (entry.source && ownEcho !== entry.source.ownEcho) {
        reviseCaptionSource(captionState, entry, { ownEcho });
      }
      captionState.sourceNodes?.set(row.node, entry);
      rememberCaptionSource(captionState, entry);
      nextVisible.push(entry);
    }
    commitLines(captionState, [...retired, ...unmatchedPrevious], nextVisible);
    captionState.visible = nextVisible;
  };
  const captionsShowing = () => document.querySelector(captionSelector) !== null ||
    buttons().some((button) => /turn off (?:live )?captions|hide (?:live )?captions/i.test(buttonLabel(button)));
  const enableCaptions = () => {
    const now = Date.now();
    if (captionState.enableSettled || captionState.enableClicks >= ${GOOGLE_MEET_CAPTION_ENABLE_MAX_CLICKS} ||
      now - (captionState.lastEnableCheckAt ?? -Infinity) < ${GOOGLE_MEET_CAPTION_SETTLE_MS}) return;
    captionState.lastEnableCheckAt = now;
    if (!buttons().some((button) => /leave call/i.test(buttonLabel(button)))) return;
    if (captionsShowing()) {
      captionState.enableSettled = true;
      return;
    }
    captionState.captionsOffSince ??= now;
    if (now - captionState.captionsOffSince < ${GOOGLE_MEET_CAPTION_SETTLE_MS} ||
      now - (captionState.lastToggleClickAt ?? -Infinity) < ${GOOGLE_MEET_CAPTION_ENABLE_RETRY_MS}) return;
    const toggle = findButton(/(?:turn on|show) (?:live )?captions\\b(?! (?:settings|language))/i);
    const panel = findButton(/captions and translation/i);
    const target = toggle ?? (panel?.getAttribute("aria-expanded") === "true" ? undefined : panel);
    if (!target) return;
    captionState.enabledAttempted = true;
    captionState.enableClicks += 1;
    captionState.lastEnableClickAt = now;
    if (toggle) captionState.lastToggleClickAt = now;
    captionState.enableSettled = Boolean(toggle && panel);
    target.click();
    notes.push(toggle ? "Attempted to enable Meet captions for observe-only transcript health." : "Opened Meet's Captions and translation panel to enable captions.");
  };
  if (captionState) {
    if (!readOnly) {
      captionState.activationAllowed = true;
      enableCaptions();
    }
    captionsEnabledAttempted = captionState.enabledAttempted;
    if (inCall && !captionState.observerInstalled) {
      captionState.observerInstalled = true;
      captionState.observer = new MutationObserver(() => {
        if (captionState.activationAllowed) enableCaptions();
        scrapeCaptions();
      });
      captionState.observer.observe(document.body, {
        childList: true,
        subtree: true,
        characterData: true,
        attributes: true,
        attributeFilter: ["data-is-self"]
      });
      notes.push("Installed Meet caption observer for observe-only transcript health.");
    }
    if (inCall) {
      scrapeCaptions();
    }
    const lines = [...captionState.lines, ...captionState.visible];
    const last = lines[lines.length - 1];
    captioning = document.querySelector(captionSelector) !== null || lines.length > 0;
    // The last click gets the same retry window as the earlier ones before it counts as failed.
    if (captionState.enableClicks >= ${GOOGLE_MEET_CAPTION_ENABLE_MAX_CLICKS} && !captioning && !captionsShowing() &&
      Date.now() - captionState.lastEnableClickAt >= ${GOOGLE_MEET_CAPTION_ENABLE_RETRY_MS}) {
      notes.push("Meet captions did not turn on after ${GOOGLE_MEET_CAPTION_ENABLE_MAX_CLICKS} clicks; turn them on in the Meet tab.");
    }
    transcriptLines = (captionState.droppedLines || 0) + lines.length;
    lastCaptionAt = last?.at;
    lastCaptionSpeaker = last?.speaker;
    lastCaptionText = last?.text;
    recentTranscript = lines.slice(-5).map(captionLine);
  }
`;
