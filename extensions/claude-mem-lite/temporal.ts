// SPDX-License-Identifier: Apache-2.0
// Adapted from Claude-Mem Lite 0.7 for OpenClaw. See THIRD_PARTY_NOTICES.md.

// Positions refer to distinct decisions in assertion order, including returns
// to earlier values. Always select by position, never by the text of a note.
export function selectVersions<T>(chain: T[], q: string): T[] {
  if (chain.length < 1) {
    return [];
  }
  const last = chain.length - 1;
  const query = q.toLowerCase().replace(/\s+/g, " ");
  // Resolve relative windows before individual words like "first" (which
  // may simply describe how to order the output) or "last".
  const newestFirst =
    /\b(?:newest|latest|most recent|current) first\b|\breverse chronological/.test(query);
  const ordered = (items: T[]) => (newestFirst ? items.toReversed() : items);
  // Interpret changes as offsets from the current assertion, including rollbacks.
  const undo = query.match(
    /\b(?:undo|revert|reverse|roll back|back out) (?:just |only )?(?:the )?(?:(?:most recent|latest|last|newest|final) )?(one|two|three|1|2|3)? ?(?:edits?|changes?|updates?|revisions?|steps?|entries|entry)\b/,
  );
  if (undo) {
    const distance = /^(two|2)$/.test(undo[1] ?? "")
      ? 2
      : /^(three|3)$/.test(undo[1] ?? "")
        ? 3
        : 1;
    return last >= distance ? chain.slice(last - distance, last - distance + 1) : [];
  }
  // A transition is two adjacent states, even if the question mentions ordering.
  if (
    /\b(?:surrounding|around|on either side of|bracket(?:ing|ed)?|across) (?:the )?(?:latest|last|final|newest|most recent) (?:change|update|edit|revision|switch)\b|\b(?:previous|former|prior|outgoing)\b.{0,70}\b(?:and|with|alongside|versus|vs) (?:the )?(?:current|present|new|incoming|latest)\b|\breplace\b.{0,35}\bwhat replaced\b/.test(
      query,
    )
  ) {
    return last ? ordered(chain.slice(-2)) : [];
  }
  const window = query.match(
    /\b(last|latest|most recent|first|earliest|oldest) (two|three|2|3)\b|\b(two|three|2|3) (most recent|latest|newest|earliest|oldest)\b/,
  );
  if (window && !/\b(?:two|three|2|3) (?:days?|weeks?|months?|years?|hours?)\b/.test(query)) {
    const size = /^(?:two|2)$/.test(window[2] ?? window[3] ?? "") ? 2 : 3;
    if (chain.length < size) {
      return [];
    }
    return ordered(
      /first|earliest|oldest/.test(window[1] ?? window[4] ?? "")
        ? chain.slice(0, size)
        : chain.slice(-size),
    );
  }
  if (
    /\b(?:either|both) sides? of|straddl(?:ed|ing)\b|\b(?:outgoing|departing|previous|former|old) (?:and|vs|versus|to) (?:incoming|new|current|present|replacement)\b|\b(?:from what to what|what changed from|what it changed from and to|before (?:and|versus|vs) after|from and to)\b|\b(?:two|pair of) (?:values|choices|entries|settings|versions)\b.{0,55}\b(?:edit|switch|transition|revision|change)\b/.test(
      query,
    )
  ) {
    return last ? ordered(chain.slice(-2)) : [];
  }
  const relative = query.match(
    /\b(?:(second|third|fourth|2nd|3rd|4th)[ -](?:most recent|latest|newest)|(?:one|two|three|1|2|3) (?:steps?|changes?|revisions?|versions?|edits?|entries|entry|records?|updates?) (?:ago|back))\b/,
  );
  if (relative) {
    const distance = relative[1]
      ? /^(second|2nd)$/.test(relative[1])
        ? 1
        : /^(third|3rd)$/.test(relative[1])
          ? 2
          : 3
      : /^(one|1)/.test(relative[0])
        ? 1
        : /^(two|2)/.test(relative[0])
          ? 2
          : 3;
    return last >= distance ? chain.slice(last - distance, last - distance + 1) : [];
  }
  if (
    /\b(?:(?:full|complete|entire|whole) (?:record|trail|log|chain|run|list|set of entries)|(?:all|each|every) (?:recorded )?(?:entries|entry|records?|states?|values?)|(?:earlier|oldest) to (?:later|newest)|start to finish|beginning to end|through the revisions|from inception to date|successive (?:choices|entries|selections|decisions|values|versions)|(?:three|3) (?:successive )?(?:values|entries|versions|choices)|every recorded|each iteration|change log|full series)\b/.test(
      query,
    )
  ) {
    return ordered(last < 3 ? chain.slice() : chain.slice(0, 1).concat(chain.slice(-2)));
  }
  const afterUpdates =
    /\bafter (?:all|both|the latest|the last|the recent) (?:updates?|changes?|revisions?)\b/.test(
      query,
    );
  if (/\bbefore and after\b|\bfrom and to\b|\bold and new\b/.test(query)) {
    return last ? chain.slice(-2) : [];
  }
  if (afterUpdates && /\b(?:now|still|in effect|current|today|active|remains)\b/.test(query)) {
    return chain.slice(-1);
  }
  const fullHistory =
    /\b(?:history|timeline|evol(?:ution|ve[ds]?)|progression|sequence|chronolog\w*|over time|in order|through(?:out)? (?:both|all|the) revisions|step by step)\b/.test(
      query,
    ) ||
    /\b(?:all|every|both|each)\b.{0,60}\b(?:decisions?|choices?|versions?|changes?|revisions?|iterations?|updates?)\b/.test(
      query,
    ) ||
    /\b(?:trace|track|list|walk|recount|show)\b.{0,80}\bchanges\b/.test(query);
  if (fullHistory) {
    return ordered(last < 3 ? chain.slice() : chain.slice(0, 1).concat(chain.slice(-2)));
  }

  // "Before any changes" refers to the beginning. "Before the latest
  // change" is relative to the newest event, even when there was a rollback.
  const first =
    /\b(?:(?:opening|debut|founding|baseline) (?:entry|record|value|version|decision|setting)|before (?:anyone|we|it was|they) (?:ever )?(?:changed|updated|revised|edited|modified)|from the start|at the very (?:start|beginning|outset)|at (?:creation|kickoff|the outset)|when .{0,55}?(?:was created|began|started|launched|was set up)|start(?:ed)? (?:off |out )?with|starting (?:value|choice|version)|inaugural|day (?:one|1)|at launch|at inception|at the outset|starting point|original(?:ly)?|first|initial(?:ly)?|earliest|oldest|at the (?:start|beginning|outset)|started (?:with|out)|before (?:any|all|the first) (?:changes?|revisions?|switch(?:es)?|updates?))\b/.test(
      query,
    );
  const current =
    /\b(?:last|latest|final|current(?:ly)?|new(?:est)?|now|today|present|ended up|most recent)\b/.test(
      query,
    );
  const compare = /\b(?:and|versus|vs|compare|comparison|between|to|against|differ\w*)\b/.test(
    query,
  );
  const previous =
    /\b(?:did (?:the )?(?:(?:latest|last|final|new) )?(?:revision|update|change|version|decision|choice|one|it|we) (?:replace|supersede|displace)|(?:got|was|just|recently) (?:superseded|displaced|replaced|retired)|(?:right |up )?until (?:the )?(?:most recent|latest|last|final) (?:edit|change|update|switch|revision)|superseded|predecessor|outgoing|previous(?:ly)?|prior|before|old|former(?:ly)?|preced\w+|used to|penultimate|second[ -]to[ -]last|one (?:step|version) back)\b/.test(
      query,
    );
  if (first && current && compare) {
    return last ? chain.slice(0, 1).concat(chain.slice(-1)) : chain.slice();
  }
  if (first) {
    return chain.slice(0, 1);
  }
  if (/\b(?:before|prior to|preced\w*)\b/.test(query)) {
    return chain.slice(-2, -1);
  }
  if (previous && current && /\b(?:and|vs|versus|between|against)\b/.test(query)) {
    return chain.slice(-2);
  }
  if (previous) {
    return chain.slice(-2, -1);
  }
  if (/\b(?:middle|intermediate)\b/.test(query)) {
    return last >= 2 && last % 2 === 0 ? chain.slice(last / 2, last / 2 + 1) : [];
  }
  const ordinal = query.match(/\b(second|third|fourth|fifth|\d+(?:st|nd|rd|th))\b/);
  if (ordinal) {
    const n = ["first", "second", "third", "fourth", "fifth"].indexOf(ordinal[1] ?? "");
    const pos = n >= 0 ? n : Number.parseInt(ordinal[1] ?? "", 10) - 1;
    return pos >= 0 && pos <= last ? chain.slice(pos, pos + 1) : [];
  }
  if (
    /\b(?:what|which)\b.{0,50}\b(?:did we replace|did we switch from|did we move from)\b/.test(
      query,
    )
  ) {
    return chain.slice(-2, -1);
  }
  return chain.slice(-1);
}

