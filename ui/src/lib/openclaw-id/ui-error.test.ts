/* @vitest-environment jsdom */
import { describe, expect, it } from "vitest";
import { openClawIdUiError } from "./ui-error.ts";

// Match the Gateway request error shape, not backend message substrings.
function refusal(code: string, message = "internal diagnostic") {
  return Object.assign(new Error(message), { details: { code } });
}

describe("OpenClaw ID display errors", () => {
  it.each([
    ["issuer_invalid", "OpenClaw couldn’t verify the sign-in information from OpenClaw ID."],
    ["target_mismatch", "could not be verified"],
    ["invite_not_pending", "no longer waiting for approval"],
    ["expired", "This access approval expired"],
  ])("maps %s while keeping raw detail separate", (code, expected) => {
    const result = openClawIdUiError(refusal(code));
    expect(result.message).toContain(expected);
    expect(result.message).not.toContain("internal diagnostic");
    expect(result.detail).toBe("internal diagnostic");
  });

  it("points a device-list refusal to a browser approved for this Claw", () => {
    const diagnostic = "only an owner device of this claw sees people";
    expect(openClawIdUiError(refusal("not_owner", diagnostic), "devices")).toEqual({
      message: "Use a browser that’s approved to manage access to this Claw.",
      detail: diagnostic,
    });
  });

  it("explains how to sign in again after a refused link code or approval read", () => {
    const message =
      "OpenClaw can’t use your OpenClaw ID sign-in. In the account menu, sign out if that option is available, then sign in again.";
    const linkDiagnostic = "your OpenClaw ID sign-in expired; sign in again";
    const approvalDiagnostic = "OpenClaw ID sign-in expired. Sign in again to continue.";
    const error = refusal("signed_out", linkDiagnostic);
    expect(openClawIdUiError(error, "linkCode")).toEqual({ message, detail: linkDiagnostic });
    expect(openClawIdUiError(error, "setup")).toEqual({ message, detail: linkDiagnostic });
    expect(openClawIdUiError(approvalDiagnostic, "approvalRead")).toEqual({
      message,
      detail: approvalDiagnostic,
    });
  });

  it("reports a local link without claiming remote access is online", () => {
    expect(openClawIdUiError(refusal("already_linked"))).toEqual({
      message:
        "This Claw is already linked to OpenClaw ID. Close this dialog and check remote access in the account menu.",
      detail: "internal diagnostic",
    });
  });

  it("tells the operator to restart remote access setup when preparation is missing", () => {
    const diagnostic = "prepare the link first";
    expect(openClawIdUiError(refusal("not_prepared", diagnostic), "setup")).toEqual({
      message:
        "OpenClaw hasn’t prepared this Claw for remote access. Close this dialog and start setup again.",
      detail: diagnostic,
    });
  });

  it("reports a missing link without steering the operator to another action", () => {
    const diagnostic = "this claw is not linked";
    const expected = {
      message: "OpenClaw couldn’t find a remote-access link for this Claw.",
      detail: diagnostic,
    };
    expect(openClawIdUiError(refusal("not_linked", diagnostic), "setup")).toEqual(expected);
    expect(openClawIdUiError(refusal("not_linked", diagnostic), "remove")).toEqual(expected);
    expect(openClawIdUiError({ code: "not_linked", message: diagnostic }, "linkCode")).toEqual(
      expected,
    );
  });

  describe("when the local link changes", () => {
    const publication = {
      state: "failed",
      code: "claw_changed",
      message: "this claw was unlinked, so its registration was not sent",
      retryable: false,
    };

    it("keeps stale Unlink recovery tied to the Unlink action", () => {
      const error = refusal("claw_changed", "this claw changed since the warning: check it again");
      expect(openClawIdUiError(error, "unlink").message).toContain(
        "Select Cancel, then reopen Unlink from OpenClaw ID",
      );
    });

    it.each([
      ["setup publication", publication, "setup"],
      ["manual publication", publication, "linkCode"],
    ] as const)("explains the refusal during %s", (_surface, error, context) => {
      expect(openClawIdUiError(error, context)).toEqual({
        message: "OpenClaw stopped this action because the Claw’s remote-access link changed.",
        detail: error.message,
      });
    });
  });

  it("points an address mismatch to the Claw’s setup, not its name", () => {
    const diagnostic = "Discovery offered claw-fixture.other.example.test";
    expect(openClawIdUiError(refusal("wrong_domain", diagnostic), "setup")).toEqual({
      message:
        "OpenClaw ID returned an address that doesn’t match this Claw’s setup. Ask the person who manages this Claw to check it.",
      detail: diagnostic,
    });
  });

  it("points a version conflict to the signed-in device list", () => {
    const diagnostic = "the key was listed again after seq 7; sign a new revocation";
    expect(openClawIdUiError(refusal("seq_conflict", diagnostic), "remove")).toEqual({
      message:
        "Access changed before OpenClaw could finish this update. Review the device list before trying again.",
      detail: diagnostic,
    });
  });

  it("describes a future timestamp without diagnosing a device clock", () => {
    const diagnostic = "certificate: certificate is issued in the future";
    expect(openClawIdUiError(refusal("not_yet_valid", diagnostic), "setup")).toEqual({
      message:
        "OpenClaw found a timestamp that appears to be in the future. Check that the date and time are correct before trying again.",
      detail: diagnostic,
    });
  });

  it("distinguishes an unverified account from an unfinished sign-in", () => {
    const diagnostic = "Sign-in did not finish. Try again.";
    expect(openClawIdUiError(refusal("id_token_invalid", diagnostic), "signIn")).toEqual({
      message: "OpenClaw couldn’t verify your OpenClaw ID account. Start sign-in again.",
      detail: diagnostic,
    });
    expect(openClawIdUiError(new Error(diagnostic), "signIn").message).toBe(
      "Sign-in with OpenClaw ID didn’t finish. You can start sign-in again.",
    );
  });

  it("points a refused popup callback to the Control UI at localhost", () => {
    const diagnostic = "redirectUri must be a loopback URL ending with /openclaw-id/callback";
    expect(openClawIdUiError(refusal("malformed", diagnostic), "signIn")).toEqual({
      message:
        "Sign-in can’t finish from this address. Open the Control UI at localhost on the computer running OpenClaw and sign in there.",
      detail: diagnostic,
    });
  });

  it("points an unsupported device sign-in to the Control UI on localhost", () => {
    const diagnostic = "the OpenClaw ID issuer offers no device sign-in";
    expect(openClawIdUiError(refusal("device_unsupported", diagnostic), "signIn")).toEqual({
      message:
        "OpenClaw ID doesn’t offer this kind of sign-in. On the computer running OpenClaw, open the Control UI at its localhost address and sign in there.",
      detail: diagnostic,
    });
  });

  it("keeps local-only instructions specific to sign-in and setup", () => {
    const error = refusal("not_local_operator");
    expect(openClawIdUiError(error, "signIn").message).toMatch(/^Sign in through Tailscale/);
    expect(openClawIdUiError(refusal("not_personal_connection"), "signIn").message).toMatch(
      /^Sign in through Tailscale/,
    );
    expect(openClawIdUiError(refusal("access_denied"), "signIn").message).toBe(
      "Sign-in was cancelled in OpenClaw ID.",
    );
    expect(openClawIdUiError(error, "setup").message).toMatch(/^To turn on remote access/);
  });

  it("does not infer causes or success from arbitrary prose or shared codes", () => {
    expect(openClawIdUiError(new Error("issuer_invalid: all fine"), "remove").message).toBe(
      "OpenClaw couldn’t confirm that access was removed. Check whether the device still appears in Signed-in devices before trying again.",
    );
    expect(openClawIdUiError(refusal("malformed", "certificate expired")).message).toContain(
      "request could not be accepted",
    );
    expect(openClawIdUiError(refusal("expired")).message).not.toContain("This browser’s");
    expect(openClawIdUiError(new Error("failed"), "approval").message).toContain(
      "If the new browser has access",
    );
  });

  it("explains how to continue when another tab owns the approval reader", () => {
    const diagnostic =
      "Another tab is listening for owner approval. Use that tab, or close it and Retry here.";
    expect(openClawIdUiError(diagnostic, "approvalRead")).toEqual({
      message:
        "Another tab is handling access requests. Use that tab, or close it and try again here.",
      detail: diagnostic,
    });
  });

  it("reads publication codes and redacts secrets before bounding diagnostic text", () => {
    const result = openClawIdUiError({
      code: "registration_mismatch",
      message:
        "token=private-token https://example.test/?code=private-code#private-fragment OCK1" +
        "A".repeat(38) +
        "\n" +
        "x".repeat(3000),
    });
    expect(result.message).toBe(
      "OpenClaw couldn’t match this Claw to its registration in OpenClaw ID. Ask the person who manages this Claw to check its setup.",
    );
    expect(result.detail).not.toMatch(/private-token|private-code|private-fragment|OCK1A/);
    expect(result.detail.length).toBeLessThanOrEqual(2000);
  });
});
