import type { CliBackendMessageInjection } from "openclaw/plugin-sdk/cli-backend";
import { afterEach, expect, it, vi } from "vitest";
import {
  collectClaudeCli as collect,
  createCliTestHarness,
  resultDetail,
  withClaudeCliTestDeadline,
} from "./cli-runtime.test-support.js";
import { executeClaudeCli } from "./cli.runtime.js";

const harness = createCliTestHarness();
const createLiveSession = harness.liveSession.bind(harness);
afterEach(async () => {
  vi.restoreAllMocks();
  await harness.cleanup();
});

it("does not let a foreign run ID consume a current task receipt", async () => {
  const fixture = String.raw`
import { createInterface } from "node:readline";
const send = frame => process.stdout.write(JSON.stringify(frame)+"\n");
for await (const line of createInterface({input:process.stdin})) {
  const m=JSON.parse(line);
  if(m.type==="control_request") {
    send({type:"control_response",response:{subtype:"success",request_id:m.request_id,response:{}}});
  } else if(m.type==="user") {
    const task={task_id:"owned",run_id:"owned-run",task_type:"local_agent",is_backgrounded:true};
    send({type:"system",subtype:"task_started",...task});
    send({type:"system",subtype:"background_tasks_changed",tasks:[task]});
    send({type:"system",subtype:"task_notification",...task,status:"completed"});
    for (const runId of ["foreign-run","owned-run"]) {
      send({type:"result",subtype:"success",result:runId,origin:{kind:"task-notification",runId},usage:{input_tokens:10,output_tokens:2}});
    }
  }
}
`;
  const context = await harness.context(fixture, { liveSession: createLiveSession() });
  const records = await collect(context);
  const results = records.filter((record) => record.type === "result");
  expect(results.map((result) => result.result)).toEqual(["foreign-run", "owned-run"]);
  expect(results[0]).toMatchObject({ openclaw_interim_result: true });
  expect(results[0]?.usage).toBeUndefined();
  expect(results[0]?.openclaw_current_input_task).not.toBe(true);
  expect(results[1]).toMatchObject({
    openclaw_current_input_task: true,
    usage: { input_tokens: 10, output_tokens: 2 },
  });
});

it("keeps a held current-input answer when a prior task result arrives", async () => {
  const fixture = String.raw`
import { createInterface } from "node:readline";
const send = (record) => process.stdout.write(JSON.stringify(record) + "\n");
const lifecycle = (state, uuid) => send({ type: "command_lifecycle", state, command_uuid: uuid });
const result = (answer, fields = {}) => send({
  type: "result", subtype: "success", is_error: false, session_id: "fixture-session",
  result: JSON.stringify({ answer }), num_turns: 1, stop_reason: "end_turn", ...fields,
});
let hooks, input = 0, rootUuid, injectedUuid;
for await (const line of createInterface({ input: process.stdin })) {
  const message = JSON.parse(line);
  if (message.type === "control_request") {
    hooks = message.request.hooks;
    send({ type: "control_response", response: {
      subtype: "success", request_id: message.request_id, response: {},
    } });
    send({ type: "system", subtype: "init", capabilities: ["msg_lifecycle_v1"] });
  } else if (message.type === "user") {
    input++;
    lifecycle("started", message.uuid);
    if (input === 1) {
      send({ type: "system", subtype: "task_started", task_id: "prior-agent",
        run_id: "prior-run-1", task_type: "local_agent", is_backgrounded: false });
      send({ type: "system", subtype: "task_notification", task_id: "prior-agent", status: "completed" });
      lifecycle("completed", message.uuid);
      result("first");
    } else {
      if (input === 2) rootUuid = message.uuid;
      else injectedUuid = message.uuid;
      send({ type: "control_request", request_id: "prompt-" + input, request: {
        subtype: "hook_callback", callback_id: hooks.UserPromptSubmit[0].hookCallbackIds[0],
        input: { hook_event_name: "UserPromptSubmit", prompt: message.message.content },
      } });
    }
  } else if (message.response.request_id === "prompt-2") {
    send({ type: "system", subtype: "current_ready" });
  } else {
    result("current", { usage: { output_tokens: 3 } });
    send({ type: "system", subtype: "task_started", task_id: "prior-agent",
      run_id: "prior-run-2", task_type: "local_agent", is_backgrounded: true });
    send({ type: "system", subtype: "background_tasks_changed",
      tasks: [{ task_id: "prior-agent", task_type: "local_agent", run_id: "prior-run-2" }] });
    send({ type: "system", subtype: "task_notification", task_id: "prior-agent",
      run_id: "prior-run-2", status: "completed" });
    result("prior task", { origin: { kind: "task-notification", runId: "prior-run-2" }, usage: { output_tokens: 20 } });
    lifecycle("completed", injectedUuid);
    lifecycle("completed", rootUuid);
  }
}
`;
  const liveSession = createLiveSession();
  const context = await harness.context(fixture, { liveSession, prompt: "first input" });
  expect(resultDetail(await collect(context))).toMatchObject({ answer: "first" });
  let injection: CliBackendMessageInjection | undefined;
  const records: Record<string, unknown>[] = [];
  for await (const record of executeClaudeCli(
    withClaudeCliTestDeadline({
      ...context,
      prompt: "current input",
      useResume: true,
      registerMessageInjection: (value) => {
        injection = value;
      },
    }),
  )) {
    records.push(record);
    if (record.subtype === "current_ready") {
      if (!injection) {
        throw new Error("Expected native message injection");
      }
      expect(injection.isAvailable()).toBe(true);
      await injection.queueMessage("current injected input", async (submit) => submit());
    }
  }
  const results = records.filter((record) => record.type === "result");
  expect(results).toHaveLength(2);
  expect(results[0]).toMatchObject({ openclaw_interim_result: true });
  expect(results[1]).not.toHaveProperty("openclaw_interim_result");
  expect(results[0]?.openclaw_current_input_task).toBe(false);
  expect(results.map((record) => record.usage)).toEqual([undefined, { output_tokens: 3 }]);
  expect(resultDetail(records)).toMatchObject({ answer: "current" });
  expect(liveSession.current()?.isIdle()).toBe(true);
});

