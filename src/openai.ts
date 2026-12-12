// Helpers for the OpenAI TypeScript SDK (openai 7.x): Chat Completions and the
// Responses API. Chat Completions also covers the many servers that copy its
// shape, like Ollama, vLLM or LM Studio.
//
// Only types come from the SDK, so this file adds no runtime dependency.

import type OpenAI from "openai";
import type { Detector } from "./detectors.js";
import { mapJsonText } from "./json.js";
import { resolveNote } from "./note.js";
import { redact } from "./redact.js";
import {
  escapeJsonString,
  type PlaceholderFormat,
  type RestoreOptions,
  type StreamRestorer,
  Vault,
} from "./vault.js";

type MapText = (text: string) => string;

type ChatParams = OpenAI.Chat.ChatCompletionCreateParams;
type ChatMessage = OpenAI.Chat.ChatCompletionMessageParam;
type ChatCompletion = OpenAI.Chat.ChatCompletion;
type ChatChunk = OpenAI.Chat.ChatCompletionChunk;
type ChatToolCall = OpenAI.Chat.ChatCompletionMessageToolCall;
type ChunkChoice = ChatChunk["choices"][number];
type ChunkDelta = ChunkChoice["delta"];
type ChunkToolCall = NonNullable<ChunkDelta["tool_calls"]>[number];

type ResponseParams = OpenAI.Responses.ResponseCreateParams;
type ResponseInputItem = OpenAI.Responses.ResponseInputItem;
type ResponseOutputItem = OpenAI.Responses.ResponseOutputItem;
type Response = OpenAI.Responses.Response;
type ResponseEvent = OpenAI.Responses.ResponseStreamEvent;

export interface VeilOptions {
  /** What to look for. Defaults to the same set `redact` uses. */
  readonly detectors?: readonly Detector[];
  /** Placeholder format. Defaults to `[[TYPE_N]]`. Ignored when you pass a `vault`. */
  readonly format?: PlaceholderFormat;
  /** Placeholder types to put back in text. Defaults to all of them. */
  readonly textTypes?: readonly string[];
  /**
   * Placeholder types to put back in tool call arguments, like `["EMAIL"]`.
   * Defaults to none, so a prompt injection can't steer a secret into a tool call.
   */
  readonly toolCallTypes?: readonly string[];
  /**
   * A note explaining the placeholders, put at the start of the system prompt
   * (or the instructions, for the Responses API) when something was redacted.
   * On by default with `placeholderNote()`. Pass a string to use your own text,
   * or `false` to leave the prompt alone.
   */
  readonly note?: boolean | string;
  /**
   * The vault to use. By default each call makes a new one, which is right when
   * you send the whole conversation every time. Pass one in when the server
   * keeps the conversation for you (`previous_response_id` or `conversation`),
   * so earlier placeholders still have their values. Seal it between requests.
   */
  readonly vault?: Vault;
}

export interface VeiledChat<P extends ChatParams> {
  /** A redacted copy of the params. Send this instead of the original. */
  readonly params: P;
  /** The vault holding this request's values. */
  readonly vault: Vault;
  /** A copy of a completion with the values put back. */
  restore(completion: ChatCompletion): ChatCompletion;
  /**
   * Chunks with the values put back, for `create({ stream: true })` or the
   * `client.chat.completions.stream()` helper. A placeholder split across
   * chunks comes back whole.
   */
  restoreStream(chunks: AsyncIterable<ChatChunk>): AsyncGenerator<ChatChunk>;
}

export interface VeiledResponse<P extends ResponseParams> {
  /** A redacted copy of the params. Send this instead of the original. */
  readonly params: P;
  /** The vault holding this request's values. */
  readonly vault: Vault;
  /** A copy of a response with the values put back, `output_text` included. */
  restore(response: Response): Response;
  /**
   * Stream events with the values put back, for `create({ stream: true })` or
   * the `client.responses.stream()` helper. A placeholder split across deltas
   * comes back whole.
   */
  restoreStream(events: AsyncIterable<ResponseEvent>): AsyncGenerator<ResponseEvent>;
}

interface Restore {
  readonly vault: Vault;
  /** For text a person reads. */
  readonly text: RestoreOptions;
  /** For tool arguments that are JSON text. */
  readonly toolJson: RestoreOptions;
  /** For free-form tool input, like a custom tool's. */
  readonly toolRaw: RestoreOptions;
}

/**
 * Redacts a Chat Completions request and gives you what you need to restore the
 * reply. Covers system, developer, user, assistant and tool messages, tool call
 * arguments and predicted output. Images, audio and files pass through as they are.
 */
