import type { ControlUiChannelSettingsView } from "openclaw/plugin-sdk/control-ui";
import { defineControlUiPlugin } from "openclaw/plugin-sdk/control-ui";
import { renderAccess } from "./page-access.js";
import { renderAdvanced } from "./page-advanced.js";
import { renderApp } from "./page-app.js";
import { renderBehavior } from "./page-behavior.js";
import { renderConnection } from "./page-connection.js";
import {
  loadSlackPairing,
  loadSlackStatus,
  type SlackOverview,
  type SlackPageState,
} from "./page-data.js";
import { button, el, errorMessage, note, pill, select, slackMark } from "./page-dom.js";
import { connectionState, renderOverview } from "./page-overview.js";
import { renderPeople } from "./page-people.js";
import { renderSetup } from "./page-setup.js";
import "./control-ui.css";

const TABS = [
  ["overview", "Overview", renderOverview],
  ["access", "Access", renderAccess],
  ["people", "People", renderPeople],
  ["behavior", "Behavior", renderBehavior],
  ["connection", "Connection", renderConnection],
  ["app", "Slack app", renderApp],
  ["advanced", "Advanced", renderAdvanced],
] as const;
type TabId = (typeof TABS)[number][0];

const PAGE = { id: "overview" } as const;

export const pluginId = "slack";

/** Settings → Channels → Slack hands off to the Slack page, which owns all Slack settings. */
export const settingsViews: readonly ControlUiChannelSettingsView[] = [
  {
    placement: { section: "channels", panel: "detail", channelId: "slack" },
    mount(container, context) {
      const render = (props: typeof context.props) => {
        const account = props.accounts[0] as
          | { connected?: boolean; running?: boolean; lastError?: string | null }
          | undefined;
        const tone = account?.lastError
          ? "danger"
          : account?.connected || account?.running
            ? "ok"
            : "warn";
        const label = account?.lastError
          ? "Needs attention"
          : account?.connected
            ? "Connected"
            : account?.running
              ? "Running"
              : "Not connected";
        const card = el("div", undefined, "slack-handoff");
        const heading = el("div", undefined, "slack-handoff__heading");
        heading.append(slackMark(32), el("strong", "Slack has its own page"), pill(label, tone));
        const open = el("a", "Open Slack", "slack-button slack-button--primary");
        // The settings route sits under the app base; the plugin page is a sibling route.
        const base = location.pathname.replace(/\/settings(?:\/.*)?$/u, "");
        open.href = `${base}/plugin?plugin=slack&id=overview`;
        card.append(
          heading,
          el(
            "p",
            "Setup, access, linked people, threading, live progress, credentials, and the Slack app manifest are all managed there.",
            "slack-card__lede",
          ),
          open,
        );
        container.replaceChildren(card);
      };
      render(context.props);
      return {
        update: (props) => {
          if (props.presented) {
            render(props);
          }
        },
        dispose: () => container.replaceChildren(),
      };
    },
  },
];

