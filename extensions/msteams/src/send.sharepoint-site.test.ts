import { afterEach, describe, expect, it, vi } from "vitest";
import { sendMSTeamsMessages } from "./messenger.js";
import { createMockApp, createStoredReference } from "./messenger.test-helpers.js";
import { sendMessageMSTeams } from "./send.js";

const state = vi.hoisted(() => ({ context: vi.fn() }));
vi.mock("./send-context.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("./send-context.js")>()),
  resolveMSTeamsSendContext: state.context,
}));
vi.mock("openclaw/plugin-sdk/outbound-media", async (importOriginal) => ({
  ...(await importOriginal<typeof import("openclaw/plugin-sdk/outbound-media")>()),
  loadOutboundMediaFromUrl: async () => ({
    buffer: Buffer.from("report"),
    contentType: "text/plain",
    fileName: "report.txt",
  }),
}));
vi.mock("openclaw/plugin-sdk/web-media", async (importOriginal) => ({
  ...(await importOriginal<typeof import("openclaw/plugin-sdk/web-media")>()),
  loadWebMedia: async () => ({
    buffer: Buffer.from("report"),
    contentType: "text/plain",
    fileName: "report.txt",
    kind: "file",
  }),
}));

afterEach(() => vi.unstubAllGlobals());

let fixtureId = 0;
function fixture() {
  const id = ++fixtureId;
  const activities: unknown[] = [];
  const app = createMockApp({
    createFn: async (activity) => {
      activities.push(activity);
      return { id: "sent" };
    },
  });
  const teamLookup = vi.fn(async () => ({ aadGroupId: "group-a" }));
  const regionalApi = { ...app.api, teams: { getById: teamLookup } };
  app.api.fromServiceUrl = vi.fn(() => regionalApi);
  app.api.teams = {
    getById: vi.fn(async () => {
      throw new Error("wrong region");
    }),
  };
  const ref = createStoredReference({
    serviceUrl: "https://smba.trafficmanager.net/emea/",
    tenantId: `tenant-${id}`,
    teamId: `19:team-${id}@thread.tacv2`,
    conversation: { id: "19:channel-a@thread.tacv2;messageid=123", conversationType: "channel" },
  });
  const tokenProvider = { getAccessToken: vi.fn(async () => "graph-token") };
  const requests: string[] = [];
  let membershipType = "standard";
  let filesFolder: Record<string, unknown> = {
    id: "channel-root",
    parentReference: { driveId: "b!channel-drive" },
  };
  let filesFolderStatus = 200;
  const fetchFn = vi.fn<typeof fetch>(async (input, init) => {
    const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
    requests.push(url);
    expect(new Headers(init?.headers).get("Authorization")).toBe("Bearer graph-token");
    if (url.includes("/filesFolder")) {
      return Response.json(filesFolder, { status: filesFolderStatus });
    }
    if (url.includes("/channels/")) {
      return Response.json({ membershipType });
    }
    if (url.includes("/groups/")) {
      return Response.json({ id: url.includes("group-b") ? "site-b" : "site-a" });
    }
    if (init?.method === "PUT") {
      return Response.json({ id: "item-a" });
    }
    if (url.includes("createLink")) {
      return Response.json({});
    }
    if (url.includes("/items/")) {
      return Response.json({
        eTag: '"file,1"',
        webDavUrl: "https://contoso.sharepoint.com/report.txt",
        name: "report.txt",
      });
    }
    throw new Error(`Unexpected Graph request: ${url}`);
  });
  vi.stubGlobal("fetch", fetchFn);
  return {
    app,
    ref,
    tokenProvider,
    teamLookup,
    activities,
    requests,
    setMembership: (value: string) => {
      membershipType = value;
    },
    setFilesFolder: (value: Record<string, unknown>, status = 200) => {
      filesFolder = value;
      filesFolderStatus = status;
    },
  };
}

type Fixture = ReturnType<typeof fixture>;
async function sendFile(
  lane: string,
  f: Fixture,
  options: { siteId?: string; accountId?: string; assertDirectAdapterHandoff?: () => void } = {},
) {
  const { siteId, accountId = "default", assertDirectAdapterHandoff } = options;
  if (lane === "proactive") {
    state.context.mockResolvedValue({
      app: f.app,
      ref: f.ref,
      accountId,
      conversationId: f.ref.conversation?.id,
      conversationType: "channel",
      tokenProvider: f.tokenProvider,
      sharePointSiteId: siteId,
      replyStyle: "top-level",
      sdkCloudOptions: { cloud: "Public" },
    });
    return sendMessageMSTeams({
      cfg: {},
      to: "conversation:19:channel-a@thread.tacv2",
      text: "report",
      mediaUrl: "/synthetic/report.txt",
      assertDirectAdapterHandoff,
    });
  }
  return sendMSTeamsMessages({
    app: f.app,
    conversationRef: f.ref,
    accountId,
    replyStyle: "top-level",
    tokenProvider: f.tokenProvider,
    sharePointSiteId: siteId,
    messages: [{ mediaUrl: "/synthetic/report.txt" }],
    assertDirectAdapterHandoff,
  });
}