export function veilChat<P extends ChatParams>(
  params: P,
  options: VeilOptions = {},
): VeiledChat<P> {
  const { vault, redactText } = setup(options, (fn) => mapChatParams(params, fn));
  let veiled = mapChatParams(params, redactText);
  const note = resolveNote(options.note, vault.format);
  if (note !== undefined && vault.size > 0) veiled = withChatNote(veiled, note);

  const format = params.response_format?.type;
  const r = restoreOptions(vault, options, format === "json_schema" || format === "json_object");
  return {
    params: veiled,
    vault,
    restore(completion) {
      if (vault.size === 0) return completion;
      return {
        ...completion,
        choices: completion.choices.map((choice) => ({
          ...choice,
          message: restoreChatMessage(choice.message, r),
        })),
      };
    },
    restoreStream(chunks) {
      return restoreChunks(chunks, r);
    },
  };
}

/**
 * Redacts a Responses API request and gives you what you need to restore the
 * reply. Covers the instructions, input messages, function and custom tool
 * calls and their outputs, and prompt variables. Reasoning items, images,
 * files and built-in tool items pass through untouched.
 */
export function veilResponses<P extends ResponseParams>(
  params: P,
  options: VeilOptions = {},
): VeiledResponse<P> {
  const { vault, redactText } = setup(options, (fn) => mapResponseParams(params, fn));
  let veiled = mapResponseParams(params, redactText);
  const note = resolveNote(options.note, vault.format);
  if (note !== undefined && vault.size > 0) veiled = withInstructionsNote(veiled, note);

  const format = params.text?.format?.type;
  const r = restoreOptions(vault, options, format === "json_schema" || format === "json_object");
  return {
    params: veiled,
    vault,
    restore(response) {
      if (vault.size === 0) return response;
      return restoreResponse(response, r);
    },
    restoreStream(events) {
      return restoreEvents(events, r);
    },
  };
}

/**
 * Picks the vault and makes the function that redacts one string with it.
 * `readAll` is called first to collect every string in the request, so a new
 * placeholder can't clash with text that's already in the conversation.
 */
function setup(options: VeilOptions, readAll: (fn: MapText) => unknown) {
  const vault = options.vault ?? new Vault(options.format);
  const seen: string[] = [];
  readAll((text) => {
    seen.push(text);
    return text;
  });
  const context = seen.join("\n");
  const redactText: MapText = (text) =>
    redact(text, {
      vault,
      context,
      ...(options.detectors === undefined ? {} : { detectors: options.detectors }),
    }).text;
  return { vault, redactText };
}

function restoreOptions(vault: Vault, options: VeilOptions, json: boolean): Restore {
  const tool = options.toolCallTypes ?? [];
  return {
    vault,
    text: {
      ...(options.textTypes === undefined ? {} : { types: options.textTypes }),
      ...(json ? { encode: escapeJsonString } : {}),
    },
    // Arguments are JSON text, so a restored value is escaped to stay inside its string.
    toolJson: { types: tool, encode: escapeJsonString },
    toolRaw: { types: tool },
  };
}

// Chat Completions: request

function mapChatParams<P extends ChatParams>(params: P, fn: MapText): P {
  const out: P = { ...params, messages: params.messages.map((m) => mapChatMessage(m, fn)) };
  if (params.prediction) {
    const { content } = params.prediction;
    out.prediction = {
      ...params.prediction,
      content:
        typeof content === "string"
          ? fn(content)
          : content.map((p) => ({ ...p, text: fn(p.text) })),
    };
  }
  return out;
}

function mapChatMessage(message: ChatMessage, fn: MapText): ChatMessage {
  switch (message.role) {
    case "system":
    case "developer":
    case "tool": {
      const { content } = message;
      return {
        ...message,
        content:
          typeof content === "string"
            ? fn(content)
            : content.map((p) => ({ ...p, text: fn(p.text) })),
      };
    }
    case "user": {
      const { content } = message;
      return {
        ...message,
        content:
          typeof content === "string"
            ? fn(content)
            : content.map((p) => (p.type === "text" ? { ...p, text: fn(p.text) } : p)),
      };
    }
    case "assistant": {
      const out = { ...message };
      const { content } = message;
      if (typeof content === "string") out.content = fn(content);
      else if (Array.isArray(content)) {
        out.content = content.map((p) =>
          p.type === "text" ? { ...p, text: fn(p.text) } : { ...p, refusal: fn(p.refusal) },
        );
      }
      if (typeof message.refusal === "string") out.refusal = fn(message.refusal);
      if (message.tool_calls)
        out.tool_calls = message.tool_calls.map((call) => mapToolCall(call, fn));
      if (message.function_call) {
        out.function_call = {
          ...message.function_call,
          arguments: mapJsonText(message.function_call.arguments, fn),
        };
      }
      return out;
    }
    case "function":
      return { ...message, content: message.content === null ? null : fn(message.content) };
  }
}

