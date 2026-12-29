import type { TranslationMap } from "../lib/types.ts";
import { en } from "./en.ts";

const enOpenClawIdDialogs = {
  openclawId: {
    remoteRequiresHttps:
      "Remote access needs a secure (https) Discovery address. Check gateway.openclawId.discoveryUrl.",
    remoteBindingChanged:
      "The claw no longer matches the setup you approved. Check the address and start again.",
    remoteWorkUnconfirmed:
      "Reconnect the affected workers and stop running processes, or move or retire their placements. Then start the upgrade again.",
    remoteInventoryUnavailable:
      "The list of automations changed or couldn’t be loaded. Check Automations and try again.",
    remoteGatewayKeyUnavailable: "Restore the original Gateway key before upgrading remote access.",
    remoteUpgradeSign: "Sign in to continue",
    remoteInviteAll: "Select all",
    remoteGrant:
      "Invite selected members back with these roles. You’ll still approve their browsers.",
    remoteNoGrant: "Members will need a new invitation.",
    remoteGrantSummary: "Invite back: {members}",
    remoteSteps: "Step {step} of 4",
    remoteConfirmUpgrade: "Confirm and switch",
    remoteOwnerDevice: "Owner device",
    remoteNode: "Node",
    remoteWaiting: "Waiting",
    remoteJoined: "Joined",
    remotePaired: "Paired",
    remoteInvited: "Invited",
    remoteNotInvited: "Not invited",
    remoteReconnected: "Reconnected",
    remoteLiveError: "Couldn’t refresh the list. Check your connection and try again.",
    remoteChanges: "Upgrade remote access",
    remoteKeep:
      "Keep this address and upgrade its security. When you switch, remote sessions end, old invitations and kits stop working, and devices must reconnect. Local access stays available.",
    remoteNew: "Choose an address and save a recovery kit so you can connect from other devices.",
    remoteSign: "Sign in to confirm your account.",
    remoteKitLoading: "Getting this browser ready…",
    remoteKitInsecure:
      "Open this page over HTTPS, or on the computer that runs this claw, to make a recovery kit.",
    remoteKitBrowser:
      "This browser is too old to make a recovery kit. Update it, or use another browser.",
    remoteKitModule:
      "Couldn’t load what this browser needs to make a recovery kit. Reload the page and try again.",
    remoteOwnerTitle: "Use {account} for this claw?",
    remoteOwnerTitleUnnamed: "Use this OpenClaw ID for this claw?",
    remoteOwnerDifferent: "You’re signed in here with a different email, {email}.",
    remoteOwnerUnverified: "This account’s email isn’t verified.",
    remoteOwnerNoEmail: "This account has no email to compare with your sign-in here.",
    remoteOwnerNoSignInEmail: "Your sign-in here has no email to compare.",
    remoteOwnerBody: "The account you choose will own this claw’s remote access.",
    remoteOwnerConfirm: "Use this account",
    remoteOwnerOther: "Use another account",
    remoteAccountElsewhere:
      "This OpenClaw ID belongs to someone else on this Gateway. Sign in with yours.",
    remoteAccountLinked:
      "Your profile already uses a different OpenClaw ID. Sign in with that one.",
    remoteOwnerNotLinked:
      "Your devices will appear as the shared owner here, not as you, because OpenClaw couldn’t match this OpenClaw ID to your profile. Remote access still works.",
    remoteResumeAccount:
      "A different OpenClaw ID started this setup. Sign in with that one to finish.",
    remoteUpgradeAccount: "This OpenClaw ID doesn’t own this claw. Sign in with the one that does.",
    remoteUpgradeProfile:
      "This OpenClaw ID doesn’t match your profile here. Upgrade on the computer that runs this claw instead.",
    remoteProfilesChanged:
      "A profile on this Gateway changed during setup, so nothing was saved. Start again and save the new recovery kit.",
    remoteAddress: "Your address",
    remoteCheck: "Check name",
    remoteKit: "Save your recovery kit",
    remoteUpgradeSafe:
      "You’ll need this kit if you lose access to your devices. Keep it private and somewhere safe. It replaces your old kit when you switch.",
    remoteUpgradeKit: "Save your new recovery kit",
    remoteFinal: "Switching ends remote sessions and can’t be undone.",
    remoteMembersChanged: "The member list changed. Review who to invite back.",
    remoteDuring:
      "If this was interrupted, we’re checking whether it finished. Local access keeps working; there’s no need to unlink or start over.",
    remoteCopy: "Copy address",
    remoteCancelPending:
      "Closing this dialog won’t cancel setup. Sign in again with the same account to cancel, or reload the page to disconnect.",
    remoteCancelRefused:
      "Setup couldn’t be canceled. Cancel setup in the original tab, or close that tab and sign in here with the owner account.",
    remoteCancelSignIn: "Sign in to cancel",
    remoteCancelled: "Setup canceled. The new kit never became active.",
    remoteClearTitle: "Dismiss the reconnect list?",
    remoteClearBody:
      "Some devices, members, nodes or automations still need attention. You won’t be able to reopen this list.",
    remoteReturn: "Return from the account menu → Reconnect people.",
    remoteUpgraded: "Remote access upgraded",
    remoteSafe: "Keep this kit private. You’ll need it if you lose access to your devices.",
    remoteConfirm: "Confirm your address",
    remoteCompare:
      "Compare the address and recovery kit ID with the ones shown with your recovery code on the previous step, or in the kit file you saved. If either differs, cancel.",
    remoteMatch: "Both match",
    remoteSwitch: "Switch remote access",
    remoteFinish: "Finish setup",
    remoteExpired: "Your sign-in expired",
    remoteExpiredBody:
      "Your sign-in expired before you confirmed. Sign in again to continue. Keep the kit you saved; nothing has changed yet.",
    remoteExpiredAccount: "Sign in with the same OpenClaw ID account you started with.",
    remoteSignInAgain: "Sign in again",
    remotePreparing: "Preparing remote access…",
    remoteConfirmed: "Address confirmed. Starting the switch…",
    remoteSwitching: "Switching remote access…",
    remoteRetiring: "Disconnecting old devices…",
    remoteDone: "Remote access is ready",
    remoteRetry: "The upgrade didn't finish; your claw is still on the old protocol. Try again.",
    remoteAgain: "Start again",
    remoteError: "Setup couldn’t finish. Check your connection and sign in again.",
    remoteDiscoveryUnsupported:
      "Discovery doesn’t support OpenClaw ID v2 yet. Ask the Discovery operator to turn it on, then try again.",
    remoteDiscoveryRefused: "Discovery didn’t accept this setup. Sign in again and retry.",
    remoteUnknown: "Couldn’t check progress. Refresh to check again.",
    remoteDeviceHelp:
      "Your address hasn’t changed. Open it on each remote device, sign in, then compare codes and approve the request here.",
    remoteKitHelp: "To approve people, the claw’s owner connects with their recovery kit.",
    remoteOpenAddress: "Open your address",
    remoteInvite: "Invite again",
    remotePair: "Pair again",
    remoteUnassigned: "Unassigned",
    remoteAssignLater:
      "For members without an eligible role, choose a role when you invite them after the switch.",
    remoteChooseRole: "Choose role",
    remoteRoleFor: "Role for {name}",
    remoteRole: "This role isn’t available. Review roles in Access.",
    remoteInviteError: "Couldn’t create the invitation. Check Access before trying again.",
    remoteShare: "Send this private link to the member.",
    remoteRun: "Run this command on the node.",
    remoteReview: "Review in Access",
    remoteJoinPending: "Review the requests below in Access. Compare codes before approving.",
    remoteDismiss: "Dismiss list",
    remoteLater: "Finish later",
    remoteFailed: "Remote access needs attention",
    remoteNotReady:
      "Your address is saved, but remote access isn’t ready yet. Refresh to check again.",
    remoteDismissError: "Couldn’t dismiss this list. Try again or close it for later.",
    remotePending: "Your kit is saved. Sign in again to finish setting up this address.",
    remotePaused: "Automations to pause",

    enrollmentEmpty:
      "No device is waiting for approval. Once the new device shows a code, refresh to check again.",
    enrollmentChanged: "That request has changed. Close this to see what’s waiting now.",
    enrollmentClock:
      "This request looks expired on this device. Check that its date and time are right, then refresh.",
    enrollmentScope: "Owner access",
    enrollmentMemberScope: "Member access · {account}",
    enrollmentMemberCompare:
      "Check the account and compare the code with the new device before approving.",
    enrollmentCompare: "Only approve a device you’re setting up. Never share this code.",
    enrollmentConfirm: "Both devices show the same code.",
    enrollmentApprove: "Approve device",
    enrollmentDeny: "Deny device",
    enrollmentWaitingForDevice:
      "Approved here. Waiting for the new device to confirm the same code…",
    enrollmentApproveAgain:
      "Your approval expired, but this request is still open. Compare the codes and approve it again.",
    enrollmentDenied: "Device request denied.",
    enrollmentApproved: "Device approved. Continue on the new device.",
    enrollmentReadError: "Couldn’t check for a device. Refresh to try again.",
    enrollmentApprovalError: "Couldn’t confirm approval. Check the new device before trying again.",
    resetLoading: "Checking remote access…",
    resetImpact:
      "All OpenClaw ID devices, including yours, will lose access. Memberships, recovery kits, invites, pending approvals, nodes and OpenClaw ID sessions will no longer be valid.",
    resetWork:
      "Scheduled work that relies on those permissions will stop. Your claw keeps its address, data and local access.",
    resetMembers: "Members",
    resetOwnerDevices: "Owner devices",
    resetMemberDevices: "Member devices",
    resetNodes: "Nodes",
    resetInvites: "Open invites",
    resetApprovals: "Pending approvals",
    resetSuspended: "Schedules stopped",
    resetRetained: "Schedules kept",
    resetUnknown: "unknown",
    resetConfirm: "I understand that everyone will need to set up remote access again.",
    resetStart: "Start reset",
    resetCancel: "Cancel reset",
    resetWaiting: "Waiting for the owner",
    resetInstructions:
      "On another device, sign in with the owner’s OpenClaw ID. Scan the QR code or open this address, enter the code and save the new recovery kit there. Then approve the reset.",
    resetQr: "Open the approval page on another device",
    resetCopyUrl: "Copy address",
    resetExpires: "Code expires at {time}",
    resetKeys: "Preparing the reset for approval…",
    resetPlanned: "Approve the reset on the other device.",
    resetApproved: "Reset approved. Waiting for the Gateway…",
    resetApplying: "Applying the reset…",
    resetPending: "Reset complete locally, publication pending",
    resetClosed:
      "Remote access stays closed until publication is confirmed. You can close this window and check back later.",
    resetDone: "Remote access reset",
    resetEnroll:
      "Set up a device again with your new recovery kit. Then invite members and approve devices and nodes again.",
    automationRecreate: "Recreate this automation",
    automationsRetryVerification: "Retry automation verification",
    automationUnverified: "Couldn’t verify this automation. Retry to check it again.",
    automationAdminRequired:
      "Sign in with the original profile and administrator access to restore this automation.",
    automationsRestoreEligible: "Restore eligible automations",
    automationWasOn: "Previously on",
    automationWasOff: "Previously off",
    automationsRestore: "Turn all back on",
    automationsConfirm: "Restore your automations?",
    automationsExplain:
      "Only automations that were on before the reset will run again. Those that were off will stay off.",
    automationsResult: "Turned on: {enabled}. Kept off: {disabled}. Skipped: {skipped}.",
    automationsSkipped: {
      changed: "Changed since you reviewed it. Review it again.",
      running: "Still running. Try again when it finishes.",
      unavailable: "No longer available to you.",
      "approval-required": "Needs separate approval.",
    },
    automationsLoadError: "Couldn’t check which automations the reset paused.",
    automationsRestoreError:
      "Couldn’t confirm the result. Review the remaining automations before trying again.",
    resetExpired: "The reset request expired.",
    resetCancelled: "The reset was cancelled.",
    resetFailed: "The reset failed.",
    resetError: "Couldn’t confirm the reset status. Check again before starting another reset.",
    resetNew: "Review another reset",
    resetCheck: "Check status",
    approvalWaiting: "Waiting for the other device’s verification number…",
    approvalCompare:
      "Compare the verification number on both screens. Approve only a device you are setting up, and only if the numbers match. Never read the number to anyone.",
    approvalRunsTools:
      "{device} will also be able to run tools for {claw}: {surface}. Its own permissions still apply.",
    approvalNoTools: "no commands yet",
    approveNewDeviceFor: "Approve a new device for {claw}",
    yourClaw: "your claw",
    runsTools: "Runs tools",
    revokeNode: "Its node goes too: {device} stops running tools for your claw.",
    approvalDeny: "They do not match",
    approvalMemberRequest: "They are asking to add a browser to their access.",
    approvalMemberApprove: "Approve browser",
    approvalMemberDeny: "Deny request",
    approvalMemberCompare:
      "Approve only if {member} reads you the code over a channel you trust. If you were not expecting this, deny.",
    approvalDenyUnconfirmed:
      "Could not confirm that the request was denied. Check its status before trying again.",
    approvalMemberUncertain:
      "Couldn’t confirm access for the requested browser. Check {member}’s devices in Access. If that browser is listed, use Remove device before the member starts a new request.",
    approvalMemberDevices: "Member devices in Access",
    approvalMemberCode: "Enter the code the member reads to you",
    approvalReportedLocation: "Location reported by OpenClaw ID: {location}",
    approvalApprove: "The numbers match",
    approvalEmpty:
      "No new devices are waiting for approval. Start “Approve from another device” on the new device.",
    approvalRequiresKey: "Use your recovery kit or another approved owner device",
    yourDevicesBody: "Browsers and Macs that can manage this claw as you.",
    deviceLocal: "On this computer",
    deviceRemote: "Remote access",
    approvedByKit: "Approved with the recovery kit",
    approvedByDevice: "Approved by {device}",
    approvedByRemoved: "Approved by a device that was removed",
    revoke: "Remove access",
    revokeConfirm: "Remove access for {device}",
    revokeOne:
      "{device} disconnects now. To use it again, approve it from another device or use your recovery kit.",
    revokeCascade:
      "{device} loses access now, and so do the devices it approved: {devices}. To restore access, approve them from another device or use your recovery kit.",
    recoveryKitLine:
      "Keep your recovery kit safe. You need it if you lose access to all your devices.",
    signedInLinkCode: "Signed in as {account}.",
    welcomeTitle: "Welcome to {name}.",
    welcomeTitlePlain: "Welcome.",
    welcomeInvitedBy: "{inviter} invited you.",
    welcomeAccount: "You are signed in as {account}.",
    welcomeAskName: "What should people here call you?",
    welcomeName: "Your name",
    welcomeSkip: "Skip for now",
    welcomeNameFailed:
      "OpenClaw couldn’t confirm that it saved your name. Select Continue to try again, or choose Skip for now.",
    welcomeAskPhoto: "Nice to meet you, {name}. Want to add a photo?",
    welcomePhoto: "Upload photo",
    welcomePhotoSkip: "Not now",
    welcomePhotoFailed:
      "OpenClaw couldn’t confirm that it saved your photo. Choose Upload photo to try again, or select Not now.",
    welcomePhotoInvalid:
      "OpenClaw couldn’t prepare that photo. Choose a different PNG, JPEG, or WebP image.",
    welcomePhotoSourceTooLarge: "Choose an image that is 10 MB or smaller.",
    welcomePhotoTooLarge: "That image is still too large after resizing. Choose a simpler image.",
    welcomeDone: "People here see you as {name}. You can change this in Profile.",
    dialogTitle: "Turn on remote access",
    dialogDescription: "Open this claw from your other devices.",
    enrollmentCode: "Link code",
    enrollmentCodeHint: "Paste the code from the Add a claw page.",
    getLinkCode: "Get a link code",
    clawName: "Claw name",
    clawNameHint:
      "Use lowercase letters, numbers, and single hyphens. Start with a letter and end with a letter or number.",
    nameAvailable: "Available: https://{host}",
    nameTaken: "https://{host} is taken. Choose another name.",
    continue: "Continue",
    ownerKeyTitle: "Protect your access",
    kitTitle: "Save your recovery kit",
    kitBody:
      "Save this kit somewhere safe. You need it to recover this claw if you lose your devices. It appears only once.",
    kitOwnerFingerprint: "Recovery kit ID",
    kitClaw: "First claw",
    kitCreated: "Created",
    kitWarning:
      "Anyone with this kit can control the claws it protects. Never share it or read it to anyone.",
    downloadKit: "Download as text file",
    printKit: "Print or save as PDF",
    kitAccount: "Account",
    kitAccountFallback: "OpenClaw recovery kit · {name}",
    kitRecoveryCode: "Recovery code",
    kitShowCode: "Show",
    kitHideCode: "Hide",
    kitPasswordManagerHint: "Your password manager can save this kit.",
    kitOtherPasswordManagers: "Other ways to save your kit are below.",
    kitOnePasswordNotes:
      "Claw address: {url}\nRecovery kit ID: {id}\nTo restore access, choose Set up this browser on the Claws site, then use your recovery kit. Paste the saved password as the recovery code.",
    kitActionUnavailable:
      "Couldn’t save the recovery kit that way. Choose another option, such as Download as text file.",
    kitSaved: "I've saved my recovery kit somewhere safe",
    thisBrowser: "This browser",
    linkingTitle: "Turning on remote access for {name}",
    step_sign: "Securing {name}",
    step_pin: "Setting up your access",
    step_reserve: "Setting up {host}",
    step_relay: "Connecting {name}",
    stepRelayOffline:
      "OpenClaw hasn’t confirmed that remote access is connected. This dialog will keep checking while it’s open.",
    stepProfileNotLinked: "Your OpenClaw ID isn't linked to your profile yet.",
    stepProfileLinkSteps:
      "Your OpenClaw ID isn’t linked to your profile. Automatic linking requires a verified OpenClaw ID email that matches your current sign-in. Ask a Claw owner to open Remote access in an approved browser. Under Invite someone, have them enter your OpenClaw ID email and select your profile under Existing person on this claw. Have them set Role to your current role and choose Create invite link. If prompted, have them choose Confirm administrator invite. Ask the owner to send you the invite link privately. Open the link and sign in with this OpenClaw ID. Ask the Claw owner to choose Approve under People.",
    profileLinkSignIn:
      "OpenClaw can’t use your previous sign-in to link this profile. Choose Link your profile to sign in again.",
    linkProfile: "Link your profile",
    doneBody: "Your claw address is https://{host}. Keep your recovery kit safe.",
    publicationPending: "Setup is still in progress.",
    doneNeedsLinkCode:
      "A link code is needed to finish setup. Ask the person who manages this claw to complete registration.",
    done: "Done",
    setupRetrying: "This claw will keep trying to finish remote access setup.",
    publicationStopped:
      "OpenClaw couldn’t publish this Claw’s address. Check the remote access settings on the computer running OpenClaw.",
    securityDetails: "Security details",
    moveKeysBody:
      "This computer gets new keys for {host}. Signed-in devices, people, nodes and invites stay. Connected devices disconnect for a moment and reconnect by themselves.",
    moveKeysKit: "Recovery code",
    moveKeysKitHint: "The code from your recovery kit. It stays in this browser.",
    moveKeysCheck: "Check",
    moveKeysConfirm: "Confirm the new keys",
    moveKeysRoot: "Owner key",
    moveKeysRootMatches: "matches your recovery kit",
    moveKeysEndpoint: "Endpoint key",
    moveKeysGateway: "Gateway key",
    moveKeysBinding: "Binding",
    moveKeysMove: "Move to new keys",
    moveKeysWrongKit:
      "This recovery kit is for another claw (owner key {fp}). Use the kit made for {host}.",
    moveKeysUnverifiable:
      "The keys OpenClaw ID lists for this claw don't match your recovery kit, so nothing was signed. Ask OpenClaw ID support for help.",
    moveKeysUnavailable:
      "OpenClaw couldn’t verify the keys for this Claw. Select Check to try again.",
    moveKeysBadKit:
      "OpenClaw couldn’t read that recovery code. Paste the full code from your recovery kit and select Check.",
    moveKeysDone: "This claw now uses new keys.",
    moveKeysFollowUpFailed:
      "OpenClaw couldn’t restart remote access with the new keys. Run {command} on the computer running OpenClaw. Don’t move to new keys again.",
    unlinkTitle: "Unlink {host} from OpenClaw ID?",
    unlinkLoading: "Checking who has access…",
    unlinkLosesAccess:
      "{people} and {devices} lose access now. Every member is removed; linking again starts with no one.",
    unlinkPeopleOne: "1 person",
    unlinkPeopleMany: "{count} people",
    unlinkDevicesOne: "1 device",
    unlinkDevicesMany: "{count} devices",
    unlinkAddressStops: "https://{host} stops working at once.",
    unlinkNameRetired:
      "The name “{name}” can never be used again, by any account, including yours.",
    unlinkLocalStays:
      "Conversations and everything else on this computer stay. You can link it again later as a new claw.",
    unlinkConfirm: "Unlink",
    unlinkDone: "{host} is unlinked from OpenClaw ID.",
    unlinkLocalOnly: "OpenClaw ID never registered this claw, so it had no address to retire.",
    unlinkPending:
      "OpenClaw ID hasn’t confirmed the unlink. This computer retries automatically while OpenClaw ID is enabled.",
    unlinkRefused:
      "OpenClaw ID refused to retire the address. It may still be listed, but this computer no longer accepts connections through it.",
    unlinkFollowUpFailed:
      "The claw is unlinked. Restart the Gateway to finish closing remote sessions.",
    regenExpiry: "End this device's owner access after (days)",
    regenExpiryHint: "Leave empty for no expiry.",
    deviceSignInTitle: "Sign in with OpenClaw ID",
    deviceSignInBody: "Open OpenClaw ID, sign in, and confirm this code:",
    deviceSignInOpen: "Open OpenClaw ID",
    deviceSignInWaiting: "Waiting for you to confirm…",
  },
} satisfies TranslationMap;

export const registerOpenClawIdDialogsEnglish = Object.assign(
  () => Object.assign(en.openclawId, enOpenClawIdDialogs.openclawId),
  { catalog: enOpenClawIdDialogs },
);