export default defineControlUiPlugin({
  id: pluginId,
  activate(host) {
    const removeNavigation = host.ui.registerNavigation({
      id: "slack",
      label: "Slack",
      page: PAGE,
    });
    const removePage = host.ui.registerPage({
      id: PAGE.id,
      label: "Slack",
      mount(container, context) {
        const root = el("section", undefined, "slack-page");
        const hero = el("header", undefined, "slack-hero");
        const body = el("div", undefined, "slack-body");
        root.append(hero, body);
        container.replaceChildren(root);
        let tab: TabId = "overview";
        let state: SlackPageState | null = null;

        const renderHero = (current: SlackPageState) => {
          const configured = current.overview.accounts.filter((account) => account.configured);
          const account = configured.find((entry) => entry.accountId === current.accountId);
          const identity = el("div", undefined, "slack-hero__identity");
          const title = el("div", undefined, "slack-hero__title");
          title.append(el("h1", "Slack", "slack-hero__name"));
          identity.append(slackMark(44), title);
          hero.replaceChildren(identity);
          if (!account) {
            title.append(el("p", "Connect a workspace to get started.", "slack-hero__subtitle"));
            return;
          }
          const status = current.status.get(account.accountId);
          const probe = status?.probe;
          const who = probe?.bot?.name ?? probe?.user?.name;
          title.append(
            el(
              "p",
              [
                probe?.team?.name,
                who ? `@${who}` : undefined,
                configured.length > 1 ? (account.name ?? account.accountId) : undefined,
              ]
                .filter(Boolean)
                .join(" · ") ||
                account.name ||
                account.accountId,
              "slack-hero__subtitle",
            ),
          );
          const health = connectionState(account, status);
          const actions = el("div", undefined, "slack-hero__actions");
          if (configured.length > 1) {
            const picker = select(
              configured.map((entry) => [entry.accountId, entry.name ?? entry.accountId] as const),
              account.accountId,
            );
            picker.addEventListener("change", () => {
              current.accountId = picker.value;
              render();
            });
            actions.append(picker);
          }
          const check = button("Check", () => {
            check.disabled = true;
            check.textContent = "Checking…";
            void current.reload({ probe: true });
          });
          actions.append(pill(health.text, health.tone), check);
          hero.append(actions);
        };

        const render = () => {
          if (!state) {
            return;
          }
          const current = state;
          const configured = current.overview.accounts.filter((account) => account.configured);
          if (
            !configured.some((account) => account.accountId === current.accountId) &&
            configured[0]
          ) {
            current.accountId = configured[0].accountId;
          }
          renderHero(current);
          if (!configured.length) {
            body.replaceChildren(renderSetup(current));
            return;
          }
          const tabs = el("nav", undefined, "slack-tabs");
          tabs.setAttribute("role", "tablist");
          for (const [id, label] of TABS) {
            const pending =
              id === "overview"
                ? current.pairing.filter((request) => request.accountId === current.accountId)
                    .length
                : 0;
            const item = button(
              label,
              () => {
                tab = id;
                render();
              },
              id === tab ? "slack-tab slack-tab--active" : "slack-tab",
            );
            if (pending) {
              item.append(el("span", String(pending), "slack-tab__badge"));
            }
            item.setAttribute("role", "tab");
            item.setAttribute("aria-selected", String(id === tab));
            tabs.append(item);
          }
          const view = TABS.find(([id]) => id === tab)![2](current);
          body.replaceChildren(tabs, view);
        };

        const load = async (options: { probe?: boolean } = {}) => {
          try {
            const [overview, status, pairing] = await Promise.all([
              context.host.request<SlackOverview>("slack.admin.overview", {}),
              loadSlackStatus(context.host, options.probe === true),
              loadSlackPairing(context.host),
            ]);
            if (context.signal.aborted) {
              return;
            }
            state = {
              host: context.host,
              signal: context.signal,
              overview,
              status,
              pairing,
              accountId: state?.accountId ?? overview.defaultAccountId,
              reload: load,
              show: (next) => {
                if (TABS.some(([id]) => id === next)) {
                  tab = next as TabId;
                  render();
                  root.scrollIntoView({ block: "start" });
                }
              },
            };
            render();
          } catch (error) {
            if (!context.signal.aborted) {
              body.replaceChildren(
                note(
                  context.host.connection.canAdmin
                    ? `Could not load Slack: ${errorMessage(error)}`
                    : "Slack settings require an administrator.",
                  "danger",
                ),
              );
            }
          }
        };
        body.replaceChildren(note("Loading Slack…"));
        // Probing once on open answers "which workspace and bot" without a click.
        void load({ probe: true });
        return { dispose: () => container.replaceChildren() };
      },
    });
    return () => {
      removePage();
      removeNavigation();
    };
  },
});