function mapToolCall(call: ChatToolCall, fn: MapText): ChatToolCall {
  if (call.type === "function") {
    return {
      ...call,
      function: { ...call.function, arguments: mapJsonText(call.function.arguments, fn) },
    };
  }
  return { ...call, custom: { ...call.custom, input: fn(call.custom.input) } };
}

function withChatNote<P extends ChatParams>(params: P, note: string): P {
  const [first, ...rest] = params.messages;
  if (first?.role === "system" || first?.role === "developer") {
    const content =
      typeof first.content === "string"
        ? `${note}\n\n${first.content}`
        : [{ type: "text" as const, text: note }, ...first.content];
    return { ...params, messages: [{ ...first, content }, ...rest] };
  }
  return { ...params, messages: [{ role: "system", content: note }, ...params.messages] };
}

// Chat Completions: reply

function restoreChatMessage(
  message: OpenAI.Chat.ChatCompletionMessage,
  r: Restore,
): OpenAI.Chat.ChatCompletionMessage {
  const out = { ...message };
  if (typeof message.content === "string") out.content = r.vault.restore(message.content, r.text);
  if (typeof message.refusal === "string") out.refusal = r.vault.restore(message.refusal, r.text);
  if (message.tool_calls) {
    out.tool_calls = message.tool_calls.map((call) =>
      call.type === "function"
        ? {
            ...call,
            function: {
              ...call.function,
              arguments: r.vault.restore(call.function.arguments, r.toolJson),
            },
          }
        : {
            ...call,
            custom: { ...call.custom, input: r.vault.restore(call.custom.input, r.toolRaw) },
          },
    );
  }
  return out;
}

interface ToolStream {
  kind: "function" | "custom";
  restorer: StreamRestorer;
}

interface ChoiceStream {
  content?: StreamRestorer;
  refusal?: StreamRestorer;
  tools: Map<number, ToolStream>;
}

async function* restoreChunks(
  chunks: AsyncIterable<ChatChunk>,
  r: Restore,
): AsyncGenerator<ChatChunk> {
  if (r.vault.size === 0) {
    yield* chunks;
    return;
  }
  const open = new Map<number, ChoiceStream>();
  const stateFor = (index: number): ChoiceStream => {
    let state = open.get(index);
    if (state === undefined) {
      state = { tools: new Map() };
      open.set(index, state);
    }
    return state;
  };
  let last: ChatChunk | undefined;

  for await (const chunk of chunks) {
    last = chunk;
    yield {
      ...chunk,
      choices: chunk.choices.map((choice) => {
        const state = stateFor(choice.index);
        const delta = restoreDelta(choice.delta, state, r);
        if (choice.finish_reason === null) return { ...choice, delta };
        open.delete(choice.index);
        return { ...choice, delta: flushInto(delta, state) };
      }),
    };
  }

  // The stream ended without a finish_reason for some choices, so send what they still hold.
  if (last === undefined || open.size === 0) return;
  const choices: ChunkChoice[] = [];
  for (const [index, state] of open) {
    const delta = flushInto({}, state);
    if (Object.keys(delta).length > 0) choices.push({ index, delta, finish_reason: null });
  }
  if (choices.length > 0) {
    yield { id: last.id, object: last.object, created: last.created, model: last.model, choices };
  }
}

function restoreDelta(delta: ChunkDelta, state: ChoiceStream, r: Restore): ChunkDelta {
  const out = { ...delta };
  if (typeof delta.content === "string") {
    state.content ??= r.vault.restorer(r.text);
    out.content = state.content.push(delta.content);
  }
  if (typeof delta.refusal === "string") {
    state.refusal ??= r.vault.restorer(r.text);
    out.refusal = state.refusal.push(delta.refusal);
  }
  if (delta.tool_calls) {
    out.tool_calls = delta.tool_calls.map((call) => {
      let tool = state.tools.get(call.index);
      if (tool === undefined) {
        const kind = call.type === "custom" || call.custom !== undefined ? "custom" : "function";
        tool = { kind, restorer: r.vault.restorer(kind === "custom" ? r.toolRaw : r.toolJson) };
        state.tools.set(call.index, tool);
      }
      if (call.function?.arguments !== undefined) {
        return {
          ...call,
          function: { ...call.function, arguments: tool.restorer.push(call.function.arguments) },
        };
      }
      if (call.custom?.input !== undefined) {
        return {
          ...call,
          custom: { ...call.custom, input: tool.restorer.push(call.custom.input) },
        };
      }
      return call;
    });
  }
  return out;
}

