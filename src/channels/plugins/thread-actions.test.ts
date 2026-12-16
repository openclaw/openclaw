import { describe, expect, it, vi } from "vitest";
import type { ChannelPlugin } from "./types.plugin.js";
import { resolveCliThreadAction, resolveThreadActions } from "./thread-actions.js";

describe("channel thread operations", () => {
  const resolveTarget = ({target,threadId}:{target:string;threadId?:string})=>{
    if(!threadId) {
      throw new Error("This channel requires a root message ID.");
    }
    return { target,threadId };
  };
  const threading: NonNullable<ChannelPlugin["threading"]>={
    threadAddressing:"message",
    operations:{reply:{action:"send",resolveTarget}},
  };
  it("keeps an opaque root message separate from a quoted reply and preserves account and media",()=>{
    const args = { channel:"sample", account:"ops",target:"room",threadId:"001.002",replyTo:"003",media:"document.txt",dryRun:true };
    expect(resolveCliThreadAction({threading},"thread-reply",args)).toEqual({action:"send",args});
    expect(resolveThreadActions(["send"],threading.operations)).toEqual({reply:"send"});
    expect(resolveThreadActions(["send"])).toEqual({});
    expect(resolveThreadActions([],threading.operations)).toEqual({});
  });

  it("rejects an unsupported or invalid thread ID before falling through to a send",()=>{
    for (const threadId of ["",undefined,"  "]) {
      expect(()=>resolveCliThreadAction({threading},"thread-reply",{target:"room",threadId})).toThrow();
    }
    expect(()=>resolveCliThreadAction({},"thread-reply",{target:"room",threadId:"42"})).toThrow(/separate/);
  });

  it("treats a validated embedded address as the entire destination",()=>{
    const reply = {
      action:"thread-reply" as const,resolveTarget:({target,threadId}:{target:string;threadId?:string})=>({target:target+"/"+threadId}),
    };
    const plugin = {threading:{operations:{reply}}};
    expect(resolveCliThreadAction(plugin,"thread-reply",{target:"room",threadId:"0003",message:"Hello"})).toEqual({
      action:"thread-reply",args:{target:"room/0003",message:"Hello"},
    });
  });

  it("still calls the shipped CLI hook for adapters without an operation declaration",()=>{
    const resolveCliActionRequest = vi.fn(()=>({action:"send" as const,args:{target:"room/123"}}));
    const plugin = {actions:{describeMessageTool:()=>({actions:[]}),resolveCliActionRequest}};
    expect(resolveCliThreadAction(plugin,"thread-reply",{target:"room/123"}).action).toBe("send");
    expect(resolveCliActionRequest).toHaveBeenCalledOnce();
  });
});
