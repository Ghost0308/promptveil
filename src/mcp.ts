// Helpers for MCP servers. They keep the values a server's tools, resources and
// prompts return from ever reaching the client or its model in the clear.
//
// `veilServer` is for the official TypeScript SDK's McpServer. `veilMcp` has the
// pieces it's built from, for other server libraries. The types follow the
// shapes in the MCP spec rather than any SDK, so this adds no dependency at all.

import type { Detector } from "./detectors.js";
import { mapJson } from "./json.js";
import { redact } from "./redact.js";
import { type PlaceholderFormat, Vault } from "./vault.js";

type MapText = (text: string) => string;

export interface McpVeilOptions {
  /** What to look for. Defaults to the same set `redact` uses. */
  readonly detectors?: readonly Detector[];
  /** Placeholder format. Defaults to `[[TYPE_N]]`. Ignored when you pass a `vault`. */
  readonly format?: PlaceholderFormat;
  /** The vault to use, for example one you unsealed. Defaults to a new one. */
  readonly vault?: Vault;
}

export interface ServerVeilOptions extends McpVeilOptions {
  /**
   * Placeholder types each tool may get values back for in its arguments, by
   * tool name, like `{ send_email: ["EMAIL"] }`. Tools not listed get none.
   */
  readonly toolArgumentTypes?: { readonly [tool: string]: readonly string[] };
}

export interface ToolVeilOptions {
  /**
   * Placeholder types to put back into this tool's arguments before it runs,
   * like `["EMAIL"]`. Defaults to none, so the tool gets placeholders, and a
   * prompt injection can't steer a secret into a tool that sends it somewhere.
   */
  readonly argumentTypes?: readonly string[];
}

/** A content block from a tool result or prompt message, as in the MCP spec. */
export interface ContentLike {
  readonly type: string;
  readonly [key: string]: unknown;
}

/** A `CallToolResult`, as in the MCP spec. */
export interface ToolResultLike {
  readonly content?: readonly ContentLike[];
  readonly structuredContent?: { readonly [key: string]: unknown };
  readonly isError?: boolean;
  readonly [key: string]: unknown;
}

/** A `ReadResourceResult`, as in the MCP spec. */
export interface ResourceResultLike {
  readonly contents: readonly {
    readonly uri: string;
    readonly text?: string;
    readonly [key: string]: unknown;
  }[];
  readonly [key: string]: unknown;
}

/** A `GetPromptResult`, as in the MCP spec. */
export interface PromptResultLike {
  readonly description?: string;
  readonly messages: readonly { readonly role: string; readonly content: ContentLike }[];
  readonly [key: string]: unknown;
}

/** Any callback that returns `R`, now or later. */
// biome-ignore lint/suspicious/noExplicitAny: a wrapper has to accept whatever parameters the SDK passes.
type Handler<R> = (...params: any[]) => R | Promise<R>;

export interface McpVeil {
  /** The vault for this session. Every result redacted through here shares it. */
  readonly vault: Vault;
  /**
   * Wraps a tool handler, the callback you'd pass to `registerTool`, and gives
   * back one with the same signature that always returns a promise. Its result
   * is redacted before it's sent, and so is the message of any error it throws.
   * Placeholders in its arguments only get their values back for `argumentTypes`.
   */
  tool<F extends Handler<ToolResultLike>>(handler: F, options?: ToolVeilOptions): F;
  /** Wraps a resource read callback, the one you'd pass to `registerResource`. */
  resource<F extends Handler<ResourceResultLike>>(handler: F): F;
  /** Wraps a prompt callback, the one you'd pass to `registerPrompt`. */
  prompt<F extends Handler<PromptResultLike>>(handler: F): F;
  /** A redacted copy of a tool result. */
  redactToolResult<R extends ToolResultLike>(result: R): R;
  /** A redacted copy of a resource read result. URIs are left as they are. */
  redactResourceResult<R extends ResourceResultLike>(result: R): R;
  /** A redacted copy of a prompt result. */
  redactPromptResult<R extends PromptResultLike>(result: R): R;
  /** A copy of tool arguments with values put back for `types` only. */
  restoreArguments<T>(args: T, types?: readonly string[]): T;
}

/**
 * Makes the helpers for one MCP session. Use one per server instance: with
 * stdio that's the whole process, and with Streamable HTTP it's one per session.
 * The vault lives as long as the session, so the model can pass a placeholder
 * from one tool's result into the next tool call.
 *
 * URIs and resource names are identifiers the client sends back, so they stay
 * as they are. Titles, descriptions and all text content are redacted.
 */
