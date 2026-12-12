type Options = { senderIsOwner?: boolean; grant: { owner: boolean } };

export function createTool(options: Options) {
  const owner = options.senderIsOwner;
  return {
    execute: async () => {
      // The admitted grant is the owner decision; reading it is fine.
      const listed = options.grant.owner ? "all" : "scoped";
      if (!options?.senderIsOwner) {
        throw new Error(`refused (${listed}, ${String(owner)})`);
      }
    },
  };
}