/** Adds whatever the choice's restorers still hold to `delta`. */
function flushInto(delta: ChunkDelta, state: ChoiceStream): ChunkDelta {
  const out = { ...delta };
  const content = state.content?.end() ?? "";
  if (content !== "") out.content = (out.content ?? "") + content;
  const refusal = state.refusal?.end() ?? "";
  if (refusal !== "") out.refusal = (out.refusal ?? "") + refusal;
  const calls = [...(out.tool_calls ?? [])];
  for (const [index, tool] of state.tools) {
    const rest = tool.restorer.end();
    if (rest === "") continue;
    const at = calls.findIndex((call) => call.index === index);
    const existing = calls[at];
    calls.splice(
      at === -1 ? calls.length : at,
      at === -1 ? 0 : 1,
      appendTool(existing, index, tool.kind, rest),
    );
  }
  if (calls.length > 0) out.tool_calls = calls;
  return out;
}

function appendTool(
  call: ChunkToolCall | undefined,
  index: number,
  kind: ToolStream["kind"],
  rest: string,
): ChunkToolCall {
  if (kind === "custom") {
    return {
      ...call,
      index,
      custom: { ...call?.custom, input: (call?.custom?.input ?? "") + rest },
    };
  }
  return {
    ...call,
    index,
    function: { ...call?.function, arguments: (call?.function?.arguments ?? "") + rest },
  };
}

// Responses API: request

function mapResponseParams<P extends ResponseParams>(params: P, fn: MapText): P {
  const out: P = { ...params };
  if (typeof params.instructions === "string") out.instructions = fn(params.instructions);
  if (typeof params.input === "string") out.input = fn(params.input);
  else if (Array.isArray(params.input))
    out.input = params.input.map((item) => mapInputItem(item, fn));
  if (params.prompt?.variables) {
    out.prompt = {
      ...params.prompt,
      variables: Object.fromEntries(
        Object.entries(params.prompt.variables).map(([key, value]) => [
          key,
          typeof value === "string"
            ? fn(value)
            : value.type === "input_text"
              ? { ...value, text: fn(value.text) }
              : value,
        ]),
      ),
    };
  }
  return out;
}

function mapInputItem(item: ResponseInputItem, fn: MapText): ResponseInputItem {
  if ("role" in item && "content" in item) {
    // A message: from the user, the system, or an earlier assistant turn.
    const { content } = item;
    if (typeof content === "string") return { ...item, content: fn(content) } as ResponseInputItem;
    return {
      ...item,
      content: content.map((part) => mapContentPart(part, fn)),
    } as ResponseInputItem;
  }
  switch (item.type) {
    case "function_call":
      return { ...item, arguments: mapJsonText(item.arguments, fn) };
    case "custom_tool_call":
      return { ...item, input: fn(item.input) };
    case "function_call_output":
    case "custom_tool_call_output": {
      const { output } = item;
      if (typeof output === "string") return { ...item, output: fn(output) };
      return {
        ...item,
        output: output.map((part) =>
          part.type === "input_text" ? { ...part, text: fn(part.text) } : part,
        ),
      } as ResponseInputItem;
    }
    default:
      // Reasoning items are encrypted, and built-in tool items belong to the provider.
      return item;
  }
}

function mapContentPart<T extends { type: string }>(part: T, fn: MapText): T {
  const p = part as { type: string; text?: string; refusal?: string };
  if ((p.type === "input_text" || p.type === "output_text") && typeof p.text === "string") {
    return { ...part, text: fn(p.text) };
  }
  if (p.type === "refusal" && typeof p.refusal === "string")
    return { ...part, refusal: fn(p.refusal) };
  return part;
}

function withInstructionsNote<P extends ResponseParams>(params: P, note: string): P {
  const { instructions } = params;
  return {
    ...params,
    instructions:
      typeof instructions === "string" && instructions !== "" ? `${note}\n\n${instructions}` : note,
  };
}

// Responses API: reply

function restoreResponse(response: Response, r: Restore): Response {
  const out = { ...response, output: response.output.map((item) => restoreItem(item, r)) };
  if (typeof response.output_text === "string") {
    out.output_text = r.vault.restore(response.output_text, r.text);
  }
  return out;
}