export function veilMcp(options: McpVeilOptions = {}): McpVeil {
  const vault = options.vault ?? new Vault(options.format);
  const detectors = options.detectors === undefined ? {} : { detectors: options.detectors };

  /** Runs `map` twice: once to read every string, then to redact with all of them as context. */
  const redactWith = <T>(value: T, map: (value: T, fn: MapText) => T): T => {
    const seen: string[] = [];
    map(value, (text) => {
      seen.push(text);
      return text;
    });
    const context = seen.join("\n");
    return map(value, (text) => redact(text, { vault, context, ...detectors }).text);
  };

  const redactToolResult = <R extends ToolResultLike>(result: R): R =>
    redactWith(result, mapToolResult);
  const redactResourceResult = <R extends ResourceResultLike>(result: R): R =>
    redactWith(result, mapResourceResult);
  const redactPromptResult = <R extends PromptResultLike>(result: R): R =>
    redactWith(result, mapPromptResult);
  const restoreArguments = <T>(args: T, types: readonly string[] = []): T =>
    mapJson(args, (text) => vault.restore(text, { types })) as T;

  /** Redacts what a handler returns or throws. */
  const guard = async <R>(run: () => R | Promise<R>, clean: (result: R) => R): Promise<R> => {
    try {
      return clean(await run());
    } catch (error) {
      if (error instanceof Error) error.message = redactWith(error.message, (text, fn) => fn(text));
      throw error;
    }
  };

  return {
    vault,
    tool(handler, toolOptions = {}) {
      const types = toolOptions.argumentTypes ?? [];
      const wrapped = (...params: unknown[]) => {
        // With an input schema the SDK calls handler(args, extra); without one, handler(extra).
        const call =
          params.length >= 2 ? [restoreArguments(params[0], types), ...params.slice(1)] : params;
        return guard(() => handler(...call), redactToolResult);
      };
      return wrapped as typeof handler;
    },
    resource(handler) {
      const wrapped = (...params: unknown[]) =>
        guard(() => handler(...params), redactResourceResult);
      return wrapped as typeof handler;
    },
    prompt(handler) {
      const wrapped = (...params: unknown[]) => guard(() => handler(...params), redactPromptResult);
      return wrapped as typeof handler;
    },
    redactToolResult,
    redactResourceResult,
    redactPromptResult,
    restoreArguments,
  };
}

// The McpServer methods that take a callback last. The old tool(), resource() and
// prompt() forms are still there in SDK 1.x, so they're covered too.
const TOOL_METHODS = new Set(["registerTool", "tool"]);
const RESOURCE_METHODS = new Set(["registerResource", "resource"]);
const PROMPT_METHODS = new Set(["registerPrompt", "prompt"]);

/**
 * Makes an MCP server redact everything its tools, resources and prompts send,
 * and returns the same server. Call it right after creating the server, before
 * registering anything:
 *
 * ```ts
 * const server = veilServer(new McpServer(info, { instructions: placeholderNote() }), {
 *   toolArgumentTypes: { send_email: ["EMAIL"] },
 * });
 * ```
 *
 * It wraps the callbacks passed to `registerTool`, `registerResource` and
 * `registerPrompt` (and the older `tool`, `resource` and `prompt`) on that
 * object. A callback swapped in later with a registration's `update()` isn't
 * wrapped, and neither are task-based tools.
 */
export function veilServer<S extends object>(server: S, options: ServerVeilOptions = {}): S {
  const veil = veilMcp(options);
  const toolTypes = options.toolArgumentTypes ?? {};
  const methods = server as Record<string, unknown>;
  for (const method of [...TOOL_METHODS, ...RESOURCE_METHODS, ...PROMPT_METHODS]) {
    const original = methods[method];
    if (typeof original !== "function") continue;
    methods[method] = (...args: unknown[]) => {
      const callback = args.at(-1);
      if (typeof callback === "function") {
        const name = typeof args[0] === "string" ? args[0] : "";
        args[args.length - 1] = TOOL_METHODS.has(method)
          ? veil.tool(callback as Handler<ToolResultLike>, { argumentTypes: toolTypes[name] ?? [] })
          : RESOURCE_METHODS.has(method)
            ? veil.resource(callback as Handler<ResourceResultLike>)
            : veil.prompt(callback as Handler<PromptResultLike>);
      }
      return original.apply(server, args);
    };
  }
  return server;
}

function mapToolResult<R extends ToolResultLike>(result: R, fn: MapText): R {
  const out: Record<string, unknown> = { ...result };
  if (result.content) out.content = result.content.map((block) => mapContent(block, fn));
  if (result.structuredContent) out.structuredContent = mapJson(result.structuredContent, fn);
  return out as R;
}

function mapResourceResult<R extends ResourceResultLike>(result: R, fn: MapText): R {
  return {
    ...result,
    contents: result.contents.map((item) =>
      typeof item.text === "string" ? { ...item, text: fn(item.text) } : item,
    ),
  };
}

function mapPromptResult<R extends PromptResultLike>(result: R, fn: MapText): R {
  const out: Record<string, unknown> = { ...result };
  out.messages = result.messages.map((message) => ({
    ...message,
    content: mapContent(message.content, fn),
  }));
  if (typeof result.description === "string") out.description = fn(result.description);
  return out as R;
}

function mapContent(block: ContentLike, fn: MapText): ContentLike {
  switch (block.type) {
    case "text":
      return typeof block.text === "string" ? { ...block, text: fn(block.text) } : block;
    case "resource": {
      const resource = block.resource as { text?: unknown } | undefined;
      if (typeof resource?.text !== "string") return block;
      return { ...block, resource: { ...resource, text: fn(resource.text) } };
    }
    case "resource_link": {
      const out: Record<string, unknown> = { ...block };
      if (typeof block.title === "string") out.title = fn(block.title);
      if (typeof block.description === "string") out.description = fn(block.description);
      return out as ContentLike;
    }
    default:
      // Images and audio are binary, so there's nothing to match in them.
      return block;
  }
}
