import type { IMessagePoll } from "./types.js";

export function renderIMessagePollBody(
  poll: IMessagePoll,
  sender?: string | null,
  renderOptions?: { preferOptionId?: boolean },
): string | null {
  const options = poll.options ?? [];

  if (poll.kind === "vote" || (poll.vote && options.length === 0)) {
    if (poll.votes) {
      const snapshotParticipant =
        poll.votes.find((vote) => vote.participant?.trim())?.participant?.trim() ||
        sender?.trim() ||
        "someone";
      const selectionsByParticipant = new Map<string, string[]>();
      for (const vote of poll.votes) {
        if (vote.event_type === "removed") {
          continue;
        }
        const who = vote.participant?.trim() || snapshotParticipant;
        const what = vote.option_text?.trim() || vote.option_id || "an option";
        const selections = selectionsByParticipant.get(who) ?? [];
        if (!selections.includes(what)) {
          selections.push(what);
        }
        selectionsByParticipant.set(who, selections);
      }

      if (selectionsByParticipant.size === 0) {
        return `\u{1F4CA} Poll selections: ${snapshotParticipant} currently selected no options`;
      }

      const snapshots = Array.from(selectionsByParticipant, ([who, selections]) => {
        const quotedSelections = selections.map((selection) => `"${selection}"`).join(", ");
        return `${who} currently selected ${quotedSelections}`;
      });
      return `\u{1F4CA} Poll selections: ${snapshots.join("; ")}`;
    }

    const vote = poll.vote;
    if (!vote) {
      return "\u{1F4CA} Poll vote received";
    }
    const who = vote.participant?.trim() || sender?.trim() || "someone";
    const what = vote.option_text?.trim() || vote.option_id || "an option";
    const verb = vote.event_type === "removed" ? "removed their vote for" : "voted for";
    return `\u{1F4CA} Poll vote: ${who} ${verb} "${what}"`;
  }

  if (options.length === 0) {
    return null;
  }

  const tally = new Map<string, number>();
  for (const vote of poll.votes ?? []) {
    if (vote.event_type === "removed" || !vote.option_id) {
      continue;
    }
    tally.set(vote.option_id, (tally.get(vote.option_id) ?? 0) + 1);
  }

  const optionList = options
    .map((option, index) => {
      const count = tally.get(option.id) ?? 0;
      const id = renderOptions?.preferOptionId ? ` (id: ${option.id})` : "";
      return `${index + 1}) ${option.text}${id}${count > 0 ? ` [${count}]` : ""}`;
    })
    .join("  ");
  const question = poll.question?.trim();
  const selector = renderOptions?.preferOptionId
    ? "pollOptionId = the stable option id shown above"
    : "pollOptionIndex = the option number";
  return `\u{1F4CA} Poll${question ? `: ${question}` : ""} — options: ${optionList}. Cast your vote on this poll with the poll-vote action (${selector}); do not answer in a text reply.`;
}
