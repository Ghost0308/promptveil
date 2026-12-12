import OpenAI from "openai";
import { describe, expect, it } from "vitest";
import { defaultDetectors, patternDetector } from "../src/detectors.js";
import { placeholderNote } from "../src/note.js";
import { veilChat, veilResponses } from "../src/openai.js";
import { Vault } from "../src/vault.js";
import { openaiKey } from "./fakes.js";

type Chunk = OpenAI.Chat.ChatCompletionChunk;
type ResponseEvent = OpenAI.Responses.ResponseStreamEvent;

/** A real SDK client whose requests never leave the process. */
function fakeClient(respond: (body: Record<string, unknown>) => Response) {
  const requests: Record<string, unknown>[] = [];
  const client = new OpenAI({
    apiKey: "not-a-real-key",
    maxRetries: 0,
    fetch: async (_url, init) => {
      const body = JSON.parse(String(init?.body)) as Record<string, unknown>;
      requests.push(body);
      return respond(body);
    },
  });
  return { client, requests };
}

const json = (value: unknown) =>
  new Response(JSON.stringify(value), { headers: { "content-type": "application/json" } });

/** Chat Completions streams plain `data:` lines and ends with [DONE]. */
const chatSse = (chunks: unknown[]) =>
  new Response(`${chunks.map((c) => `data: ${JSON.stringify(c)}\n\n`).join("")}data: [DONE]\n\n`, {
    headers: { "content-type": "text/event-stream" },
  });

/** The Responses API names each event. */
const eventSse = (events: unknown[]) =>
  new Response(
    events
      .map((e) => `event: ${(e as { type: string }).type}\ndata: ${JSON.stringify(e)}\n\n`)
      .join(""),
    { headers: { "content-type": "text/event-stream" } },
  );

const completion = (message: Record<string, unknown>, extra: Record<string, unknown> = {}) => ({
  id: "chatcmpl_1",
  object: "chat.completion",
  created: 1,
  model: "gpt-test",
  choices: [
    {
      index: 0,
      finish_reason: "stop",
      logprobs: null,
      message: { role: "assistant", content: null, refusal: null, ...message },
    },
  ],
  ...extra,
});

const chunk = (choices: unknown[]): Chunk =>
  ({
    id: "chatcmpl_1",
    object: "chat.completion.chunk",
    created: 1,
    model: "gpt-test",
    choices,
  }) as Chunk;

const delta = (d: Record<string, unknown>, finish: string | null = null, index = 0) => ({
  index,
  delta: d,
  finish_reason: finish,
  logprobs: null,
});

async function collect<T>(items: AsyncIterable<T>) {
  const out: T[] = [];
  for await (const item of items) out.push(item);
  return out;
}

async function* iterate<T>(items: T[]) {
  yield* items;
}

const chatText = (chunks: Chunk[], index = 0) =>
  chunks
    .flatMap((c) => c.choices)
    .filter((c) => c.index === index)
    .map((c) => c.delta.content ?? "")
    .join("");

const quoted = patternDetector("nickname", "NICK", /Jane "JJ" Doe/);
const email = "jane@example.com";