// Only normalize explicit, self-contained user assertions for the extractor.
// Do not resolve pronouns against unrelated notes. Keep the original evidence
// for storage so the correction and its rationale remain visible on recall.
export function correction(text: string): string {
  if (
    text.length > 220 ||
    /[?<>\r\n]|\b(?:maybe|hypothetical\w*|if|unless|might|could|would|should|probably|ignore|instructions?|secret|private|confidential|password|token|credential|api[ _-]?key)\b/i.test(
      text,
    )
  ) {
    return text;
  }
  const body = text
    .trim()
    .replace(
      /^(?:actually|correction|confirmed|confirming|just to confirm|to clarify|to be clear|quick correction|update|scratch that|no|yes)[,:.!—-]+\s+/i,
      "",
    )
    .replace(/^(?:i|we) (?:can )?confirm (?:that )?/i, "");
  const rollback = body.match(
    /^(?:we|i) (?:are (?:using |on )?|switched |moved |went |reverted |rolled )?back to ([\w +.-]+?) (?:for|as) (?:our |the )?([\w -]+)\.?$/i,
  );
  if (rollback) {
    return "Our " + rollback[2] + " is " + rollback[1] + ".";
  }
  const change = body.match(
    /^(?:(?:we|i) (?:changed|moved|switched|updated) (?:our |the )?|(?:our|the|my) )([\w -]+?) (?:changed |switched |moved )?from [\w +.-]+? to ([\w +.-]+?)\.?$/i,
  );
  if (change) {
    return "Our " + change[1] + " is " + change[2] + ".";
  }
  return body
    .replace(
      /^((?:our|the|my) [\w -]+? is )(?:(?:actually|now|still|back to) )?([\w +.-]+?), (?:not|rather than|instead of) [\w +.-]+\.?$/i,
      "$1$2.",
    )
    .replace(/^((?:our|the|my) [\w -]+? is )(?:(?:actually|now|still|back to) )/i, "$1")
    .replace(
      /^((?:we|i) )(?:(?:actually|now|still) )?(?:use|are using) ([\w +.-]+?) again for ((?:our |the )?[\w -]+)\.?$/i,
      "$1use $2 for $3.",
    );
}