it.each(["local_agent", "local_workflow"])(
  "holds a nested %s answer until its parent-lane result",
  async (childType) => {
    const fixture = String.raw`
import { createInterface } from "node:readline";
const send = (record) => process.stdout.write(JSON.stringify(record) + "\n");
const agent = (task_id, parent_task_id) => ({ task_id, run_id: task_id + "-run", task_type: parent_task_id ? process.env.CHILD_TASK_TYPE : "local_agent",
  ...(parent_task_id ? { parent_task_id } : {}) });
const tasks = (...list) => send({ type: "system", subtype: "background_tasks_changed", tasks: list });
const started = (task) => send({ type: "system", subtype: "task_started", ...task, is_backgrounded: true,
  spawn_depth: task.parent_task_id ? 2 : 1, tool_use_id: "tool-" + task.task_id });
const notified = (task) => send({ type: "system", subtype: "task_notification", task_id: task.task_id,
  run_id: task.run_id, status: "completed", output_file: "", summary: task.task_id });
const receipt = (task) => send({ type: "user", isReplay: true, parent_tool_use_id: null, uuid: "receipt-" + task.task_id,
  origin: { kind: "task-notification" }, message: { role: "user",
    content: "<task-notification>\n<task-id>" + task.task_id + "</task-id>\n<status>completed</status>\n</task-notification>" } });
const result = (answer, task) => send({ type: "result", subtype: "success", is_error: false, session_id: "fixture-session",
  result: JSON.stringify({ answer, pid: process.pid }), num_turns: 1, stop_reason: "end_turn",
  ...(task ? { origin: { kind: "task-notification", producer: "session-task", runId: task.run_id } } : {}) });
let input = 0;
for await (const line of createInterface({ input: process.stdin })) {
  const message = JSON.parse(line);
  if (message.type === "control_request") {
    send({ type: "control_response", response: {
      subtype: "success", request_id: message.request_id, response: {},
    } });
    send({ type: "system", subtype: "init", capabilities: ["msg_lifecycle_v1"] });
    continue;
  }
  input++;
  send({ type: "command_lifecycle", state: "started", command_uuid: message.uuid });
  const outer = agent("outer-" + input);
  const inner = agent("inner-" + input, outer.task_id);
  tasks(outer);
  started(outer);
  result("launched");
  tasks(outer, inner);
  started(inner);
  if (input === 1) {
    // The running outer agent consumes this notification; no parent receipt or result follows.
    notified(inner);
    tasks(outer);
    tasks();
    notified(outer);
    receipt(outer);
    result("final", outer);
  } else {
    tasks(inner);
    notified(outer);
    receipt(outer);
    result("outer reported", outer);
    tasks();
    notified(inner);
    receipt(inner);
    result("final", inner);
  }
}
`;
    const liveSession = createLiveSession();
    const context = await harness.context(fixture, { liveSession }, { CHILD_TASK_TYPE: childType });
    const turns: Record<string, unknown>[][] = [];
    for (const prompt of ["subagent answers", "subagent ended first"]) {
      const answers: Record<string, unknown>[] = [];
      for await (const record of executeClaudeCli(
        withClaudeCliTestDeadline({
          ...context,
          prompt,
          useResume: turns.length > 0,
        }),
      )) {
        if (record.type !== "result") {
          continue;
        }
        const detail = JSON.parse(String(record.result)) as Record<string, unknown>;
        expect(record.openclaw_interim_result).toBe(detail.answer === "final" ? undefined : true);
        if (record.origin) {
          expect(record.openclaw_current_input_task).toBe(true);
        }
        answers.push(detail);
      }
      expect(liveSession.current()?.isIdle()).toBe(true);
      turns.push(answers);
    }
    expect(turns.map((answers) => answers.map((detail) => detail.answer))).toEqual([
      ["launched", "final"],
      ["launched", "outer reported", "final"],
    ]);
    expect(turns[1]?.[0]?.pid).toBe(turns[0]?.[0]?.pid);
  },
);

