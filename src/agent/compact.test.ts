import { describe, expect, test } from "bun:test";
import { z } from "zod";
import { FakeModel, assertToolPairs, reply, textBlock, toolUseBlock, type Step } from "../../test/helpers/fake-model";
import { makeToolContext } from "../../test/helpers/tool-context";
import type { Message } from "../api/model";
import { compileRules } from "../permissions/engine";
import { describeStatus, isContextOverflow, ProviderError } from "../providers/chat-model";
import { ProviderRouter } from "../providers/router";
import { activeHistory, isOwnCompaction } from "../session/compaction";
import type { MessageParam } from "../session/store";
import { defineTool, type AnyTool } from "../tools/types";
import { Agent } from "./agent";
import type { AgentEvent } from "./events";

const echo = defineTool({
  name: "Echo",
  kind: "read",
  description: "echo",
  schema: z.object({ text: z.string() }),
  summarize: (i) => i.text,
  subject: () => ({ paths: [] }),
  run: async (i) => ({ content: `echo:${i.text}` }),
});

const big = (n: number) => "x".repeat(n * 4);
const past = (tokens: number): MessageParam[] => [
  { role: "user", content: [{ type: "text", text: "<context>rules</context>" }, { type: "text", text: `old request ${big(tokens)}` }] },
  { role: "assistant", content: [{ type: "text", text: "old answer" }] },
];
const manyTurns = (n: number): MessageParam[] => Array.from({ length: n }, () => past(500)).flat();
const sized = (message: Message, tokens: number): Message => ({ ...message, usage: { ...message.usage, input_tokens: tokens } });
const overflow = () => new ProviderError("X rejected the request (400): This model's maximum context length is 8192 tokens", 400, false);

function setup(steps: Step[], history: MessageParam[] = [], over: { at?: number | null; maxTurns?: number; maxTurnsHint?: string } = {}) {
  const model = Object.assign(new FakeModel(steps), over.at === null ? {} : { compactAt: () => over.at ?? 1000 });
  const events: AgentEvent[] = [];
  const saved: MessageParam[] = [];
  const agent = new Agent(
    {
      model,
      tools: [echo] as AnyTool[],
      system: "sys",
      config: () => ({ model: "openai/x", effort: "high", refusalFallback: false }),
      permissions: () => ({ mode: "default", rules: compileRules({ allow: [], ask: [], deny: [] }).rules, cwd: "/work", home: "/home/u", allowedDirs: ["/work"] }),
      askPermission: async () => ({ kind: "allow" }),
      contextText: async () => "<context>rules</context>",
      persist: async (m) => void saved.push(m),
      toolContext: makeToolContext({ root: "/work" }),
      maxTurns: over.maxTurns,
      maxTurnsHint: over.maxTurnsHint,
      emit: (e) => void events.push(e),
    },
    history,
  );
  const notices = () => events.flatMap((e) => (e.type === "notice" ? [e.text] : []));
  return { agent, model, saved, notices, run: (prompt = "new request", signal = new AbortController().signal) => agent.run(prompt, signal) };
}

describe("a long conversation with a model that doesn't compact itself", () => {
  test("is summarised before the next message, which is kept word for word and saved after the summary", async () => {
    const h = setup([() => reply([textBlock("THE SUMMARY")]), () => reply([textBlock("ok")])], past(2000));
    expect(await h.run()).toBe("end_turn");
    expect(h.model.requests).toHaveLength(2);
    expect(h.model.requests[0]!.tools).toEqual([]);
    expect(JSON.stringify(h.model.requests[0]!.messages)).toContain("old answer");
    expect(isOwnCompaction(h.saved[0]!)).toBe(true);
    const seen = JSON.stringify(activeHistory(h.model.requests[1]!.messages));
    expect(seen).toContain("THE SUMMARY");
    expect(seen).toContain("new request");
    expect(seen).not.toContain("old answer");
    expect(h.notices().join()).toContain("summarised");
  });

  test("a short one, and a model that compacts by itself, are left alone", async () => {
    const short = setup([() => reply([textBlock("ok")])], past(10));
    expect(await short.run()).toBe("end_turn");
    const server = setup([() => reply([textBlock("ok")])], past(200_000), { at: null });
    expect(await server.run()).toBe("end_turn");
    expect([short.model.requests.length, server.model.requests.length]).toEqual([1, 1]);
  });

  test("is summarised in the middle of a task, by the size the provider reported, with every call answered", async () => {
    const h = setup([
      () => sized(reply([toolUseBlock("a", "Echo", { text: big(500) })], "tool_use"), 5000),
      () => reply([textBlock("SUMMARY")]),
      () => reply([textBlock("done")]),
    ]);
    expect(await h.run()).toBe("end_turn");
    assertToolPairs(h.agent.messages);
    expect(JSON.stringify(activeHistory(h.model.requests[2]!.messages))).toContain("Continue");
    expect(JSON.stringify(activeHistory(h.model.requests[2]!.messages))).toContain("new request");
  });

  test("a summary cut off at the output limit is not used; a shorter transcript is tried", async () => {
    const h = setup([() => reply([textBlock("HALF")], "max_tokens"), () => reply([textBlock("WHOLE")]), () => reply([textBlock("ok")])], past(2000));
    expect(await h.run()).toBe("end_turn");
    const seen = JSON.stringify(activeHistory(h.agent.messages));
    expect(seen).toContain("WHOLE");
    expect(seen).not.toContain("HALF");
  });

  test("a prompt too long for the model is summarised in smaller and smaller parts, then sent again", async () => {
    const fail: Step = () => Promise.reject(overflow());
    const h = setup([fail, fail, () => reply([textBlock("SUMMARY")]), () => reply([textBlock("ok")])], manyTurns(40), { at: 1_000_000 });
    expect(await h.run()).toBe("end_turn");
    const size = (i: number) => JSON.stringify(h.model.requests[i]!.messages).length;
    expect(size(2)).toBeLessThan(size(1));
    const seen = JSON.stringify(activeHistory(h.model.requests[3]!.messages));
    expect(seen).toContain("SUMMARY");
    expect(seen).toContain("new request");
    // Saved once, so a resumed session shows it once.
    expect(JSON.stringify(h.saved).split("new request")).toHaveLength(2);
  });

  test("one that can't be made to fit ends the turn and says so, without retrying for ever", async () => {
    const h = setup([() => Promise.reject(overflow())]);
    expect(await h.run()).toBe("context_exceeded");
    expect(h.model.requests).toHaveLength(1);
  });

  test("a failed summary doesn't stop the turn or lose anything, and isn't tried again at every step", async () => {
    const h = setup(
      [
        () => Promise.reject(new ProviderError("down", 500, true)),
        () => reply([toolUseBlock("a", "Echo", { text: "x" })], "tool_use"),
        () => reply([textBlock("ok")]),
      ],
      past(2000),
    );
    expect(await h.run()).toBe("end_turn");
    expect(h.agent.messages.some(isOwnCompaction)).toBe(false);
    expect(h.model.requests).toHaveLength(3);
  });

  test("stopping during the summary stops the turn", async () => {
    const stop = new AbortController();
    const h = setup([(_r, _h, signal) => new Promise((_, reject) => signal.addEventListener("abort", () => reject(signal.reason)))], past(2000));
    setTimeout(() => stop.abort(), 20);
    expect(await h.run("new request", stop.signal)).toBe("aborted");
    expect(h.agent.messages.some(isOwnCompaction)).toBe(false);
  });
});

