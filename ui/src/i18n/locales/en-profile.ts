import type { TranslationMap } from "../lib/types.ts";
import { en } from "./en.ts";

const identity = en.profilePage.identity;

const enProfile = {
  connection: {
    scopeUpgrade: {
      guidance: "Ask an admin to approve this browser in Devices.",
      roleGuidance: "Only admins can manage access. Ask an admin for access.",
      request: "Request admin",
      requesting: "Requesting admin access…",
      requestingAction: "Requesting…",
      pending:
        "Ask an admin to approve this browser in Devices or run {command} on the Gateway. Retry checks the same request. Cancel stops waiting.",
      retry: "Retry",
      cancel: "Cancel",
      rejected: "The admin access request wasn’t approved. Select Retry to request access again.",
      expired: "The admin access request expired. Select Retry to request access again.",
      error: "Couldn’t request admin access. Try again. {error}",
    },
  },
  profilePage: {
    discord: {
      title: "Discord account",
      description:
        "Connect your Discord identity to this profile. Your existing permissions and channel access rules still apply.",
      unavailable: "Discord account linking isn’t configured. Ask an admin to enable it.",
      noGatewayAccount:
        "An admin needs to set up a Discord account on this Gateway before you can link yours.",
      gatewayAccount: "Discord account",
      connect: "Connect Discord",
      connectShort: "Connect",
      disconnect: "Disconnect",
      verified: "Verified",
      roleAllowsDms: "DMs allowed by role",
      noRoleDms: "Role doesn’t grant DMs",
      notConnected: "Not connected",
      waiting: "Waiting for Discord…",
      continue: "Continue in Discord",
      reconnect: "Reconnect to manage your Discord account.",
      startFailed: "Couldn’t start Discord sign-in. Try again.",
      incomplete: "Couldn’t complete Discord sign-in. Try again.",
    },
    channelAccounts: {
      title: "Channel accounts",
      description:
        "Link a chat account you use with this Gateway's bot. Messages from a linked account act with your permissions; if your role includes admin access, the account gets channel-owner authority.",
      none: "No channel accounts are set up",
      linked: "Linked",
      notConnected: "Not connected",
      connect: "Connect",
      connectLabel: "Connect {channel}",
      remove: "Remove",
      removeLabel: "Remove {channel} link",
      sendCode:
        "Send this to the bot in a direct message before {expires}. Don’t share it; anyone who sends it links their account to your profile.",
      codeFailed: "Couldn’t create a link code. Try again.",
      reconnect: "Reconnect to manage your channel accounts.",
    },
    openclawId: {
      title: "OpenClaw ID",
      notLinked: "Not linked",
      notLinkedHelp:
        "Link connects your OpenClaw ID when it uses the same verified email as this sign-in. Otherwise an owner invites it to your profile.",
      unavailable: "Link over a personal sign-in, such as Tailscale",
      loadFailed: "Couldn’t load your OpenClaw ID link.",
      link: "Link OpenClaw ID",
      linkShort: "Link",
      unlink: "Unlink",
      ownerOf: "{email} · Owner of {claw}",
      linkedElsewhere:
        "This OpenClaw ID is already linked to another profile. Unlink it from that profile first. If both profiles belong to you, an admin can merge them instead.",
      approvalRequired:
        "You can link this OpenClaw ID yourself only if its verified email matches the email you signed in with. Otherwise, ask a Claw owner to invite it to your profile and approve your request in People.",
      profileLinked:
        "This profile already has an OpenClaw ID. To link another, use Unlink in Settings → Profile to remove this profile’s existing OpenClaw ID links.",
      failed: "Couldn’t update the OpenClaw ID link. Try again.",
    },
    access: {
      title: "Your access",
      admin: "You have admin access.",
      write: "You have permission to send messages and make changes.",
      read: "You can view settings and activity.",
      sessionWrite: "You have permission to work in your own sessions.",
      sessionRead: "You have permission to view your own sessions.",
      limited: "Your access is limited.",
      limits: "Sessions, browsers, and tools may have additional restrictions.",
      help: "Missing something you need?",
      nextStep: "Ask your admin to review your access. Reconnect after they make changes.",
      reconnect: "Reconnect",
      adminRequest: "Admin access",
      adminRequestHint:
        "Request admin access for this browser. An admin must approve this device separately.",
      connecting: "Connecting… Your access will appear when the connection is ready.",
      details: "Show details",
      description:
        "These permissions were granted when you connected. A role can limit them, but does not grant extra permissions.",
      scopes: "Granted scopes",
      unknown: "Couldn’t confirm your access. Reconnect to try again.",
      none: "This connection has no permissions.",
    },
    identity: {
      title: identity.title,
      menuLabel: identity.menuLabel,
      menuButtonLabel: identity.menuButtonLabel,
      description: identity.description,
      loading: "Loading your identity…",
      profileUnavailable: "Couldn’t load your profile. Try again.",
      unidentified:
        "This connection has no personal profile; sign in through Cloudflare Access, Tailscale Serve, or a trusted proxy to set a name and avatar.",
      writeRequired: "You need permission to edit your profile. Ask an admin for access.",
      avatar: identity.avatar,
      avatarDescription: "PNG, JPEG, or WebP. Images are resized to 256 × 256 or smaller.",
      avatarLimits: "PNG, JPEG, or WebP.",
      chooseAvatar: identity.chooseAvatar,
      processingAvatar: "Processing…",
      displayName: identity.displayName,
      displayNameDescription: "Shown to other people using OpenClaw.",
      linkedEmails: identity.linkedEmails,
      linkedEmailsDescription:
        "Used for sign-in and profile linking. Commit credit can use a different address.",
      ssoEmail: "SSO email",
      attribution: identity.attribution,
      githubAccount: "GitHub sign-in",
      githubAccountDescription:
        "Verified sign-in identity, not permission to publish. Manage publishing access separately.",
      githubVerified: "Verified",
      githubUnavailable: "Unavailable",
      githubSetup: "Sign in with GitHub through Cloudflare Access or Tailscale Serve to verify it.",
      githubUnavailableDescription:
        "No single verified GitHub sign-in account is available to display.",
      ownerGithubDescription:
        "GitHub-backed sign-in through Cloudflare Access or Tailscale Serve provides this identity.",
      gitCoauthor: "Git co-author credit",
      gitCoauthorShort:
        "Adds the GitHub identity selected for the publishing host to public commit history.",
      gitCoauthorDescription:
        "When available, adds this profile’s organization-provided details, public GitHub noreply address or verified enterprise email address to shared-session commits. The email address is visible in commit history. Turning it off affects future commits only.",
      gitCoauthorChanged: "Credit details changed. Review them and enable credit again.",
      gitCoauthorOrganization:
        "Adds the name and email supplied by your organization to public commit history.",
      gitCoauthorGithub:
        "Adds your verified GitHub identity to commits using its public noreply address.",
      gitCoauthorConfigure:
        "Ask your administrator to supply co-author details through your sign-in proxy, or use supported GitHub sign-in.",
      ownerGitCoauthorDescription:
        "Requires GitHub-backed sign-in through Cloudflare Access or Tailscale Serve.",
      prAttribution: "Add OpenClaw attribution to pull requests",
      prAttributionShort: "Appends this link to new pull requests:",
      prAttributionDescription:
        "Appends this link to new pull requests. Off by default and separate from Git co-author credit. Does not add work-session links.",
      prAttributionLink: "🦞 Made with OpenClaw",
      avatarErrors: {
        busy: "Your profile is busy. Wait for it to finish, then choose the image again.",
        invalid: "Couldn’t process that image. Try another image.",
        sourceTooLarge: "Choose an image that is 10 MB or smaller.",
        tooLarge: "The image is over 512 KB after processing. Choose another image.",
      },
    },
  },
} satisfies TranslationMap;

export const registerProfileEnglish = Object.assign(
  () => {
    Object.assign(en.connection, enProfile.connection);
    Object.assign(en.profilePage, {
      discord: enProfile.profilePage.discord,
      channelAccounts: enProfile.profilePage.channelAccounts,
      openclawId: enProfile.profilePage.openclawId,
    });
    en.profilePage.access = enProfile.profilePage.access;
    Object.assign(en.profilePage.identity, enProfile.profilePage.identity);
  },
  { catalog: enProfile },
);