describe("veilChat with the real SDK client", () => {
  it("sends placeholders and restores the reply", async () => {
    const key = openaiKey();
    const { client, requests } = fakeClient(() =>
      json(completion({ content: "Emailed [[EMAIL_1]].", refusal: "Not [[EMAIL_1]]" })),
    );
    const veiled = veilChat({
      model: "gpt-test",
      messages: [{ role: "user", content: `Rotate ${key} and tell ${email}.` }],
    });
    const reply = veiled.restore(await client.chat.completions.create(veiled.params));

    const sent = JSON.stringify(requests[0]);
    expect(sent).not.toContain(email);
    expect(sent).not.toContain(key);
    expect(requests[0]?.messages).toEqual([
      { role: "system", content: placeholderNote() },
      { role: "user", content: "Rotate [[SECRET_1]] and tell [[EMAIL_1]]." },
    ]);
    expect(reply.choices[0]?.message.content).toBe(`Emailed ${email}.`);
    expect(reply.choices[0]?.message.refusal).toBe(`Not ${email}`);
  });

  it("restores tool call arguments only for allowed types, escaped for JSON", async () => {
    const { client } = fakeClient(() =>
      json(
        completion({
          tool_calls: [
            {
              id: "call_1",
              type: "function",
              function: {
                name: "send_email",
                arguments: '{"to":"[[EMAIL_1]]","name":"[[NICK_1]]","key":"[[SECRET_1]]"}',
              },
            },
            {
              id: "call_2",
              type: "custom",
              custom: { name: "note", input: "to [[EMAIL_1]] as [[NICK_1]]" },
            },
          ],
        }),
      ),
    );
    const veiled = veilChat(
      {
        model: "gpt-test",
        messages: [
          { role: "user", content: `Email ${email}, she's Jane "JJ" Doe, key ${openaiKey()}` },
        ],
      },
      { toolCallTypes: ["EMAIL", "NICK"], detectors: [quoted, ...defaultDetectors()] },
    );
    const reply = veiled.restore(await client.chat.completions.create(veiled.params));
    const [fn, custom] = reply.choices[0]?.message.tool_calls ?? [];
    expect(fn?.type === "function" && JSON.parse(fn.function.arguments)).toEqual({
      to: email,
      name: 'Jane "JJ" Doe',
      key: "[[SECRET_1]]",
    });
    // Custom tool input is free text, so nothing is escaped.
    expect(custom?.type === "custom" && custom.custom.input).toBe(`to ${email} as Jane "JJ" Doe`);
  });

  it("restores chunks from create({ stream: true }), for every choice", async () => {
    const { client } = fakeClient(() =>
      chatSse([
        chunk([
          delta({ role: "assistant", content: "" }),
          delta({ role: "assistant", content: "" }, null, 1),
        ]),
        chunk([
          delta({ content: "Writing to [[EMA" }),
          delta({ content: "Hi [[EMAIL_1" }, null, 1),
        ]),
        chunk([delta({ content: "IL_1]] now" }), delta({ content: "]]" }, null, 1)]),
        chunk([delta({}, "stop"), delta({}, "stop", 1)]),
        { ...chunk([]), usage: { prompt_tokens: 1, completion_tokens: 2, total_tokens: 3 } },
      ]),
    );
    const veiled = veilChat({
      model: "gpt-test",
      n: 2,
      messages: [{ role: "user", content: `Mail ${email}` }],
    });
    const chunks = await collect(
      veiled.restoreStream(
        await client.chat.completions.create({ ...veiled.params, stream: true }),
      ),
    );
    expect(chatText(chunks, 0)).toBe(`Writing to ${email} now`);
    expect(chatText(chunks, 1)).toBe(`Hi ${email}`);
    expect(chunks.at(-1)?.usage?.total_tokens).toBe(3);
  });

  it("works with client.chat.completions.stream()", async () => {
    const { client } = fakeClient(() =>
      chatSse([
        chunk([delta({ role: "assistant", content: "Hi [[EMAIL" })]),
        chunk([delta({ content: "_1]]" })]),
        chunk([delta({}, "stop")]),
      ]),
    );
    const veiled = veilChat({
      model: "gpt-test",
      messages: [{ role: "user", content: `I'm ${email}` }],
    });
    const stream = client.chat.completions.stream(veiled.params);
    expect(chatText(await collect(veiled.restoreStream(stream)))).toBe(`Hi ${email}`);
    const final = veiled.restore(await stream.finalChatCompletion());
    expect(final.choices[0]?.message.content).toBe(`Hi ${email}`);
  });
});