it("never lends a later warm turn to a descendant that outlived its foreground parent", async () => {
  const fixture = String.raw`
import { createInterface } from "node:readline";
const send = (record) => process.stdout.write(JSON.stringify(record) + "\n");
const system = (subtype, fields) => send({ type: "system", subtype, ...fields });
const result = (answer) => send({ type: "result", subtype: "success", is_error: false,
  session_id: "fixture-session", result: JSON.stringify({ answer, pid: process.pid }),
  num_turns: 1, stop_reason: "end_turn" });
let input = 0;
for await (const line of createInterface({ input: process.stdin })) {
  const message = JSON.parse(line);
  if (message.type === "control_request") {
    send({ type: "control_response", response: {
      subtype: "success", request_id: message.request_id, response: {},
    } });
    system("init", { capabilities: ["msg_lifecycle_v1"] });
  } else if (message.type === "user") {
    send({ type: "command_lifecycle", state: "started", command_uuid: message.uuid });
    if (++input > 1) {
      result("warm input");
      continue;
    }
    const child = { task_id: "child", task_type: "local_agent", parent_task_id: "parent" };
    system("task_started", { task_id: "parent", task_type: "local_agent", is_backgrounded: false });
    system("background_tasks_changed", { tasks: [child] });
    system("task_started", { ...child, is_backgrounded: true });
    system("task_notification", { task_id: "parent", status: "completed" });
    system("background_tasks_changed", { tasks: [{ task_id: "child", task_type: "local_agent" }] });
    send({ type: "command_lifecycle", state: "completed", command_uuid: message.uuid });
    result("parent final");
  }
}
`;
  const liveSession = createLiveSession();
  const firstDeadline = new AbortController();
  vi.spyOn(AbortSignal, "timeout").mockReturnValueOnce(firstDeadline.signal);
  const context = await harness.context(fixture, { liveSession });
  const first = resultDetail(await collect(context));
  expect(first.answer).toBe("parent final");
  expect(liveSession.current()).toBeUndefined();
  firstDeadline.abort(new DOMException("First request deadline elapsed", "TimeoutError"));
  const next = resultDetail(await collect({ ...context, useResume: true }));
  expect(next).toMatchObject({ answer: "parent final" });
  expect(next.pid).not.toBe(first.pid);
});

it.each(["user_message_uuid", "user_message_uuids"])(
  "keeps notification replies explicitly answering %s",
  async (field) => {
    const fixture = String.raw`
import { createInterface } from "node:readline";
const send = frame => process.stdout.write(JSON.stringify(frame)+"\n");
for await (const line of createInterface({input:process.stdin})) {
  const m=JSON.parse(line);
  if(m.type==="control_request") {
    send({type:"control_response",response:{subtype:"success",request_id:m.request_id,response:{}}});
  } else if(m.type==="user") {
    const field = process.env.ANSWER_FIELD;
    send({type:"result",subtype:"success",result:"folded answer",origin:{kind:"task-notification",runId:"older-task"},[field]:field==="user_message_uuid"?m.uuid:["older-input",m.uuid],usage:{input_tokens:10,output_tokens:2}});
    send({type:"result",subtype:"success",result:"fallback"});
  }
}
`;
    const context = await harness.context(
      fixture,
      { liveSession: createLiveSession() },
      { ANSWER_FIELD: field },
    );
    const results = (await collect(context)).filter((record) => record.type === "result");
    expect(results).toHaveLength(1);
    expect(results[0]).toMatchObject({
      result: "folded answer",
      openclaw_current_input_task: true,
      usage: { input_tokens: 10, output_tokens: 2 },
    });
    expect(results[0]).not.toHaveProperty("openclaw_interim_result");
  },
);

