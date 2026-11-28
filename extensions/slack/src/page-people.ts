import type { SlackAdminUser } from "./admin.js";
import { lookupSlackUsers, slackUserLabel, type SlackPageState } from "./page-data.js";
import {
  button,
  el,
  entity,
  errorMessage,
  input,
  note,
  panel,
  select,
  setNote,
} from "./page-dom.js";

type Profile = {
  id: string;
  displayName?: string | null;
  role?: string;
  mergedInto?: string | null;
};
type Identity = { channelId: string; accountId: string; senderId: string };
type Link = { profile: Profile; identity: Identity };

const profileName = (profile: Profile) => profile.displayName?.trim() || profile.id;
const roleLabel = (profile: Profile) =>
  profile.role ? profile.role[0]!.toUpperCase() + profile.role.slice(1) : "";

/** Linked people belong to their Gateway profiles; this view reads and changes them per profile. */
async function loadLinks(state: SlackPageState) {
  const { profiles } = await state.host.request<{ profiles: Profile[] }>("users.list", {});
  const linkable: Profile[] = [];
  const links: Link[] = [];
  await Promise.all(
    profiles
      .filter((profile) => !profile.mergedInto)
      .map(async (profile) => {
        try {
          const result = await state.host.request<{ links: Array<{ identity: Identity }> }>(
            "users.listChannelIdentities",
            { profileId: profile.id },
          );
          linkable.push(profile);
          for (const { identity } of result.links) {
            if (identity.channelId === "slack" && identity.accountId === state.accountId) {
              links.push({ profile, identity });
            }
          }
        } catch {
          // The shared Owner profile is not a person and cannot hold channel links.
        }
      }),
  );
  linkable.sort((left, right) => profileName(left).localeCompare(profileName(right)));
  return { linkable, links };
}

export function renderPeople(state: SlackPageState): HTMLElement {
  const root = el("div", undefined, "slack-section");
  const status = note("Loading people…");
  const linked = el("ul", undefined, "slack-list");
  const unlinked = el("ul", undefined, "slack-list");
  const linker = el("div", undefined, "slack-stack");
  root.append(
    panel(
      "Linked people",
      "A link tells OpenClaw which person is behind a Slack account, so their messages carry that person's role and they can steer their own sessions from Slack.",
      status,
      linked,
    ),
    panel("Link someone", "Pick a person, then find their Slack account.", linker),
    panel(
      "Not linked yet",
      "These people can't be recognized when they message from Slack.",
      unlinked,
    ),
  );

  const refresh = async () => {
    try {
      const { linkable, links } = await loadLinks(state);
      const names = await lookupSlackUsers(
        state.host,
        state.accountId,
        links.map((link) => link.identity.senderId),
      ).catch(() => new Map<string, SlackAdminUser>());
      if (state.signal.aborted) {
        return;
      }
      setNote(
        status,
        links.length
          ? `${links.length} Slack account${links.length === 1 ? "" : "s"} linked.`
          : "No one is linked yet.",
      );
      linked.replaceChildren(
        ...links.map((link) => {
          const user = names.get(link.identity.senderId);
          const unlink = button(
            "Unlink",
            () => {
              unlink.disabled = true;
              void state.host
                .request("users.unlinkChannelIdentity", {
                  profileId: link.profile.id,
                  identity: link.identity,
                })
                .then(refresh, (error) => {
                  unlink.disabled = false;
                  setNote(status, `Could not unlink: ${errorMessage(error)}`, "danger");
                });
            },
            "slack-button slack-button--ghost slack-button--danger",
          );
          return entity(
            profileName(link.profile),
            `${slackUserLabel(user, link.identity.senderId)}${link.profile.role ? ` · ${roleLabel(link.profile)}` : ""}`,
            { avatarUrl: user?.avatar, actions: [unlink] },
          );
        }),
      );
      const linkedIds = new Set(links.map((link) => link.profile.id));
      const missing = linkable.filter((profile) => !linkedIds.has(profile.id));
      unlinked.replaceChildren(
        ...(missing.length
          ? missing.map((profile) => entity(profileName(profile), roleLabel(profile)))
          : [el("li", "Everyone has a Slack link.", "slack-empty")]),
      );
      renderLinker(state, linker, linkable, refresh);
    } catch (error) {
      if (!state.signal.aborted) {
        setNote(status, `Could not load people: ${errorMessage(error)}`, "danger");
      }
    }
  };
  void refresh();
  return root;
}

function renderLinker(
  state: SlackPageState,
  container: HTMLElement,
  profiles: Profile[],
  onLinked: () => Promise<void>,
) {
  if (!profiles.length) {
    container.replaceChildren(note("There are no people to link yet."));
    return;
  }
  const profile = select(
    profiles.map((entry) => [entry.id, profileName(entry)] as const),
    profiles[0]!.id,
  );
  const search = input("", "search", "Search Slack by name or @handle");
  const results = el("ul", undefined, "slack-list");
  const message = note("");
  let generation = 0;
  const run = async () => {
    const current = ++generation;
    setNote(message, "Searching…");
    try {
      const result = await state.host.request<{ members: SlackAdminUser[]; truncated: boolean }>(
        "slack.admin.members",
        { accountId: state.accountId, query: search.value },
      );
      if (current !== generation || state.signal.aborted) {
        return;
      }
      setNote(
        message,
        result.members.length
          ? result.truncated
            ? "Showing the first matches. Refine the search to narrow them."
            : ""
          : "No Slack users match.",
      );
      results.replaceChildren(
        ...result.members.map((member) => {
          const connect = button(
            "Link",
            () => {
              connect.disabled = true;
              void state.host
                .request("users.linkChannelIdentity", {
                  profileId: profile.value,
                  identity: { channelId: "slack", accountId: state.accountId, senderId: member.id },
                })
                .then(
                  () => onLinked(),
                  (error) => {
                    connect.disabled = false;
                    setNote(message, `Could not link: ${errorMessage(error)}`, "danger");
                  },
                );
            },
            "slack-button slack-button--primary",
          );
          return entity(slackUserLabel(member, member.id), member.id, {
            avatarUrl: member.avatar,
            actions: [connect],
          });
        }),
      );
    } catch (error) {
      if (current === generation) {
        setNote(message, `Search failed: ${errorMessage(error)}`, "danger");
      }
    }
  };
  search.addEventListener("keydown", (event) => {
    if (event.key === "Enter") {
      event.preventDefault();
      void run();
    }
  });
  const row = el("div", undefined, "slack-search__row");
  row.append(
    profile,
    search,
    button("Search", () => void run()),
  );
  container.replaceChildren(row, message, results);
}