function restoreItem(item: ResponseOutputItem, r: Restore): ResponseOutputItem {
  switch (item.type) {
    case "message":
      return {
        ...item,
        content: item.content.map((part) =>
          part.type === "output_text"
            ? { ...part, text: r.vault.restore(part.text, r.text) }
            : { ...part, refusal: r.vault.restore(part.refusal, r.text) },
        ),
      };
    case "function_call":
      return { ...item, arguments: r.vault.restore(item.arguments, r.toolJson) };
    case "custom_tool_call":
      return { ...item, input: r.vault.restore(item.input, r.toolRaw) };
    default:
      return item;
  }
}

type DeltaEvent = Extract<
  ResponseEvent,
  {
    type:
      | "response.output_text.delta"
      | "response.refusal.delta"
      | "response.function_call_arguments.delta"
      | "response.custom_tool_call_input.delta";
  }
>;

const RESPONSE_EVENTS = new Set([
  "response.created",
  "response.in_progress",
  "response.queued",
  "response.completed",
  "response.incomplete",
  "response.failed",
]);

async function* restoreEvents(
  events: AsyncIterable<ResponseEvent>,
  r: Restore,
): AsyncGenerator<ResponseEvent> {
  if (r.vault.size === 0) {
    yield* events;
    return;
  }
  // One restorer per streamed piece of text, keyed by its kind, item and content part.
  const open = new Map<string, { restorer: StreamRestorer; template: DeltaEvent }>();

  const push = (key: string, event: DeltaEvent, options: RestoreOptions): string => {
    let entry = open.get(key);
    if (entry === undefined) {
      entry = { restorer: r.vault.restorer(options), template: event };
      open.set(key, entry);
    }
    return entry.restorer.push(event.delta);
  };

  /** A delta event carrying what the restorer for `key` still holds, if anything. */
  const flush = (key: string, sequence: number): DeltaEvent | undefined => {
    const entry = open.get(key);
    if (entry === undefined) return undefined;
    open.delete(key);
    const rest = entry.restorer.end();
    if (rest === "") return undefined;
    return { ...entry.template, delta: rest, sequence_number: sequence };
  };

  let lastSequence = 0;
  for await (const event of events) {
    lastSequence = event.sequence_number;
    switch (event.type) {
      case "response.output_text.delta":
        yield {
          ...event,
          delta: push(`text:${event.item_id}:${event.content_index}`, event, r.text),
        };
        break;
      case "response.refusal.delta":
        yield {
          ...event,
          delta: push(`refusal:${event.item_id}:${event.content_index}`, event, r.text),
        };
        break;
      case "response.function_call_arguments.delta":
        yield { ...event, delta: push(`args:${event.item_id}`, event, r.toolJson) };
        break;
      case "response.custom_tool_call_input.delta":
        yield { ...event, delta: push(`input:${event.item_id}`, event, r.toolRaw) };
        break;
      case "response.output_text.done": {
        const rest = flush(`text:${event.item_id}:${event.content_index}`, event.sequence_number);
        if (rest) yield rest;
        yield { ...event, text: r.vault.restore(event.text, r.text) };
        break;
      }
      case "response.refusal.done": {
        const rest = flush(
          `refusal:${event.item_id}:${event.content_index}`,
          event.sequence_number,
        );
        if (rest) yield rest;
        yield { ...event, refusal: r.vault.restore(event.refusal, r.text) };
        break;
      }
      case "response.function_call_arguments.done": {
        const rest = flush(`args:${event.item_id}`, event.sequence_number);
        if (rest) yield rest;
        yield { ...event, arguments: r.vault.restore(event.arguments, r.toolJson) };
        break;
      }
      case "response.custom_tool_call_input.done": {
        const rest = flush(`input:${event.item_id}`, event.sequence_number);
        if (rest) yield rest;
        yield { ...event, input: r.vault.restore(event.input, r.toolRaw) };
        break;
      }
      case "response.output_item.added":
      case "response.output_item.done":
        yield { ...event, item: restoreItem(event.item, r) };
        break;
      case "response.content_part.added":
      case "response.content_part.done": {
        const { part } = event;
        if (part.type === "output_text") {
          yield { ...event, part: { ...part, text: r.vault.restore(part.text, r.text) } };
        } else if (part.type === "refusal") {
          yield { ...event, part: { ...part, refusal: r.vault.restore(part.refusal, r.text) } };
        } else {
          yield event;
        }
        break;
      }
      default:
        if (RESPONSE_EVENTS.has(event.type) && "response" in event) {
          yield { ...event, response: restoreResponse(event.response, r) } as ResponseEvent;
        } else {
          yield event;
        }
    }
  }
  // The stream stopped early, so send whatever is still held back.
  for (const key of [...open.keys()]) {
    const rest = flush(key, lastSequence);
    if (rest) yield rest;
  }
}