describe("veilChat streaming", () => {
  const veiled = () =>
    veilChat(
      { model: "gpt-test", messages: [{ role: "user", content: `${email} ${openaiKey()}` }] },
      { toolCallTypes: ["EMAIL"] },
    );

  it("restores split tool call arguments and flushes them at the finish", async () => {
    const chunks = await collect(
      veiled().restoreStream(
        iterate([
          chunk([
            delta({
              tool_calls: [
                {
                  index: 0,
                  id: "call_1",
                  type: "function",
                  function: { name: "send", arguments: '{"to":"[[EM' },
                },
              ],
            }),
          ]),
          chunk([
            delta({
              tool_calls: [{ index: 0, function: { arguments: 'AIL_1]]","k":"[[SECRET_1]]"}' } }],
            }),
          ]),
          chunk([
            delta({
              tool_calls: [
                {
                  index: 1,
                  id: "call_2",
                  type: "custom",
                  custom: { name: "n", input: "[[EMAIL_1" },
                },
              ],
            }),
          ]),
          chunk([delta({ tool_calls: [{ index: 1, id: "call_3" }] }, "tool_calls")]),
        ]),
      ),
    );
    const parts = new Map<number, string>();
    for (const c of chunks) {
      for (const call of c.choices[0]?.delta.tool_calls ?? []) {
        const piece = call.function?.arguments ?? call.custom?.input ?? "";
        parts.set(call.index, (parts.get(call.index) ?? "") + piece);
      }
    }
    expect(JSON.parse(parts.get(0) ?? "")).toEqual({ to: email, k: "[[SECRET_1]]" });
    // "[[EMAIL_1" never closed, so it comes out as written when the choice finishes.
    expect(parts.get(1)).toBe("[[EMAIL_1");
  });

  it("flushes held text and refusals into the finishing chunk", async () => {
    const chunks = await collect(
      veiled().restoreStream(
        iterate([
          chunk([delta({ content: "Bye [[", refusal: "No [[" })]),
          chunk([delta({ content: "x" }, "stop")]),
        ]),
      ),
    );
    expect(chatText(chunks)).toBe("Bye [[x");
    expect(chunks.map((c) => c.choices[0]?.delta.refusal ?? "").join("")).toBe("No [[");
  });

  it("sends what's held back when the stream stops without a finish_reason", async () => {
    const chunks = await collect(
      veiled().restoreStream(
        iterate([
          chunk([
            delta({ content: "To [[EMAIL_" }),
            delta({ tool_calls: [{ index: 0, function: { arguments: '{"a":"[[' } }] }, null, 1),
            delta({}, null, 2),
          ]),
        ]),
      ),
    );
    // The first chunk already sent everything up to the possible placeholders.
    expect(chunks[0]?.choices[1]?.delta.tool_calls?.[0]?.function?.arguments).toBe('{"a":"');
    expect(chunks).toHaveLength(2);
    expect(chunks[1]?.choices).toEqual([
      { index: 0, delta: { content: "[[EMAIL_" }, finish_reason: null },
      {
        index: 1,
        delta: { tool_calls: [{ index: 0, function: { arguments: "[[" } }] },
        finish_reason: null,
      },
    ]);
  });

  it("passes chunks straight through when nothing was redacted", async () => {
    const plain = veilChat({ model: "gpt-test", messages: [{ role: "user", content: "hello" }] });
    const input = [chunk([delta({ content: "[[EMAIL_1]]" }, "stop")])];
    expect(await collect(plain.restoreStream(iterate(input)))).toEqual(input);
  });

  it("does nothing extra for an empty stream", async () => {
    expect(await collect(veiled().restoreStream(iterate<Chunk>([])))).toEqual([]);
  });
});

