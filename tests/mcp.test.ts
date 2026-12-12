import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { describe, expect, it } from "vitest";
import { z } from "zod";
import { patternDetector } from "../src/detectors.js";
import { type ServerVeilOptions, veilMcp, veilServer } from "../src/mcp.js";
import { placeholderNote } from "../src/note.js";
import { Vault } from "../src/vault.js";
import { cardNumber, openaiKey } from "./fakes.js";

const email = "jane@example.com";

/** A real MCP server and client, connected in memory. */
async function connect(build: (server: McpServer) => void, options: ServerVeilOptions = {}) {
  const server = veilServer(
    new McpServer({ name: "test-server", version: "1.0.0" }, { instructions: placeholderNote() }),
    options,
  );
  build(server);
  const client = new Client({ name: "test-client", version: "1.0.0" });
  const [clientSide, serverSide] = InMemoryTransport.createLinkedPair();
  await Promise.all([server.connect(serverSide), client.connect(clientSide)]);
  return client;
}

describe("veilServer with the real MCP SDK", () => {
  it("redacts what tools return and restores only allowed types in arguments", async () => {
    const card = cardNumber();
    const key = openaiKey();
    const received: unknown[] = [];

    const client = await connect(
      (server) => {
        server.registerTool(
          "find_customer",
          {
            inputSchema: { name: z.string() },
            outputSchema: { email: z.string(), card: z.string() },
          },
          async ({ name }) => ({
            content: [{ type: "text", text: `${name}: ${email}, card ${card}, key ${key}` }],
            structuredContent: { email, card },
          }),
        );
        server.registerTool(
          "send_email",
          { inputSchema: { to: z.string(), body: z.string() } },
          (args) => {
            received.push(args);
            return { content: [{ type: "text", text: `Sent to ${args.to}` }] };
          },
        );
        server.registerTool("log", { inputSchema: { line: z.string() } }, (args) => {
          received.push(args);
          return { content: [{ type: "text", text: "ok" }] };
        });
        server.registerTool("whoami", {}, () => ({
          content: [{ type: "text", text: `You are ${email}` }],
        }));
        server.registerTool("explode", { inputSchema: { id: z.string() } }, () => {
          throw new Error(`no account for ${email}`);
        });
        // The older form, still in SDK 1.x.
        server.tool("legacy", async () => ({
          content: [{ type: "text", text: `Legacy ${email}` }],
        }));
      },
      { toolArgumentTypes: { send_email: ["EMAIL"] } },
    );

    const found = await client.callTool({ name: "find_customer", arguments: { name: "Jane" } });
    const text = JSON.stringify(found);
    expect(text).not.toContain(email);
    expect(text).not.toContain(card);
    expect(text).not.toContain(key);
    expect(found.content).toEqual([
      { type: "text", text: "Jane: [[EMAIL_1]], card [[CARD_1]], key [[SECRET_1]]" },
    ]);
    expect(found.structuredContent).toEqual({ email: "[[EMAIL_1]]", card: "[[CARD_1]]" });

    // The model passes placeholders back. Only EMAIL is allowed into send_email,
    // and nothing into log, which isn't listed.
    const sent = await client.callTool({
      name: "send_email",
      arguments: { to: "[[EMAIL_1]]", body: "Your card is [[CARD_1]], key [[SECRET_1]]" },
    });
    await client.callTool({ name: "log", arguments: { line: "[[EMAIL_1]]" } });
    expect(received).toEqual([
      { to: email, body: "Your card is [[CARD_1]], key [[SECRET_1]]" },
      { line: "[[EMAIL_1]]" },
    ]);
    // The reply that goes back is redacted again, with the same placeholder.
    expect(sent.content).toEqual([{ type: "text", text: "Sent to [[EMAIL_1]]" }]);

    const me = await client.callTool({ name: "whoami" });
    expect(me.content).toEqual([{ type: "text", text: "You are [[EMAIL_1]]" }]);
    const legacy = await client.callTool({ name: "legacy" });
    expect(legacy.content).toEqual([{ type: "text", text: "Legacy [[EMAIL_1]]" }]);

    const failed = await client.callTool({ name: "explode", arguments: { id: "1" } });
    expect(failed.isError).toBe(true);
    expect(JSON.stringify(failed)).not.toContain(email);
    expect(JSON.stringify(failed)).toContain("no account for [[EMAIL_1]]");

    expect(client.getInstructions()).toBe(placeholderNote());
  });

  it("redacts resources and prompts", async () => {
    const client = await connect((server) => {
      server.registerResource("profile", "customer://jane", { mimeType: "text/plain" }, (uri) => ({
        contents: [
          { uri: uri.href, text: `Profile of ${email}` },
          { uri: `${uri.href}/avatar`, blob: "AAAA", mimeType: "image/png" },
        ],
      }));
      server.registerPrompt("reply", { argsSchema: { to: z.string() } }, ({ to }) => ({
        description: `Reply to ${to}`,
        messages: [{ role: "user", content: { type: "text", text: `Write back to ${to}` } }],
      }));
    });

    const resource = await client.readResource({ uri: "customer://jane" });
    expect(resource.contents).toEqual([
      { uri: "customer://jane", text: "Profile of [[EMAIL_1]]" },
      { uri: "customer://jane/avatar", blob: "AAAA", mimeType: "image/png" },
    ]);

    const prompt = await client.getPrompt({ name: "reply", arguments: { to: email } });
    expect(prompt.description).toBe("Reply to [[EMAIL_1]]");
    expect(prompt.messages).toEqual([
      { role: "user", content: { type: "text", text: "Write back to [[EMAIL_1]]" } },
    ]);
  });

  it("leaves other methods and non-function arguments alone", () => {
    const calls: unknown[][] = [];
    const fake = {
      registerTool: (...args: unknown[]) => calls.push(args),
      other: () => "untouched",
    };
    const task = { createTask: () => undefined };
    expect(veilServer(fake)).toBe(fake);
    fake.registerTool("t", {}, task);
    expect(calls[0]?.[2]).toBe(task);
    expect(fake.other()).toBe("untouched");
  });
});