it.each(["scheduled-trigger", "peer-send-message"])(
  "does not let a failed %s result complete the parent",
  async (subkind) => {
    const fixture = String.raw`
import { createInterface } from "node:readline";
const send = frame => process.stdout.write(JSON.stringify(frame)+"\n");
for await (const line of createInterface({input:process.stdin})) {
  const m=JSON.parse(line);
  if(m.type==="control_request") {
    send({type:"control_response",response:{subtype:"success",request_id:m.request_id,response:{}}});
  } else if(m.type==="user") {
    const task={task_id:"owned",run_id:"owned-run",task_type:"local_agent",is_backgrounded:true};
    send({type:"system",subtype:"task_started",...task});
    send({type:"system",subtype:"background_tasks_changed",tasks:[task]});
    send({type:"result",subtype:"error_during_execution",is_error:true,result:"foreign error",origin:{kind:"task-notification",subkind:process.env.NOTICE_KIND},usage:{input_tokens:40,output_tokens:2}});
    send({type:"system",subtype:"task_notification",...task,status:"completed"});
    send({type:"result",subtype:"success",result:"parent answer",origin:{kind:"task-notification",runId:"owned-run"},usage:{input_tokens:10,output_tokens:2}});
  }
}
`;
    const context = await harness.context(
      fixture,
      { liveSession: createLiveSession() },
      { NOTICE_KIND: subkind },
    );
    const results = (await collect(context)).filter((record) => record.type === "result");
    expect(results).toHaveLength(2);
    expect(results[0]).toMatchObject({
      openclaw_interim_result: true,
      openclaw_current_input_task: false,
    });
    expect(results[0]?.usage).toBeUndefined();
    expect(results[1]).toMatchObject({
      result: "parent answer",
      usage: { input_tokens: 10, output_tokens: 2 },
    });
    expect(results[1]).not.toHaveProperty("openclaw_interim_result");
  },
);

it.each([false, true])(
  "marks a submitted notification-shaped replay as owned, with origin: %s",
  async (origin) => {
    const fixture = String.raw`
import { createInterface } from "node:readline";
const send = frame => process.stdout.write(JSON.stringify(frame)+"\n");
for await (const line of createInterface({input:process.stdin})) {
  const m=JSON.parse(line);
  if(m.type==="control_request") {
    send({type:"control_response",response:{subtype:"success",request_id:m.request_id,response:{}}});
  } else if(m.type==="user") {
    send({...m,isReplay:true,...(process.env.HAS_ORIGIN==="true"?{origin:{kind:"task-notification"}}:{})});
    send({type:"assistant",message:{id:"answer",role:"assistant",content:[{type:"text",text:"parent answer"}],usage:{input_tokens:10,output_tokens:2}}});
    send({type:"result",subtype:"success",result:"parent answer",usage:{input_tokens:10,output_tokens:2}});
  }
}
`;
    const context = await harness.context(
      fixture,
      {
        liveSession: createLiveSession(),
        prompt: "<task-notification><task-id>quoted-task</task-id></task-notification>",
      },
      { HAS_ORIGIN: String(origin) },
    );
    const records = await collect(context);
    expect(
      records.find((record) => record.type === "user" && record.isReplay === true),
    ).toMatchObject({ openclaw_current_input_task: true });
    expect(records.find((record) => record.type === "result")).toMatchObject({
      result: "parent answer",
      usage: { input_tokens: 10, output_tokens: 2 },
    });
  },
);