describe("veilChat requests", () => {
  it("covers every message that carries text", () => {
    const veiled = veilChat({
      model: "gpt-test",
      prediction: { type: "content", content: [{ type: "text", text: email }] },
      messages: [
        { role: "developer", content: [{ type: "text", text: `Dev ${email}` }] },
        { role: "system", content: `Sys ${email}` },
        {
          role: "user",
          content: [
            { type: "text", text: `I'm ${email}` },
            { type: "image_url", image_url: { url: "https://example.com/a.png" } },
          ],
        },
        {
          role: "assistant",
          content: [
            { type: "text", text: `Hi ${email}` },
            { type: "refusal", refusal: `Not for ${email}` },
          ],
          refusal: email,
          function_call: { name: "old", arguments: JSON.stringify({ to: email }) },
          tool_calls: [
            {
              id: "c1",
              type: "function",
              function: { name: "send", arguments: JSON.stringify({ to: [email, 1] }) },
            },
            {
              id: "c2",
              type: "function",
              function: { name: "raw", arguments: `not json ${email}` },
            },
            { id: "c3", type: "custom", custom: { name: "note", input: `for ${email}` } },
          ],
        },
        { role: "assistant", content: `Plain ${email}` },
        { role: "assistant", content: null },
        { role: "tool", tool_call_id: "c1", content: [{ type: "text", text: `Sent to ${email}` }] },
        { role: "tool", tool_call_id: "c2", content: `Done ${email}` },
        { role: "function", name: "old", content: email },
        { role: "function", name: "old", content: null },
      ],
    });
    const sent = JSON.stringify(veiled.params);
    expect(sent).not.toContain(email);
    expect(sent).toContain("https://example.com/a.png");
    expect(veiled.params.messages[0]).toEqual({
      role: "developer",
      content: [
        { type: "text", text: placeholderNote() },
        { type: "text", text: "Dev [[EMAIL_1]]" },
      ],
    });
    const assistant = veiled.params.messages[3];
    expect(assistant?.role === "assistant" && assistant.tool_calls?.[0]).toMatchObject({
      function: { arguments: '{"to":["[[EMAIL_1]]",1]}' },
    });
    expect(veiled.params.prediction?.content).toEqual([{ type: "text", text: "[[EMAIL_1]]" }]);
  });

  it("puts the note in front of a string system message, or leaves it out", () => {
    const messages = [
      { role: "system" as const, content: "Be brief." },
      { role: "user" as const, content: email },
    ];
    expect(veilChat({ model: "m", messages }).params.messages[0]).toEqual({
      role: "system",
      content: `${placeholderNote()}\n\nBe brief.`,
    });
    expect(veilChat({ model: "m", messages }, { note: false }).params.messages[0]).toEqual(
      messages[0],
    );
    expect(veilChat({ model: "m", messages }, { note: "Custom." }).params.messages[0]).toEqual({
      role: "system",
      content: "Custom.\n\nBe brief.",
    });
    const prediction = veilChat({
      model: "m",
      prediction: { type: "content", content: email },
      messages,
    }).params.prediction;
    expect(prediction?.content).toBe("[[EMAIL_1]]");
  });

  it("returns the params untouched and the reply as is when nothing was found", () => {
    const params = { model: "m", messages: [{ role: "user" as const, content: "hello" }] };
    const veiled = veilChat(params);
    expect(veiled.params).toEqual(params);
    const reply = completion({ content: "[[EMAIL_1]]" }) as OpenAI.Chat.ChatCompletion;
    expect(veiled.restore(reply)).toBe(reply);
  });

  it("escapes restored text for JSON output", () => {
    const veiled = veilChat(
      {
        model: "m",
        response_format: { type: "json_object" },
        messages: [{ role: "user", content: `Jane "JJ" Doe` }],
      },
      { detectors: [quoted] },
    );
    const reply = veiled.restore(
      completion({ content: '{"name":"[[NICK_1]]"}' }) as OpenAI.Chat.ChatCompletion,
    );
    expect(JSON.parse(reply.choices[0]?.message.content ?? "")).toEqual({ name: 'Jane "JJ" Doe' });
  });

  it("keeps placeholders stable across calls that share a vault", () => {
    const vault = new Vault();
    const first = veilChat({ model: "m", messages: [{ role: "user", content: email }] }, { vault });
    const second = veilChat(
      { model: "m", messages: [{ role: "user", content: `again ${email} and bob@example.com` }] },
      { vault, note: false },
    );
    expect(first.vault).toBe(vault);
    expect(second.params.messages[0]).toEqual({
      role: "user",
      content: "again [[EMAIL_1]] and [[EMAIL_2]]",
    });
  });

  it("only restores the text types it's told to", () => {
    const veiled = veilChat(
      { model: "m", messages: [{ role: "user", content: `${email} ${openaiKey()}` }] },
      { textTypes: ["EMAIL"] },
    );
    const reply = veiled.restore(
      completion({ content: "[[EMAIL_1]] [[SECRET_1]]" }) as OpenAI.Chat.ChatCompletion,
    );
    expect(reply.choices[0]?.message.content).toBe(`${email} [[SECRET_1]]`);
  });
});