describe.each(["proactive", "reply"])("%s channel file sends", (lane) => {
  it("discovers and caches each team site within its account, using the regional reference", async () => {
    const f = fixture();
    await sendFile(lane, f);
    expect(f.teamLookup).toHaveBeenCalledWith(f.ref.teamId);
    expect(f.requests).toContain("https://graph.microsoft.com/v1.0/groups/group-a/sites/root");
    expect(f.requests.some((url) => url.includes("/sites/site-a/drive/root:"))).toBe(true);
    expect(f.activities).toEqual([
      expect.objectContaining({
        attachments: [
          expect.objectContaining({
            contentType: "application/vnd.microsoft.teams.card.file.info",
            contentUrl: "https://contoso.sharepoint.com/report.txt",
          }),
        ],
      }),
    ]);
    const teamA = f.ref.teamId;
    f.ref.teamId = `${teamA}-b`;
    f.teamLookup.mockResolvedValue({ aadGroupId: "group-b" });
    await sendFile(lane, f);
    f.ref.teamId = teamA;
    await sendFile(lane, f);
    await sendFile(lane, f, { accountId: "other-account" });
    expect(f.requests.filter((url) => url.includes("/groups/"))).toEqual([
      "https://graph.microsoft.com/v1.0/groups/group-a/sites/root",
      "https://graph.microsoft.com/v1.0/groups/group-b/sites/root",
      "https://graph.microsoft.com/v1.0/groups/group-a/sites/root",
    ]);
    expect(
      f.requests
        .filter((url) => url.includes("/drive/root:"))
        .map((url) => url.split("/sites/")[1]?.split("/")[0]),
    ).toEqual(["site-a", "site-b", "site-a", "site-a"]);
  });

  it("stops discovery when authority closes during team lookup", async () => {
    const f = fixture();
    let current = true;
    f.teamLookup.mockImplementation(async () => {
      current = false;
      return { aadGroupId: "group-a" };
    });
    await expect(
      sendFile(lane, f, {
        assertDirectAdapterHandoff: () => {
          if (!current) {
            throw new Error("delivery revoked");
          }
        },
      }),
    ).rejects.toThrow("delivery revoked");
    expect(f.tokenProvider.getAccessToken).not.toHaveBeenCalled();
    expect(f.requests).toEqual([]);
    expect(f.activities).toEqual([]);
  });

  it("uploads private/shared channel files to the channel drive without an organization link", async () => {
    const filesFolder =
      "https://graph.microsoft.com/v1.0/teams/group-a/channels/19%3Achannel-a%40thread.tacv2/filesFolder";
    const uploads = (drive: string) => [
      `https://graph.microsoft.com/v1.0/drives/${drive}/root:/OpenClawShared/report.txt:/content?@microsoft.graph.conflictBehavior=rename`,
      `https://graph.microsoft.com/v1.0/drives/${drive}/items/item-a?$select=eTag,webDavUrl,name`,
    ];
    for (const membership of ["private", "shared"]) {
      const f = fixture();
      f.setMembership(membership);
      await sendFile(lane, f);
      expect(f.requests.slice(1)).toEqual([filesFolder, ...uploads("b!channel-drive")]);
      expect(f.activities).toHaveLength(1);

      f.requests.length = 0;
      f.setFilesFolder({ id: "channel-root", parentReference: { driveId: "b!replacement-drive" } });
      await sendFile(lane, f);
      expect(f.requests.slice(1)).toEqual([filesFolder, ...uploads("b!replacement-drive")]);
      expect(f.activities).toHaveLength(2);
      expect(
        f.requests.some((url) => /\/groups\/|\/sites\/|createLink|sharePointIds/.test(url)),
      ).toBe(false);
    }
  });

  const incomplete =
    "(missing id or driveId), so the file was not sent. Check that the channel's Files tab opens in Teams; for a shared channel, send from the team that hosts it.";
  const rejected = (advice: string, status: number) =>
    `Resolve Teams channel files folder failed; ${advice}, and for a shared channel send from the team that hosts it (${status})`;
  const denied = (code: string) => ({ error: { code, message: "synthetic" } });
  it.each([
    ["has no id", { parentReference: { driveId: "b!channel-drive" } }, 200, incomplete],
    ["has no driveId", { id: "channel-root", parentReference: {} }, 200, incomplete],
    [
      "is forbidden",
      denied("accessDenied"),
      403,
      rejected("grant the app admin-consented Sites.ReadWrite.All", 403),
    ],
    [
      "is not found",
      denied("itemNotFound"),
      404,
      rejected("check that the channel's Files tab opens in Teams", 404),
    ],
  ])(
    "fails closed with advice when the channel files folder %s",
    async (_case, folder, status, advice) => {
      const f = fixture();
      f.setMembership("private");
      f.setFilesFolder(folder, status);
      await expect(sendFile(lane, f)).rejects.toThrow(advice);
      expect(f.requests.some((url) => url.includes("/content") || url.includes("/items/"))).toBe(
        false,
      );
      expect(f.activities).toEqual([]);
    },
  );

  it("retains explicit sites", async () => {
    const f = fixture();
    await expect(sendFile(lane, f, { siteId: "  " })).rejects.toThrow("sharePointSiteId");
    expect(f.requests).toEqual([]);
    await sendFile(lane, f, { siteId: " configured-site " });
    expect(f.requests.every((url) => url.includes("/sites/configured-site/"))).toBe(true);
    expect(f.activities).toHaveLength(1);
  });
});