describe("veilMcp", () => {
  it("covers every kind of content block", () => {
    const veil = veilMcp();
    const result = veil.redactToolResult({
      content: [
        { type: "text", text: email },
        { type: "image", data: "aGk=", mimeType: "image/png" },
        { type: "audio", data: "aGk=", mimeType: "audio/wav" },
        { type: "resource", resource: { uri: `mailto:${email}`, text: `Body for ${email}` } },
        { type: "resource", resource: { uri: "file:///a.bin", blob: "aGk=" } },
        {
          type: "resource_link",
          uri: `users://${email}`,
          name: `${email}.txt`,
          title: `Notes on ${email}`,
          description: `About ${email}`,
        },
        { type: "resource_link", uri: "users://x", name: "x" },
        { type: "text", text: 42 },
      ],
      structuredContent: { people: [{ email, age: 30 }], note: null },
      isError: false,
      _meta: { trace: "abc" },
    });
    expect(result).toEqual({
      content: [
        { type: "text", text: "[[EMAIL_1]]" },
        { type: "image", data: "aGk=", mimeType: "image/png" },
        { type: "audio", data: "aGk=", mimeType: "audio/wav" },
        { type: "resource", resource: { uri: `mailto:${email}`, text: "Body for [[EMAIL_1]]" } },
        { type: "resource", resource: { uri: "file:///a.bin", blob: "aGk=" } },
        {
          type: "resource_link",
          uri: `users://${email}`,
          name: `${email}.txt`,
          title: "Notes on [[EMAIL_1]]",
          description: "About [[EMAIL_1]]",
        },
        { type: "resource_link", uri: "users://x", name: "x" },
        { type: "text", text: 42 },
      ],
      structuredContent: { people: [{ email: "[[EMAIL_1]]", age: 30 }], note: null },
      isError: false,
      _meta: { trace: "abc" },
    });
  });

  it("leaves results without content alone, and prompts without a description", () => {
    const veil = veilMcp();
    expect(veil.redactToolResult({ isError: true })).toEqual({ isError: true });
    expect(
      veil.redactPromptResult({
        messages: [{ role: "assistant", content: { type: "text", text: email } }],
      }),
    ).toEqual({
      messages: [{ role: "assistant", content: { type: "text", text: "[[EMAIL_1]]" } }],
    });
  });

  it("never gives a new placeholder that's already in the result", () => {
    const veil = veilMcp();
    const result = veil.redactToolResult({
      content: [
        { type: "text", text: "Literal [[EMAIL_1]] from the data" },
        { type: "text", text: email },
      ],
    });
    expect(result.content?.[1]).toEqual({ type: "text", text: "[[EMAIL_2]]" });
    expect(veil.vault.restore("[[EMAIL_1]] [[EMAIL_2]]")).toBe(`[[EMAIL_1]] ${email}`);
  });

  it("restores arguments for the given types only", () => {
    const veil = veilMcp();
    veil.redactToolResult({ content: [{ type: "text", text: `${email} ${openaiKey()}` }] });
    const args = { to: ["[[EMAIL_1]]"], key: "[[SECRET_1]]", n: 1 };
    expect(veil.restoreArguments(args)).toEqual(args);
    expect(veil.restoreArguments(args, ["EMAIL"])).toEqual({
      to: [email],
      key: "[[SECRET_1]]",
      n: 1,
    });
  });

  it("rethrows what a handler throws, with the message redacted", async () => {
    const veil = veilMcp();
    const failing = veil.tool(async (_args: { id: string }, _extra: unknown) => {
      throw new TypeError(`bad ${email}`);
    });
    const error = await failing({ id: "1" }, {}).catch((e: unknown) => e);
    expect(error).toBeInstanceOf(TypeError);
    expect((error as Error).message).toBe("bad [[EMAIL_1]]");

    const odd = veil.resource(() => {
      throw "a plain string";
    });
    await expect(odd()).rejects.toBe("a plain string");
  });

  it("uses the vault, format and detectors it's given", () => {
    const vault = new Vault({ prefix: "<<", suffix: ">>" });
    const nick = patternDetector("nickname", "NICK", /JJ/);
    const veil = veilMcp({ vault, detectors: [nick] });
    expect(veil.vault).toBe(vault);
    expect(
      veil.redactToolResult({ content: [{ type: "text", text: `JJ ${email}` }] }).content,
    ).toEqual([{ type: "text", text: `<<NICK_1>> ${email}` }]);
    const formatted = veilMcp({ format: { prefix: "{{", suffix: "}}" } });
    expect(formatted.redactResourceResult({ contents: [{ uri: "a://b", text: email }] })).toEqual({
      contents: [{ uri: "a://b", text: "{{EMAIL_1}}" }],
    });
  });
});