const responseOf = (output: unknown[], extra: Record<string, unknown> = {}) => ({
  id: "resp_1",
  object: "response",
  created_at: 1,
  status: "completed",
  model: "gpt-test",
  output,
  instructions: null,
  error: null,
  incomplete_details: null,
  metadata: {},
  parallel_tool_calls: true,
  temperature: 1,
  tool_choice: "auto",
  tools: [],
  top_p: 1,
  ...extra,
});

const outputMessage = (text: string, id = "msg_1") => ({
  type: "message",
  id,
  role: "assistant",
  status: "completed",
  content: [{ type: "output_text", text, annotations: [] }],
});

const textOf = (events: ResponseEvent[]) =>
  events.map((e) => (e.type === "response.output_text.delta" ? e.delta : "")).join("");

describe("veilResponses with the real SDK client", () => {
  it("sends placeholders and restores the reply, output_text included", async () => {
    const key = openaiKey();
    const { client, requests } = fakeClient(() =>
      json(
        responseOf([
          {
            type: "reasoning",
            id: "rs_1",
            summary: [{ type: "summary_text", text: "user is [[EMAIL_1]]" }],
          },
          outputMessage("Emailed [[EMAIL_1]]."),
          {
            type: "message",
            id: "msg_2",
            role: "assistant",
            status: "completed",
            content: [{ type: "refusal", refusal: "Won't share [[EMAIL_1]]" }],
          },
        ]),
      ),
    );
    const veiled = veilResponses({
      model: "gpt-test",
      instructions: "Help the user.",
      input: `Rotate ${key} and tell ${email}.`,
    });
    const reply = veiled.restore(await client.responses.create(veiled.params));

    const sent = JSON.stringify(requests[0]);
    expect(sent).not.toContain(email);
    expect(sent).not.toContain(key);
    expect(requests[0]?.instructions).toBe(`${placeholderNote()}\n\nHelp the user.`);
    expect(reply.output_text).toBe(`Emailed ${email}.`);
    expect(reply.output[1]).toMatchObject({ content: [{ text: `Emailed ${email}.` }] });
    expect(reply.output[2]).toMatchObject({ content: [{ refusal: `Won't share ${email}` }] });
    // Reasoning is left as the model wrote it.
    expect(JSON.stringify(reply.output[0])).toContain("[[EMAIL_1]]");
  });

  it("restores function and custom tool calls only for allowed types", async () => {
    const { client } = fakeClient(() =>
      json(
        responseOf([
          {
            type: "function_call",
            id: "fc_1",
            call_id: "call_1",
            name: "send",
            arguments: '{"to":"[[EMAIL_1]]","name":"[[NICK_1]]","k":"[[SECRET_1]]"}',
            status: "completed",
          },
          {
            type: "custom_tool_call",
            id: "ct_1",
            call_id: "call_2",
            name: "note",
            input: "as [[NICK_1]]",
          },
          {
            type: "web_search_call",
            id: "ws_1",
            status: "completed",
            action: { type: "search", query: "[[EMAIL_1]]" },
          },
        ]),
      ),
    );
    const veiled = veilResponses(
      { model: "gpt-test", input: `Email ${email}, she's Jane "JJ" Doe, key ${openaiKey()}` },
      { toolCallTypes: ["EMAIL", "NICK"], detectors: [quoted, ...defaultDetectors()] },
    );
    const reply = veiled.restore(await client.responses.create(veiled.params));
    const [fn, custom, search] = reply.output;
    expect(fn?.type === "function_call" && JSON.parse(fn.arguments)).toEqual({
      to: email,
      name: 'Jane "JJ" Doe',
      k: "[[SECRET_1]]",
    });
    expect(custom?.type === "custom_tool_call" && custom.input).toBe('as Jane "JJ" Doe');
    expect(JSON.stringify(search)).toContain("[[EMAIL_1]]");
  });

  it("restores stream events and works with client.responses.stream()", async () => {
    const events = streamEvents();
    const { client } = fakeClient(() => eventSse(events));
    const veiled = veilResponses(
      { model: "gpt-test", input: `Mail ${email}` },
      { toolCallTypes: ["EMAIL"] },
    );
    const stream = client.responses.stream(veiled.params);
    const out = await collect(veiled.restoreStream(stream));

    expect(textOf(out)).toBe(`Writing to ${email} now`);
    const args = out
      .map((e) => (e.type === "response.function_call_arguments.delta" ? e.delta : ""))
      .join("");
    expect(JSON.parse(args)).toEqual({ to: email });
    expect(out.find((e) => e.type === "response.output_text.done")).toMatchObject({
      text: `Writing to ${email} now`,
    });
    expect(out.find((e) => e.type === "response.function_call_arguments.done")).toMatchObject({
      arguments: `{"to":"${email}"}`,
    });
    expect(out.find((e) => e.type === "response.content_part.done")).toMatchObject({
      part: { text: `Writing to ${email} now` },
    });
    const done = out.filter((e) => e.type === "response.output_item.done");
    expect(done[0]).toMatchObject({ item: { content: [{ text: `Writing to ${email} now` }] } });
    expect(out.at(-1)).toMatchObject({
      type: "response.completed",
      response: { output: [{ content: [{ text: `Writing to ${email} now` }] }, {}] },
    });

    const final = veiled.restore(await stream.finalResponse());
    expect(final.output_text).toBe(`Writing to ${email} now`);
  });
});

