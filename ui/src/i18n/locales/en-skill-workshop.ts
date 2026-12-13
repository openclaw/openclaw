import type { TranslationMap } from "../lib/types.ts";
import { en } from "./en.ts";

const enSkillWorkshop = {
  skillWorkshop: {
    loadError: "Couldn’t load the Workshop. Try again.",
    plugin: {
      offTitle: "Skill Workshop is off",
      offBody:
        "Turn it on to let your agent save what it learns as skills and improve them over time.",
      enable: "Turn on Skill Workshop",
      enabling: "Turning on…",
      needsAdmin: "An admin can turn it on from Plugins.",
      pluginsDisabled:
        "Plugins are turned off on this Gateway. Ask an admin to turn them on to use Skill Workshop.",
      missing: "This Gateway doesn’t list the Skill Workshop plugin.",
      failed: "Skill Workshop is on, but it isn’t available on this connection.",
      openPlugins: "Open Plugins",
      reload: "Skill Workshop is on. Reload to open it.",
      enableFailed: "Couldn’t confirm Skill Workshop is on.",
      checkFailed: "Couldn’t check whether Skill Workshop is on.",
    },
    retry: "Retry",
    missingSkill: "The skill “{name}” is not available in this workshop.",
    missingDraft: "This draft is not available in this workshop.",
    backToWorkshop: "Back to workshop",
    mode: {
      label: "Learning",
      aria: "Skill Workshop learning mode",
      off: "Off",
      propose: "Propose",
      auto: "Auto",
      offTitle: "The agent does not save or update skills on its own.",
      proposeTitle: "Saves proposed skill changes as drafts. Review with /learn drafts.",
      autoTitle:
        "Saves and improves skills while working. Every change is announced and can be undone.",
      updateError: "Couldn’t confirm the learning mode changed.",
      offState: "Learning off",
      proposeState: "Learning from work, asks before saving",
      autoState: "Learning from work, saves on its own",
    },
    views: {
      aria: "Skill workshop views",
    },
    history: {
      today: "Today",
      thisWeek: "This week",
      earlier: "Earlier",
    },
    skills: {
      title: "Learned skills",
      empty: "No learned skills yet. Your agent saves skills here as it learns from its work.",
      noneActive: "No active skills yet. Restore an archived skill or let the agent learn.",
      noneArchived: "No archived skills yet.",
      noneDrafts:
        "No drafts yet. In Propose mode, background reviews save the skill changes they would make here for you to apply or discard.",
      filterAria: "Show active or archived skills",
      active: "Active",
      uses: "{count} uses",
      usesOne: "1 use",
      noUses: "Not used yet",
      archived: "Archived",
      archivedAgo: "Archived {time}",
      drafts: "Drafts",
      search: "Search skills",
      noMatches: "No skills match your search.",
    },
    drafts: {
      newSkill: "New skill",
      update: "Update",
      createsSkill: "Creates a new skill",
      updatesSkill: "Changes the live skill",
      apply: "Apply",
      applyNewTitle: "Create this skill.",
      applyUpdateTitle:
        "Replace the live skill with this draft. The current version is saved first, so you can undo.",
      discard: "Discard",
      discardTitle: "Delete this draft without changing the skill.",
      diffLive: "Live skill",
      diffDraft: "Draft",
      tooLarge:
        "This comparison is too large to show line by line. You can still read the draft below.",
      filesLabel: "Files",
      open: "Open draft",
      preview: "Draft preview",
      savedFirst: "The current version is saved first, so you can undo.",
      proposedLabel: "Proposed",
      position: "{current} of {total}",
      chatHint:
        "Want the agent’s judgment first? Send /learn drafts in Chat to review all drafts together, or /learn drafts {skill} for this skill only.",
    },
    sort: {
      label: "Sort skills",
      uses: "Most used",
      recent: "Recently active",
      name: "Name",
    },
    unused: {
      badge: "Unused {days}d",
      title: "May be archived after {days} days without use.",
      notice:
        "Unused for {days} days. Unused-skill cleanup can archive learned skills after {limit} idle days on agents where it runs; using the skill resets the clock.",
    },
    tabs: {
      aria: "Skill sections",
      instructions: "Instructions",
      files: "Files",
      history: "History",
    },
    changes: {
      empty: "No changes yet.",
      undo: "Undo",
      undoTitle: "Restore {name} as it was before this change",
      restoreBefore: "Restore before",
      compare: "Compare",
      compareTitle: "Compare with previous",
      view: "View",
      savedBefore: "Saved before it was {action}",
      actors: {
        agent: "Agent",
        review: "Background review",
        curator: "Cleanup",
        user: "You",
      },
      actions: {
        create: "created",
        patch: "updated",
        write_file: "updated",
        remove_file: "updated",
        archive: "archived",
        restore: "restored",
      },
    },
    viewer: {
      pickFile: "Select a file.",
      noFiles: "This skill has no support files. Scripts, templates, and references appear here.",
      usesLabel: "Uses",
      lastUsedLabel: "Last used",
      versionsLabel: "Saved versions",
      createdBy: "created by {actor}",
      viewingVersion: "Viewing the version from {time}",
      diffHint: "changes since then",
      diffCurrent: "Today",
      diffVersion: "Before",
      noDiff: "This version matches today’s instructions.",
      diffTooLarge:
        "This comparison is too large to show line by line. You can still read the saved version below.",
      backToCurrent: "Back to current",
      archivedNotice: "Archived. The agent no longer sees this skill until you restore it.",
      archive: "Archive",
      archiveTitle: "Hide this skill from the agent. You can restore it any time.",
      restore: "Restore",
      archiving: "Archiving…",
      restoring: "Restoring…",
      restoreVersion: "Restore this version",
      loading: "Loading…",
    },
    learning: {
      short: "Learn from history",
      starting: "Opening learning session\u2026",
      title: "Learn from past conversations",
      description: "Open a session where the agent looks for lessons worth saving as skills.",
      startFailed: "Couldn’t confirm that the learning session opened.",
    },
  },
} satisfies TranslationMap;

export const registerSkillWorkshopEnglish = Object.assign(
  () => {
    Object.assign(en.skillWorkshop, enSkillWorkshop.skillWorkshop);
  },
  { catalog: enSkillWorkshop },
);