test("through a real provider adapter: a small model refuses the long history, then gets a summary that fits", async () => {
  const sizes: number[] = [];
  const answer = (text: string) => new Response(`data: ${JSON.stringify({ choices: [{ delta: { content: text }, finish_reason: "stop" }] })}\n\ndata: [DONE]\n\n`);
  const fetchImpl = (async (_url: string, init: { body: string }) => {
    sizes.push(init.body.length);
    if (init.body.length > 30_000) return Response.json({ error: { message: "This model's maximum context length is 8192 tokens." } }, { status: 400 });
    return answer(init.body.includes("Summarise this conversation.") ? "SUMMARY" : "fits now");
  }) as unknown as typeof fetch;
  const router = new ProviderRouter({ home: "/nonexistent", env: {}, settings: {}, fetch: fetchImpl });
  const agent = new Agent(
    {
      model: router,
      tools: [],
      system: "sys",
      config: () => ({ model: "ollama/small", effort: "high", refusalFallback: false }),
      permissions: () => ({ mode: "default", rules: compileRules({ allow: [], ask: [], deny: [] }).rules, cwd: "/work", home: "/home/u", allowedDirs: ["/work"] }),
      askPermission: async () => ({ kind: "deny" }),
      contextText: async () => "",
      persist: async () => {},
      toolContext: makeToolContext({ root: "/work" }),
      emit: () => {},
    },
    manyTurns(40),
  );
  expect(await agent.run("new request", new AbortController().signal)).toBe("end_turn");
  expect(sizes[0]).toBeGreaterThan(30_000);
  expect(sizes.at(-1)).toBeLessThan(5_000);
  expect(JSON.stringify(agent.messages.at(-1))).toContain("fits now");
});

test("isContextOverflow knows the providers' wordings, and not other refusals", () => {
  const yes = [
    "Your input exceeds the context window of this model.",
    "The input token count (1200000) exceeds the maximum number of tokens allowed (1048576).",
    "Please reduce the length of the messages or completion.",
    "Prompt contains 40000 tokens, too large for model with 32768 maximum context length",
    "the request exceeds the available context size",
    "Your request exceeded model token limit: 8192",
  ];
  const refused = (detail: string) => describeStatus({ name: "X", keyHint: "" }, 400, detail);
  for (const text of yes) expect(isContextOverflow(refused(text))).toBe(true);
  const no = [
    "Invalid value for tool_choice",
    "Invalid 'tools[3].function.name': string too long. Expected a string with maximum length 64",
    "Invalid 'messages[1].tool_calls[0].id': string too long",
    "max_tokens is too large: 64000",
    "temperature too large",
    "Input image too large",
  ];
  for (const text of no) expect(isContextOverflow(refused(text))).toBe(false);
  expect(isContextOverflow(new ProviderError("Request too large: tokens per minute", 429, true))).toBe(false);
  expect(isContextOverflow(new Error("maximum context length"))).toBe(false);
});

test("the step limit's notice says how to go on", async () => {
  const h = setup([() => reply([toolUseBlock("a", "Echo", { text: "x" })], "tool_use")], [], { maxTurns: 1, maxTurnsHint: 'Say "continue" to go on.' });
  expect(await h.run()).toBe("max_turns");
  expect(h.notices()).toContain('Stopped after 1 step. Say "continue" to go on.');
});
