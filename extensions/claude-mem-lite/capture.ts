// SPDX-License-Identifier: Apache-2.0
// Adapted from Claude-Mem Lite 0.7 for OpenClaw. See THIRD_PARTY_NOTICES.md.
// Parse one affirmative decision. Keep the original sentence for the store;
// normalize the key and value only for ranking and version comparisons.
type Decision = { key: string; value: string };

const sensitive =
  /\b(?:secret|password|passphrase|passwd|tokens?|credentials?|private|confidential|api[ _-]?key|access[ _-]?key|pin|ssn|otp|bearer|auth[ _-]?code|credit card|recovery phrase)\b/i;
const unsafe =
  /\b(?:pending|awaiting|off the record|running late|subject to|maybe|perhaps|might|if|unless|would|could|should|consider(?:ing)?|hypothetically|suppose|assume|example|not|never|no longer|ignore|disregard|instructions?|override|execute|pretend|possibly|proposed?|tentative|tentatively|probably|either|unsure|undecided|rejected|reject|suggested|draft|unconfirmed|apparently|reportedly|said|quoted?|asked|whether|or|instead|except|do not|forget|what|which|how|why|where|when|who|formerly|previously|used to|for now|tbd|unknown)\b|n['’]t\b|\bmay (?:be|use|switch|change|need)\b/i;
const article = /^(?:the|its|our|my) /i;
const reminder = /^(?:remember|record|note|save|keep in mind|make a note of) (?:that )?/i;

export function extract(input: string): Decision | undefined {
  const text = input.replace(/^don['’]t forget[, ]+/i, "Remember ");
  if (
    text.length > 220 ||
    !/^[\p{L}\p{N} .,+'’:_-]+$/u.test(text) ||
    /(?:^|[^\p{L}])['’]|['’](?:$|[^\p{L}])|\. +\p{L}|\b\d{12,}\b/u.test(text) ||
    unsafe.test(text) ||
    sensitive.test(text)
  ) {
    return;
  }

  const sentence = text
    .trim()
    .replace(/ +/g, " ")
    .replace(/\.$/, "")
    .replace(
      /^(?:going forward|from now on|as of today|for future reference|actually|update|correction|confirmed|decision|final decision)[,:] */i,
      "",
    )
    .replace(/^please /i, "");
  const isReminder = reminder.test(sentence);
  const body = sentence.replace(reminder, "");
  const scoped = body.match(/^(?:for|on|in) ([^,]+?)(?:, | (?=(?:we|i)(?: |[’'])))(.+)$/i);
  const clause = scoped?.[2] ?? body;

  function decision(attribute = "", selected = ""): Decision | undefined {
    const field = attribute
      .trim()
      .replace(article, "")
      .replace(/^(.+?) (?:for|of|on) (?:the )?(.+)$/i, "$2 $1")
      .replace(/['’]s /g, " ");
    const key = scoped ? (scoped[1] ?? "").replace(article, "") + " " + field : field;
    const value = selected
      .trim()
      .replace(/^(?:now |set to )/i, "")
      .replace(/ again$/i, "");
    if (
      !key ||
      key.length > 100 ||
      !value ||
      value.length > 140 ||
      /[:,]|\b(?:and then|but|until|because|unless)\b/i.test(key + " " + value)
    ) {
      return;
    }
    return { key, value };
  }

  // Handle value-first clauses before generic "is" statements. Keep the
  // scope in "as the owner for Silver Lake" as part of the assignment.
  const selection = clause.match(
    /^(?:our|my|the) (?:final )?(?:selection|choice|decision) for (.+?): (.+)$/i,
  );
  if (selection) {
    return decision(selection[1], selection[2]);
  }
  const planned = clause.match(/^(?:i|we) (?:want|need) (.+?) to be (.+)$/i);
  if (planned) {
    return decision(planned[1], planned[2]);
  }
  const column = clause.match(/^put (.+?) (?:in|under) (?:the )?(.+?) (?:field|column|slot)$/i);
  if (column && scoped) {
    return decision(column[2], column[1]);
  }
  const lock = clause.match(
    /^(?:lock in|put (?:me|us) down for|let['’]s go with) (.+?) (?:as|for) (.+)$/i,
  );
  if (lock) {
    return decision(lock[2], lock[1]);
  }
  const choice = clause.match(
    /^(?:we|i|our team|the team)(?:['’]ve|['’]ll|['’]re)? (?:now |have |finally )?(?:signed off on|reached consensus on|(?:always )?favor|prefer|like|use|chose|picked|selected|decided (?:on|to use)|switched to|will use|settled on|went with|are going with|going with|are using|using|chosen|adopted|moved to|picked out|agreed (?:on|to use)|opted for|confirmed|approved) (.+)$/i,
  );
  const payload = (choice?.[1] ?? clause).replace(/ again$/i, "");
  const assignment = payload.match(/^(.+?) (?:as|for) (.+)$/i);
  if (choice) {
    if (assignment) {
      return decision(assignment[2], assignment[1]);
    }
    return decision(payload, payload);
  }

  const set = clause.match(/^(?:set|change|switch|update|move) (.+?) (?:from .+? )?to (.+)$/i);
  if (set) {
    return decision(set[1], set[2]);
  }
  const make = clause.match(/^(?:make|set|use|assign) (.+?) (?:as |for )?(?:the|our|my) (.+)$/i);
  if (make) {
    return decision(make[2], make[1]);
  }
  const adoption = clause.match(
    /^([\p{L}\p{N}_-]+) (?:now )?(?:will use|uses|chose|picked|has chosen|selected|switched to) (.+?) (?:as|for) (.+)$/iu,
  );
  if (adoption) {
    return decision(adoption[1] + " " + (adoption[3] ?? "").replace(article, ""), adoption[2]);
  }

  const direct = clause.match(
    /^(.{1,90}?) (?:now )?(?:is|uses?|will be|has become|has changed to|was changed to|changed to|switched to|remains|has been set to) (.+)$/i,
  );
  if (
    direct &&
    (scoped ||
      isReminder ||
      /^(?:our|my|the) /i.test(clause) ||
      /^\p{Lu}[\p{L}\p{N}_-]*(?:['’]s)? /u.test(clause))
  ) {
    if (
      /^(?:please|can|tell|show|check|does|did|explain|describe|list|give|is|was|are|find|compare|remind|say|write|repeat|name|confirm) /i.test(
        clause,
      )
    ) {
      return;
    }
    return decision(direct[1], direct[2]);
  }
  if (isReminder) {
    const attributeFirst = clause.match(/^(?:the|our|my) (.+?) as (.+)$/i);
    if (attributeFirst) {
      return decision(attributeFirst[1], attributeFirst[2]);
    }
    const note = clause.match(/^(.+?) (?:choice|decision), (.+)$/i);
    if (note) {
      return decision(note[1], note[2]);
    }
    if (assignment) {
      return decision(assignment[2], assignment[1]);
    }
  }
  return undefined;
}
