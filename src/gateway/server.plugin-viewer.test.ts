import { expect, it } from "vitest";
import { withInvitedGuestGateway } from "./guest-session-access.test-support.js";

it("revokes a plugin viewer after an invitation or a role changes", async ({ signal }) => {
  await withInvitedGuestGateway(
    signal,
    async ({ sender, invited, carol }) => {
      const { key: sessionKey } = await sender.request<{ key: string }>(
        "sessions.create",
        { agentId: "main", label: "Viewer", visibility: "shared" },
        { signal },
      );
      const member = { agentId: "main", sessionKey, identityId: carol.id };
      const open = () => invited.request("viewer.open", { sessionKey }, { signal });
      const poll = () => invited.request("viewer.poll", {}, { signal });
      await expect(open()).rejects.toThrow();
      for (const reason of ["invitation", "policy"]) {
        await sender.request("session.members.add", member, { signal });
        expect(await open()).toEqual({
          forkError:
            "Use retain() for viewer-bound reads. Only write access can use retainSession().",
        });
        expect(await poll()).toEqual({ update: 1 });
        await expect(invited.request("viewer.write", { sessionKey }, { signal })).rejects.toThrow();
        if (reason === "invitation") {
          await sender.request("session.members.remove", member, { signal });
        } else {
          const { hash } = await sender.request<{ hash: string }>("config.get", {}, { signal });
          await sender.request(
            "config.patch",
            {
              baseHash: hash,
              raw: JSON.stringify({
                gateway: {
                  roles: {
                    definitions: {
                      invited: { sessions: { others: "none", maxInvitedAccess: null } },
                    },
                  },
                },
              }),
            },
            { signal },
          );
        }
        expect(await poll()).toEqual({ aborted: true });
      }
    },
    {
      invitedScopes: ["operator.sessions.read"],
      maxInvitedAccess: "read",
      setupPlugins: async (state) => {
        await state.writeJson("viewer/package.json", {
          name: "viewer",
          version: "1.0.0",
          openclaw: { extensions: ["./index.cjs"] },
        });
        await state.writeJson("viewer/openclaw.plugin.json", {
          id: "viewer",
          activation: { onStartup: true },
          configSchema: { type: "object", additionalProperties: false },
        });
        await state.writeText(
          "viewer/index.cjs",
          `module.exports={id:"viewer",register(api){
 let view, update;
 api.registerGatewayMethod("viewer.open",async ({sessionAccessAuthority:access,respond,params})=>{
 view=access.retain();
 update=0;
 let forkError;
 try {
   await api.runtime.subagent.runForkedTurn({sessionKey:params.sessionKey, prompt:"Read only", tools:["read"]});
 } catch (error) {
   forkError=error.message;
 }
 respond(true,{forkError});
 },{scope:"operator.sessions.read",sessionAccess:{mode:"read"}});
 api.registerGatewayMethod("viewer.poll",({respond})=>{
 if(view.signal.aborted){view.release();respond(true,{aborted:true});return;}
 view.assertCurrent();
 respond(true,{update:++update});
 },{scope:"operator.sessions.read"});
 api.registerGatewayMethod("viewer.write",({respond})=>respond(true,{}),{scope:"operator.write",sessionAccess:{mode:"write"}});
 }};`,
        );
        return {
          slots: { memory: "none" },
          allow: ["viewer"],
          entries: { viewer: { hooks: { allowConversationAccess: true } } },
          load: { paths: [state.statePath("viewer")] },
        };
      },
    },
  );
});
