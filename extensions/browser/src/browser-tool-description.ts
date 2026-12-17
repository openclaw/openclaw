import type { OpenClawConfig } from "openclaw/plugin-sdk/config-contracts";
import type { DecisionRuntimeV2 } from "openclaw/plugin-sdk/decisions";
import { parseBrowserTabToolBinding } from "./browser-tool-binding.js";
import {
  BrowserToolOutputSchema,
  createBrowserToolSchema,
  resolveBrowserToolCapabilities,
  type BrowserToolCapabilities,
} from "./browser-tool.schema.js";
import { resolveBrowserConfig, resolveProfile } from "./browser/config.js";
import { getBrowserProfileCapabilities } from "./browser/profile-capabilities.js";

export function createBrowserToolDefinition(
  opts:
    | {
        runToolBinding?: unknown;
        toolCapabilities?: BrowserToolCapabilities;
        sandboxBridgeUrl?: string;
        allowHostControl?: boolean;
        agentId?: string;
        decisions?: DecisionRuntimeV2;
      }
    | undefined,
  getConfig: () => OpenClawConfig | undefined,
) {
  const binding =
    opts?.runToolBinding === undefined
      ? undefined
      : parseBrowserTabToolBinding(opts.runToolBinding);
  const config = getConfig();
  const capabilities =
    opts?.toolCapabilities ??
    (() => {
      const profile =
        binding?.target === "host"
          ? resolveProfile(resolveBrowserConfig(config?.browser, config), binding.profile)
          : undefined;
      return resolveBrowserToolCapabilities({
        canJudge: Boolean(opts?.decisions && opts.agentId),
        allowHostControl: opts?.allowHostControl,
        tabBound: Boolean(binding),
        evaluateEnabled: config?.browser?.evaluateEnabled !== false,
        ...(profile ? { profileCapabilities: getBrowserProfileCapabilities(profile) } : {}),
      });
    })();
  const nodePolicy = config?.gateway?.nodes?.browser;
  const usePinnedNode =
    nodePolicy?.mode !== "off" &&
    Boolean(nodePolicy?.node?.trim()) &&
    !opts?.sandboxBridgeUrl?.trim() &&
    opts?.allowHostControl !== false;
  const actions = new Set(capabilities.actions);
  const evaluateEnabled = capabilities.actKinds.includes("evaluate");
  const lines = [
    "Control the browser.",
    actions.has("requestLogin")
      ? 'For an open page, call browser with {"action":"tabs"} and read the matching tab. If sign-in blocks the task, call requestLogin on that tab before replying.'
      : undefined,
    "Only the private card may ask for sign-in details. Never ask for an email, password or code in chat.",
    actions.has("requestLogin")
      ? "Define fields in page order with label, type (HTML input type) and secret (boolean). Only the site receives the answers. Do not view or use this tab while the user signs in. Work elsewhere or end your turn. The browser wakes you automatically for the next step or on completion."
      : undefined,
    actions.has("requestLogin") && (usePinnedNode || opts?.sandboxBridgeUrl?.trim())
      ? "Private sign-in is available only on host tabs. Never switch browsers to request it."
      : undefined,
    capabilities.tabBound
      ? "This run uses the assigned tab. Omit targetId."
      : actions.has("requestLogin")
        ? "Use the matching suggestedTargetId as targetId for reads and snapshot refs."
        : "To read an open tab, match its URL or label with action=tabs and pass its suggestedTargetId as targetId. Reuse that targetId with snapshot refs.",
    `Available actions: ${capabilities.actions.join(", ")}.`,
    ...(actions.has("profiles")
      ? [
          "Browser choice: omit profile to use the configured default (normally the isolated OpenClaw-managed `openclaw` browser).",
          "When existing logins/cookies matter, use action=profiles to inspect selected-route profiles and read-only nodeRoutes candidates. Attach/permission failures are route-local: follow the browser-automation skill to verify authorized alternatives before login/permission handoff. Never silently reroute actions or assume accounts match. Do not assume a profile name.",
        ]
      : []),
    actions.has("importprofile")
      ? "Use action=importprofile on macOS to copy cookies from an authorized Chrome-family system profile into a fresh managed profile; this may show a Keychain consent prompt."
      : undefined,
    `For Chrome MCP existing-session profiles, omit timeoutMs on act:type, hover, scrollIntoView, drag, select, and fill; that driver rejects per-call timeout overrides for those actions.${evaluateEnabled ? " act:evaluate supports timeoutMs." : ""}`,
    !capabilities.tabBound
      ? usePinnedNode
        ? 'Omit target and node to use the configured browser node. If it is unavailable, report the routing error rather than switching to host. Set target="host" only when you intend to use the Gateway host browser; it bypasses configured node routing.'
        : 'Prefer the host browser; auto-route to a connected browser node only when the host has no usable browser capability. Select another location with target="node" or node=<id|name>; configured node pins also take precedence.'
      : undefined,
    "For multi-step browser work, login checks, stale refs, duplicate tabs, or Google Meet flows, use the bundled browser-automation skill when it is available.",
    !capabilities.tabBound
      ? 'Only create a Browser dashboard when the user asks for a dashboard. Opening the browser sidebar or side panel does not require a widget. For a requested agent-controllable HTTP(S) dashboard, first call tool dashboard with action="widget_put", pluginKind="browser:dashboard", name=<stable widget name>, props={url}, and size="full". Next call tool browser with action="open", dashboard=<that widget name>, and no targetUrl. Then call tool dashboard with action="set_presentation", presentation="expanded". The dashboard tool owns widget authoring and presentation; the browser tool owns page interaction. Use dashboard=<widget name> and omit targetId/profile/route overrides. Administrator dashboards use managed-profile state. Non-admin selectors use an empty isolated context in the configured default local managed profile; supported actions are tabs, focus, navigate, snapshot, screenshot, act, open and close. Session mode is unavailable when a sandbox is required or model selection is locked. Agent and viewer must use the same mode to share page state. Hiding a dashboard preserves its page; resetting a session closes its isolated context. General browser actions retain their configured host/profile access. Call browser with action="close" and dashboard to request stop, or action="open" and dashboard to resume its saved URL. A session:website widget is a lightweight iframe and cannot be controlled through this selector.'
      : undefined,
    'For stable, self-resolving refs across calls, use snapshot with refs="aria" (Playwright aria-ref ids). Default refs="role" are role+name-based.',
    "Repeated compatible snapshots with stable document identity mark newly appeared ref-bearing elements with [new].",
    `navigate returns the loaded page's compact snapshot inline (efficient interactive tier; use action=snapshot for a full snapshot); do not call snapshot after navigate.${capabilities.actKinds.includes("batch") ? " Batch act results that report a cross-document navigation also include fresh page state;" : ""} After a single act that triggers navigation, snapshot before using refs.`,
    "Use snapshot+act for UI automation. Avoid act:wait by default; use only in exceptional cases when no reliable UI state exists.",
    actions.has("text")
      ? "For page prose, use action=text with optional selector and maxChars; it reads the first selector match, else article, main, or body. Use efficient snapshots for controls; they omit most prose."
      : `For page text, use snapshot${evaluateEnabled ? " or a bounded act:evaluate" : ""}; efficient snapshots omit most prose.`,
    actions.has("judge")
      ? "Use action=judge for explicit advisory page-blocker classification with this agent's selected Decision model. Sends up to 6,000 characters of body text to that provider (hosted inference may charge); returns answers, not page text. No automatic fallback or actions. Missing, uncertain or all-low answers do not prove usable content. Requires a text-capable profile; not native Lightpanda judge()."
      : undefined,
    "Use snapshot query to keep lines matching all whitespace-separated tokens, case-insensitively; matching lines retain element refs.",
    actions.has("requests")
      ? "Use requests for the recent network log; filter matches URL/type, limit defaults to 50, and clear=true clears the collected log after reading."
      : undefined,
    actions.has("errors")
      ? "Use errors for page errors; limit defaults to 50, clear=true clears after reading."
      : undefined,
    actions.has("emulate")
      ? "Use emulate with device, colorScheme, timezoneId, or locale; at least one setting is required."
      : undefined,
    actions.has("upload")
      ? "For file chooser uploads, pass the trigger ref with paths in the same upload call when available; use paths-only arming only when a later trigger is intentional. Use inputRef or element to set a file input directly."
      : undefined,
    ...(!capabilities.tabBound
      ? [
          `target selects browser location (sandbox|host|node). Default: ${usePinnedNode ? "configured browser node" : opts?.sandboxBridgeUrl ? "sandbox" : "host"}.`,
          opts?.allowHostControl === false
            ? "Host target blocked by policy."
            : "Host target allowed.",
        ]
      : []),
  ];
  return {
    binding,
    capabilities,
    metadata: {
      label: "Browser",
      name: "browser",
      resultContentSource: "network" as const,
      description: lines.filter(Boolean).join(" "),
      parameters: createBrowserToolSchema(capabilities),
      outputSchema: BrowserToolOutputSchema,
    },
  };
}
