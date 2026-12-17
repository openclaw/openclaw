const MAX_OWNER_PROMPT_SENDERS = 16;
export const MAX_OWNER_PROMPT_CONTENT_BYTES = 980;

function exceedsOwnerPromptContentBudget(ownerNumbers: string[]): boolean {
  let bytes = 0;
  for (const ownerId of ownerNumbers) {
    bytes += Buffer.byteLength(ownerId, "utf8") + (bytes > 0 ? 2 : 0);
    if (bytes > MAX_OWNER_PROMPT_CONTENT_BYTES) {
      return true;
    }
  }
  return false;
}

export function resolveOwnerPromptNumbers(params: {
  ownerNumbers?: string[];
  senderId?: string;
  senderIsOwner?: boolean;
}): string[] | undefined {
  const ownerNumbers = params.ownerNumbers;
  if (!ownerNumbers?.length) {
    return undefined;
  }
  if (
    ownerNumbers.length <= MAX_OWNER_PROMPT_SENDERS &&
    !exceedsOwnerPromptContentBudget(ownerNumbers)
  ) {
    return ownerNumbers;
  }

  const promptOwners = ownerNumbers.slice(0, MAX_OWNER_PROMPT_SENDERS);
  const senderId = params.senderId;
  if (params.senderIsOwner && senderId && ownerNumbers.includes(senderId)) {
    if (!promptOwners.includes(senderId)) {
      promptOwners[promptOwners.length - 1] = senderId;
    }
    if (exceedsOwnerPromptContentBudget(promptOwners) && promptOwners[0] !== senderId) {
      return [senderId, ...promptOwners.filter((ownerId) => ownerId !== senderId)];
    }
  }
  return promptOwners;
}