it("uses the replay identity before a queued receipt for native legacy results", async () => {
  const fixture = String.raw`
import { createInterface } from "node:readline";
const send = frame => process.stdout.write(JSON.stringify(frame)+"\n");
for await (const line of createInterface({input:process.stdin})) {
  const m=JSON.parse(line);
  if(m.type==="control_request") {
    send({type:"control_response",response:{subtype:"success",request_id:m.request_id,response:{}}});
  } else if(m.type==="user") {
    const task={task_id:"owned",run_id:"owned-run",task_type:"local_agent",is_backgrounded:true};
    send({type:"system",subtype:"task_started",...task});
    send({type:"system",subtype:"background_tasks_changed",tasks:[task]});
    send({type:"system",subtype:"task_notification",...task,status:"completed"});
    for(const id of ["foreign","owned"]) {
      send({type:"user",isReplay:true,parent_tool_use_id:null,message:{role:"user",content:"<task-notification><task-id>"+id+"</task-id></task-notification>"}});
      send({type:"result",subtype:"success",result:id,origin:{kind:"task-notification"},usage:{input_tokens:10,output_tokens:2}});
    }
  }
}
`;
  const results = (
    await collect(await harness.context(fixture, { liveSession: createLiveSession() }))
  ).filter((record) => record.type === "result");
  expect(results).toHaveLength(2);
  expect(results[0]).toMatchObject({
    result: "foreign",
    openclaw_interim_result: true,
    openclaw_current_input_task: false,
  });
  expect(results[0]?.usage).toBeUndefined();
  expect(results[1]).toMatchObject({
    result: "owned",
    openclaw_current_input_task: true,
    usage: { input_tokens: 10, output_tokens: 2 },
  });
});

it("skips onInputStarted on completion-only steer receipts and preserves started acceptance on abort", async () => {
  const fixture = String.raw`
import { createInterface } from "node:readline";
const send = f => process.stdout.write(JSON.stringify(f)+"\n");
let hooks, n = 0;
for await (const line of createInterface({input:process.stdin})) {
  const m = JSON.parse(line);
  if (m.type === "control_request") {
    hooks = m.request.hooks;
    send({type:"control_response",response:{subtype:"success",request_id:m.request_id,response:{}}});
    send({type:"system",subtype:"init",session_id:"sess-receipt",capabilities:["msg_lifecycle_v1"]});
  } else if (m.type === "user" && ++n === 1) {
    send({type:"command_lifecycle",state:"started",command_uuid:m.uuid});
    send({type:"control_request",request_id:"p1",request:{subtype:"hook_callback",callback_id:hooks.UserPromptSubmit[0].hookCallbackIds[0],input:{hook_event_name:"UserPromptSubmit",prompt:m.message.content}}});
  } else if (m.type === "user" && n === 2) {
    send({type:"assistant",uuid:"r2",message:{id:"m2",role:"assistant",content:[{type:"text",text:"answer"}]}});
    send({type:"command_lifecycle",state:"completed",command_uuid:m.uuid});
    send({type:"system",subtype:"ready_2"});
  } else if (m.type === "user") {
    send({type:"assistant",uuid:"r3",message:{id:"m3",role:"assistant",content:[{type:"text",text:"queued"}]}});
    send({type:"command_lifecycle",state:"started",command_uuid:m.uuid});
  } else if (m.type === "control_response" && m.response?.request_id === "p1") {
    send({type:"system",subtype:"ready_1"});
  }
}`;
  const abortController = new AbortController();
  let injection: CliBackendMessageInjection | undefined;
  const iter = executeClaudeCli(
    withClaudeCliTestDeadline({
      ...(await harness.context(fixture, { liveSession: createLiveSession() })),
      abortSignal: abortController.signal,
      registerMessageInjection: (v) => {
        injection = v;
      },
    }),
  )[Symbol.asyncIterator]();
  const seen = { cStarted: false, cBoundary: false, sStarted: false, sBoundary: false };
  let completionReceipt, stopReceipt, stopBeforePersist: Promise<void> | undefined;
  try {
    for (let next = await iter.next(); !next.done; next = await iter.next()) {
      if (next.value.subtype === "ready_1") {
        completionReceipt = await injection!.queueMessage("c", async (s) => s(), {
          onInputBoundary: () => (seen.cBoundary = true),
          onInputStarted: () => (seen.cStarted = true),
        });
      } else if (next.value.subtype === "ready_2") {
        stopReceipt = await injection!.queueMessage("s", async (s) => s(), {
          onInputBoundary: () => (seen.sBoundary = true),
          onInputStarted: (b) => {
            seen.sStarted = true;
            stopBeforePersist = b;
          },
        });
        abortController.abort(new Error("user-stop"));
        break;
      }
    }
  } finally {
    await iter.return?.().catch(() => {});
  }
  const shape = { cliSessionId: "sess-receipt", externalId: expect.any(String) };
  expect(completionReceipt).toEqual(shape);
  expect(stopReceipt).toEqual(shape);
  await expect(stopBeforePersist).resolves.toBeUndefined();
  expect(seen).toEqual({ cStarted: false, cBoundary: false, sStarted: true, sBoundary: true });
});