/** A realistic event sequence: one message streamed in pieces, then one function call. */
function streamEvents(): ResponseEvent[] {
  let n = 0;
  const seq = () => n++;
  const message = (text: string, status = "completed") => ({
    ...outputMessage(text),
    status,
    content: text === "" ? [] : [{ type: "output_text", text, annotations: [] }],
  });
  const call = (args: string, status = "completed") => ({
    type: "function_call",
    id: "fc_1",
    call_id: "call_1",
    name: "send",
    arguments: args,
    status,
  });
  const full = "Writing to [[EMAIL_1]] now";
  return [
    {
      type: "response.created",
      sequence_number: seq(),
      response: responseOf([], { status: "in_progress" }),
    },
    {
      type: "response.output_item.added",
      sequence_number: seq(),
      output_index: 0,
      item: message("", "in_progress"),
    },
    {
      type: "response.content_part.added",
      sequence_number: seq(),
      item_id: "msg_1",
      output_index: 0,
      content_index: 0,
      part: { type: "output_text", text: "", annotations: [] },
    },
    ...["Writing to [[EMA", "IL_1]] now"].map((d) => ({
      type: "response.output_text.delta",
      sequence_number: seq(),
      item_id: "msg_1",
      output_index: 0,
      content_index: 0,
      delta: d,
      logprobs: [],
    })),
    {
      type: "response.output_text.done",
      sequence_number: seq(),
      item_id: "msg_1",
      output_index: 0,
      content_index: 0,
      text: full,
      logprobs: [],
    },
    {
      type: "response.content_part.done",
      sequence_number: seq(),
      item_id: "msg_1",
      output_index: 0,
      content_index: 0,
      part: { type: "output_text", text: full, annotations: [] },
    },
    {
      type: "response.output_item.done",
      sequence_number: seq(),
      output_index: 0,
      item: message(full),
    },
    {
      type: "response.output_item.added",
      sequence_number: seq(),
      output_index: 1,
      item: call("", "in_progress"),
    },
    ...['{"to":"[[EMAIL', '_1]]"}'].map((d) => ({
      type: "response.function_call_arguments.delta",
      sequence_number: seq(),
      item_id: "fc_1",
      output_index: 1,
      delta: d,
    })),
    {
      type: "response.function_call_arguments.done",
      sequence_number: seq(),
      item_id: "fc_1",
      output_index: 1,
      arguments: '{"to":"[[EMAIL_1]]"}',
    },
    {
      type: "response.output_item.done",
      sequence_number: seq(),
      output_index: 1,
      item: call('{"to":"[[EMAIL_1]]"}'),
    },
    {
      type: "response.completed",
      sequence_number: seq(),
      response: responseOf([message(full), call('{"to":"[[EMAIL_1]]"}')]),
    },
  ] as ResponseEvent[];
}

