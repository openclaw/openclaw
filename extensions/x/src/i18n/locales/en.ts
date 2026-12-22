export default {
  xReplies: {
    title: "X replies",
    subtitle: "Choose whose mentions the agent can answer publicly.",
    refresh: "Refresh",
    disconnected: "Connect to the Gateway to manage X replies.",
    adminRequired: "You need admin access to manage X replies.",
    xAccount: "X account",
    selectAccount: "Select an account",
    accountOption: "{account} ({accountId})",
    addByHandle: "Add by X handle",
    handlePlaceholder: "@handle",
    addAccount: "Add account",
    lookupHint:
      "Looking up an X handle costs $0.01. Entries from the config file are read-only here.",
    updating: "Updating X replies",
    errors: {
      request: "Couldn’t manage X replies.",
      list: "Couldn’t load X replies. Select Refresh to try again.",
      add: "Couldn’t confirm that OpenClaw added the X account. Select Refresh to check.",
      remove: "Couldn’t confirm that OpenClaw removed the stored entry. Select Refresh to check.",
      guests: "Couldn’t confirm that OpenClaw changed guest mode. Select Refresh to check.",
      handleRequired:
        "OpenClaw didn’t add the account. Enter an X handle with up to 15 letters, numbers, or underscores.",
      budget:
        "This lookup would exceed the X API budget. Select Refresh after {time} to check the budget.",
    },
    notices: {
      added: "Account added. Its mentions can now receive replies.",
      removed: "Stored entry removed. Any other allowlist source still applies.",
      guestsBlocked:
        "Guest mode is on, but guests can’t receive replies yet. Check the setup message under Guest mode.",
      guestsOn:
        "Guest mode is on. Guest replies use the configured repository restrictions and limits.",
      guestsOff: "Guest mode is off. Only maintainers can receive replies.",
    },
    guests: {
      title: "Guest mode",
      subtitle: "Let anyone ask questions about the OpenClaw repository.",
      on: "On",
      off: "Off",
      perGuestLimit: "Mentions per guest, per UTC day",
      admittedToday: "Admitted today",
      rateLimitedToday: "Rate-limited today",
      hint: "Applies to the selected X account. Guests get repository answers from its agent and hidden subagents. They can’t write, run commands, open visible sessions, or use other agents. Maintainers keep their normal access.",
      docsLink: "Guest setup and limits",
    },
    spend: {
      label: "X API spend",
      today: "Today (UTC)",
      cycle: "Billing cycle since {date}",
      exhausted:
        "The X API budget is limiting paid requests. Select Refresh after {time} to check the budget.",
    },
    allowlist: {
      account: "Account",
      source: "Source",
      addedBy: "Added by",
      actions: "Actions",
      configAndStored: "Config file + stored",
      config: "Config file",
      stored: "Stored",
      remove: "Remove",
      removeLabel: "Remove stored entry for {account}",
      readOnly: "Read-only",
      empty: "No manual entries yet. Add an account by its X handle.",
    },
    github: {
      title: "From GitHub",
      verifiedThrough:
        "Verified through {repo}. To enable yourself, add your X handle to your GitHub profile.",
      profileSetup: "Profile setup",
      stale: "GitHub verification isn’t up to date.",
      neverSynced: "No successful sync yet.",
      lastSync: "Last successful sync: {time}.",
      lastGoodSetActive: "The last good set remains active.",
      readOnly: "Entries update automatically and are read-only here.",
      unresolved:
        "Couldn’t find {handles} on X. Check that the X handles on those GitHub profiles are correct.",
      xAccount: "X account",
      githubAccount: "GitHub account",
      permission: "Permission",
      lastSyncColumn: "Last sync",
      empty: "No GitHub-derived accounts yet.",
    },
    footer: {
      guestsBlocked: "Guests can’t receive replies yet. Check Guest mode for what’s missing.",
      guestsOn: "Allowlisted users are maintainers. Other users receive limited guest replies.",
      guestsOff: "Guest mode is off. Only allowlisted maintainers receive replies.",
    },
  },
};