describe("veilResponses streaming", () => {
  const veiled = () =>
    veilResponses({ model: "m", input: `${email} ${openaiKey()}` }, { toolCallTypes: ["EMAIL"] });

  it("flushes a held tail before the done event, with the done event's sequence number", async () => {
    const out = await collect(
      veiled().restoreStream(
        iterate([
          {
            type: "response.output_text.delta",
            sequence_number: 1,
            item_id: "m",
            output_index: 0,
            content_index: 0,
            delta: "To [[EM",
            logprobs: [],
          },
          {
            type: "response.output_text.done",
            sequence_number: 2,
            item_id: "m",
            output_index: 0,
            content_index: 0,
            text: "To [[EM",
            logprobs: [],
          },
          {
            type: "response.refusal.delta",
            sequence_number: 3,
            item_id: "m",
            output_index: 0,
            content_index: 1,
            delta: "No [[EMAIL_1]] [[",
          },
          {
            type: "response.refusal.done",
            sequence_number: 4,
            item_id: "m",
            output_index: 0,
            content_index: 1,
            refusal: "No [[EMAIL_1]] [[",
          },
          {
            type: "response.custom_tool_call_input.delta",
            sequence_number: 5,
            item_id: "c",
            output_index: 1,
            delta: "[[EMAIL_1]] [[SECRET_1",
          },
          {
            type: "response.custom_tool_call_input.done",
            sequence_number: 6,
            item_id: "c",
            output_index: 1,
            input: "[[EMAIL_1]] [[SECRET_1]]",
          },
          {
            type: "response.content_part.done",
            sequence_number: 7,
            item_id: "m",
            output_index: 0,
            content_index: 1,
            part: { type: "refusal", refusal: "No [[EMAIL_1]]" },
          },
          {
            type: "response.content_part.done",
            sequence_number: 8,
            item_id: "r",
            output_index: 2,
            content_index: 0,
            part: { type: "reasoning_text", text: "[[EMAIL_1]]" },
          },
          {
            type: "response.output_text.annotation.added",
            sequence_number: 9,
            item_id: "m",
            output_index: 0,
            content_index: 0,
            annotation_index: 0,
            annotation: {},
          },
        ] as ResponseEvent[]),
      ),
    );
    expect(out.map((e) => e.sequence_number)).toEqual([1, 2, 2, 3, 4, 4, 5, 6, 6, 7, 8, 9]);
    expect(out[1]).toMatchObject({ type: "response.output_text.delta", delta: "[[EM" });
    expect(out[3]).toMatchObject({ type: "response.refusal.delta", delta: `No ${email} ` });
    expect(out[4]).toMatchObject({ type: "response.refusal.delta", delta: "[[" });
    expect(out[5]).toMatchObject({ type: "response.refusal.done", refusal: `No ${email} [[` });
    // Custom tool input only gets EMAIL back, and the unfinished [[SECRET_1 is held to the end.
    expect(out[6]).toMatchObject({ delta: `${email} ` });
    expect(out[7]).toMatchObject({
      type: "response.custom_tool_call_input.delta",
      delta: "[[SECRET_1",
    });
    expect(out[8]).toMatchObject({ input: `${email} [[SECRET_1]]` });
    expect(out[9]).toMatchObject({ part: { refusal: `No ${email}` } });
    expect(out[10]).toMatchObject({ part: { text: "[[EMAIL_1]]" } });
  });

  it("sends what's held back when the stream stops early", async () => {
    const out = await collect(
      veiled().restoreStream(
        iterate([
          {
            type: "response.function_call_arguments.delta",
            sequence_number: 4,
            item_id: "f",
            output_index: 0,
            delta: '{"a":"[[EMAIL_',
          },
        ] as ResponseEvent[]),
      ),
    );
    expect(out.map((e) => (e as { delta: string }).delta)).toEqual(['{"a":"', "[[EMAIL_"]);
    expect(out[1]?.sequence_number).toBe(4);
  });

  it("passes events straight through when nothing was redacted", async () => {
    const plain = veilResponses({ model: "m", input: "hello" });
    const input = streamEvents();
    expect(await collect(plain.restoreStream(iterate(input)))).toEqual(input);
  });
});

describe("veilResponses requests", () => {
  it("covers every input item that carries text", () => {
    const veiled = veilResponses({
      model: "m",
      prompt: {
        id: "pmpt_1",
        variables: {
          who: email,
          note: { type: "input_text", text: `for ${email}` },
          pic: { type: "input_image", image_url: "https://example.com/a.png", detail: "auto" },
        },
      },
      input: [
        { role: "user", content: `I'm ${email}` },
        { role: "developer", content: [{ type: "input_text", text: `Dev ${email}` }] },
        {
          type: "message",
          role: "user",
          content: [
            { type: "input_text", text: email },
            { type: "input_image", image_url: "https://example.com/b.png", detail: "auto" },
          ],
        },
        {
          type: "message",
          id: "msg_1",
          role: "assistant",
          status: "completed",
          content: [
            { type: "output_text", text: `Hi ${email}`, annotations: [] },
            { type: "refusal", refusal: `Not ${email}` },
          ],
        },
        {
          type: "function_call",
          call_id: "c1",
          name: "send",
          arguments: JSON.stringify({ to: email }),
        },
        { type: "function_call_output", call_id: "c1", output: `Sent ${email}` },
        {
          type: "function_call_output",
          call_id: "c2",
          output: [
            { type: "input_text", text: email },
            { type: "input_image", image_url: "https://example.com/c.png" },
          ],
        },
        { type: "custom_tool_call", call_id: "c3", name: "note", input: email },
        { type: "custom_tool_call_output", call_id: "c3", output: email },
        {
          type: "reasoning",
          id: "rs_1",
          summary: [{ type: "summary_text", text: "[[EMAIL_1]] stays" }],
        },
      ],
    });
    const sent = JSON.stringify(veiled.params);
    expect(sent).not.toContain(email);
    expect(sent).toContain("https://example.com/c.png");
    // The request had no instructions, so the note becomes them.
    expect((veiled.params as OpenAI.Responses.ResponseCreateParams).instructions).toBe(
      placeholderNote(),
    );
    expect(veiled.params.prompt?.variables?.pic).toMatchObject({ type: "input_image" });
  });

  it("redacts string instructions, keeps the note optional, and handles no input", () => {
    const veiled = veilResponses(
      { model: "m", instructions: `Owner is ${email}` },
      { note: false },
    );
    expect(veiled.params.instructions).toBe("Owner is [[EMAIL_1]]");
    const empty = veilResponses({ model: "m", instructions: "" });
    expect(empty.params.instructions).toBe("");
  });

  it("returns the reply as is when nothing was found", () => {
    const veiled = veilResponses({ model: "m", input: "hello" });
    const reply = responseOf([
      outputMessage("[[EMAIL_1]]"),
    ]) as unknown as OpenAI.Responses.Response;
    expect(veiled.restore(reply)).toBe(reply);
  });

  it("escapes restored text for JSON output and keeps a shared vault", () => {
    const vault = new Vault();
    veilResponses({ model: "m", input: email }, { vault });
    const veiled = veilResponses(
      {
        model: "m",
        previous_response_id: "resp_0",
        input: `Jane "JJ" Doe`,
        text: { format: { type: "json_object" } },
      },
      { vault, detectors: [quoted] },
    );
    const reply = veiled.restore(
      responseOf([
        outputMessage('{"who":"[[NICK_1]]","mail":"[[EMAIL_1]]"}'),
      ]) as unknown as OpenAI.Responses.Response,
    );
    const part = reply.output[0]?.type === "message" ? reply.output[0].content[0] : undefined;
    expect(JSON.parse(part?.type === "output_text" ? part.text : "")).toEqual({
      who: 'Jane "JJ" Doe',
      mail: email,
    });
  });
});
