# promptveil

promptveil swaps secrets and personal data in a prompt for placeholders before it goes to an LLM, then puts the real values back in the reply. It works on streamed replies too, so a placeholder that gets split across two chunks still comes back in one piece.

It has no runtime dependencies. It's a sister project of [safetape](https://github.com/Ghost0308/safetape), which keeps secrets out of recorded test cassettes, and the two share the same secret rules file.

## Install

```sh
npm install promptveil
```

It needs Node 22.12 or newer. It only uses web standard APIs (WebCrypto and web streams), so other runtimes should work as well, but Node is the only one I test on.

## Quick start

```ts
import { redact } from "promptveil";

const { text, vault } = redact(
  "I'm jane@example.com and my card is 4111 1111 1111 1111. Can you draft a refund email?",
);
// "I'm [[EMAIL_1]] and my card is [[CARD_1]]. Can you draft a refund email?"

const reply = await askTheModel(text); // whatever client you use
console.log(vault.restore(reply));
```

The model only ever sees the placeholders. When it writes `[[EMAIL_1]]` in its reply, `restore` turns it back into the address.

## Streaming

```ts
for await (const chunk of vault.restoreIterable(textChunks)) {
  process.stdout.write(chunk);
}
```

`textChunks` is any async iterable of strings, like the text stream most SDKs give you. If a chunk ends partway through something that could still turn into a placeholder, like `[[EMA`, that bit is held back until the next chunk shows what it is. Everything else goes straight through.

For web streams there's `vault.restoreStream()`, which is a `TransformStream<string, string>`. If you'd rather drive it yourself, `vault.restorer()` gives you an object with `push(chunk)` and `end()`.

## Conversations

Pass the same vault in for each message, so a value keeps its placeholder for the whole conversation:

```ts
const first = redact(message1);
const second = redact(message2, { vault: first.vault });
```

To keep a vault between requests, seal it. That encrypts it with AES-256-GCM under a 32-byte key:

```ts
import { generateKey, Vault } from "promptveil";

const key = generateKey(); // keep this in your secret store, away from the sealed vault
const sealed = await vault.seal(key); // plain JSON, fine to put in a session or a database
const reopened = await Vault.unseal(sealed, key); // throws if the key is wrong or the data was changed
```

## Tool calls

Be careful where you restore. Model output is untrusted, and a prompt injection can get the model to write `[[SECRET_1]]` into a tool call, say a URL it wants fetched. If your code restores tool arguments, the real value goes out with the request.

So restore freely in text a person reads. In tool arguments, restore only the types that tool really needs, or none at all:

```ts
const args = vault.restore(toolCall.arguments, { types: ["EMAIL"] });
```

`restorer`, `restoreStream` and `restoreIterable` take the same `types` option.

## With the Vercel AI SDK

If you use the AI SDK (version 7), one middleware does all of this for every provider it supports:

```ts
import { anthropic } from "@ai-sdk/anthropic";
import { generateText, wrapLanguageModel } from "ai";
import { promptveilMiddleware } from "promptveil/ai-sdk";

const model = wrapLanguageModel({
  model: anthropic("claude-opus-5-5"),
  middleware: promptveilMiddleware(),
});

const { text } = await generateText({ model, prompt: "Draft a reply to jane@example.com" });
```

On every call it redacts everything the model would see, including tool calls and tool results from earlier steps, and puts the values back in the reply, streamed or not. Each call gets a fresh vault, so nothing carries over between users or requests.

Tool call arguments get no values back unless you list the types they may have with `toolCallTypes`, for example `promptveilMiddleware({ toolCallTypes: ["EMAIL"] })`. Values that go back into JSON, like tool arguments or JSON output, are escaped first, so a value with a quote in it can't break the JSON.

It adds no dependencies. `@ai-sdk/provider` is an optional peer dependency, and only its types are used.

## With the Anthropic SDK

For code that calls Claude through `@anthropic-ai/sdk` (version 1), `veilMessages` redacts a request and gives you back what you need to restore the reply:

```ts
import Anthropic from "@anthropic-ai/sdk";
import { veilMessages } from "promptveil/anthropic";

const client = new Anthropic();
const veiled = veilMessages({
  model: "claude-opus-5-5",
  max_tokens: 1024,
  messages: [{ role: "user", content: "Draft a reply to jane@example.com" }],
});

const message = veiled.restore(await client.messages.create(veiled.params));
```

Streaming works the same way:

```ts
const stream = client.messages.stream(veiled.params);
for await (const event of veiled.restoreStream(stream)) {
  // text_delta events come out with the real values in them
}
const final = veiled.restore(await stream.finalMessage());
```

Call `veilMessages` for every request, with the whole conversation. It covers the system prompt, text, documents, search results, tool inputs and tool results. It takes the same `toolCallTypes` and `textTypes` options as the middleware. Thinking blocks pass through untouched both ways, because they're signed and the model only ever saw placeholders anyway.

## With the OpenAI SDK

`promptveil/openai` works with `openai` version 7, for both Chat Completions and the Responses API. Chat Completions is also what Ollama, vLLM, LM Studio and many other servers speak, so `veilChat` works with those too.

```ts
import OpenAI from "openai";
import { veilChat } from "promptveil/openai";

const client = new OpenAI();
const veiled = veilChat({
  model: "gpt-5",
  messages: [{ role: "user", content: "Draft a reply to jane@example.com" }],
});

const completion = veiled.restore(await client.chat.completions.create(veiled.params));

// Streamed, with create({ stream: true }) or client.chat.completions.stream():
const stream = await client.chat.completions.create({ ...veiled.params, stream: true });
for await (const chunk of veiled.restoreStream(stream)) {
  process.stdout.write(chunk.choices[0]?.delta.content ?? "");
}
```

The Responses API works the same way with `veilResponses`. `restore` fixes `output_text` as well, and `restoreStream` takes the events from `create({ stream: true })` or `client.responses.stream()`:

```ts
import { veilResponses } from "promptveil/openai";

const veiled = veilResponses({ model: "gpt-5", input: "Draft a reply to jane@example.com" });
const response = veiled.restore(await client.responses.create(veiled.params));
console.log(response.output_text);
```

Both cover everything that carries text you wrote: system and developer messages, user messages, earlier assistant turns, tool call arguments and tool outputs, predicted output and prompt variables. They take the same `toolCallTypes`, `textTypes` and `note` options as the other adapters, and the note goes into the system message or the instructions. Reasoning items, images, files and the built-in tools' items pass through as they are.

When OpenAI keeps the conversation for you, with `previous_response_id` or `conversation`, the earlier turns it stored only have placeholders in them. Pass the same vault for the whole conversation so they still restore, and seal it between requests:

```ts
import { Vault } from "promptveil";

const vault = await Vault.unseal(session.sealedVault, key);
const veiled = veilResponses({ model: "gpt-5", previous_response_id, input }, { vault });
// ...send it and restore the reply...
session.sealedVault = await vault.seal(key);
```

## In an MCP server

The other adapters protect what you send to a model. `promptveil/mcp` works from the other end: it's for an MCP server whose tools return private data, like a CRM or a mailbox. Wrap the server, and everything its tools, resources and prompts return goes out with placeholders, so neither the client nor the model behind it ever sees the real values. When the model passes a placeholder back in a tool call, the server can put the real value back before the tool runs.

```ts
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { placeholderNote } from "promptveil";
import { veilServer } from "promptveil/mcp";
import { z } from "zod";

const server = veilServer(new McpServer(info, { instructions: placeholderNote() }), {
  toolArgumentTypes: { send_email: ["EMAIL"] },
});

server.registerTool("find_customer", { inputSchema: { name: z.string() } }, async ({ name }) => ({
  content: [{ type: "text", text: await lookUp(name) }], // "Jane Doe, jane@example.com"
}));

server.registerTool(
  "send_email",
  { inputSchema: { to: z.string(), body: z.string() } },
  async ({ to, body }) => {
    await mailer.send(to, body); // `to` is the real address, `body` keeps its placeholders
    return { content: [{ type: "text", text: "Sent" }] };
  },
);
```

The model sees `Jane Doe, [[EMAIL_1]]`, calls `send_email` with `to: "[[EMAIL_1]]"`, and the tool gets the real address. Tools only get values back for the types listed in `toolArgumentTypes`, and tools that aren't listed get none, for the same prompt injection reason as above.

Call `veilServer` once per server, right after creating it. It covers `registerTool`, `registerResource` and `registerPrompt`, text and structured content, embedded resources, and the message of anything a handler throws. URIs and resource names stay as they are, because the client sends them back to the server. The vault lasts as long as the server object, which is one session with Streamable HTTP or the whole process with stdio.

A server can't change the client's system prompt, so put `placeholderNote()` in the server's `instructions`, as above. Most clients pass those on to the model.

If you use a different MCP library, `veilMcp()` gives you the pieces `veilServer` is built from: `tool`, `resource` and `prompt` wrappers for single callbacks, and functions that redact each kind of result.

## The placeholder note

Every adapter adds a short system note telling the model what the placeholders are, on calls where something was redacted. Without it, models tend to comment on the placeholders or drop them. In a test with a local 8B model, the note took replies that mentioned "placeholders" from 2 out of 3 to none, and the real email came back in all of them.

Turn it off with `note: false`, or pass your own text as `note`. `placeholderNote()` gives you the default text if you're building prompts yourself.

## What it looks for

By default it finds:

- API keys and tokens, using the same rules as safetape (OpenAI, Anthropic, AWS, GitHub, Stripe, Slack, JWTs, private keys, passwords in URLs and more)
- email addresses
- card numbers that pass the Luhn check
- IPv4 addresses
- phone numbers in international format, starting with +

These become `SECRET`, `EMAIL`, `CARD`, `IP` and `PHONE` placeholders.

You can pick your own set of detectors, or add one:

```ts
import { emailDetector, patternDetector, redact, secretsDetector } from "promptveil";

const customerId = patternDetector("customer-id", "CUSTOMER", /\bCUS-\d{6}\b/);
redact(text, { detectors: [secretsDetector(), emailDetector(), customerId] });
```

When two detectors match overlapping text, the one earlier in the list wins.

For your own secret formats, write a rules file in the JSON format safetape uses, load it with `parseRules`, and pass the result to `secretsDetector`.

If `[[...]]` clashes with something in your prompts, pick another format with `new Vault({ prefix: "<", suffix: ">" })` and pass that vault to `redact`.

## What it won't catch

It works on patterns, so it finds things with a recognisable shape. It won't find names, street addresses, or anything else where you'd need to understand the text. A secret in a format it doesn't know will also get through. I think of it as one layer of protection, and it's worth checking what it caught. `redact` returns a `replacements` list with the type, position and placeholder of each match (never the value), so it's safe to log.

The [threat model](https://github.com/Ghost0308/promptveil/blob/main/docs/threat-model.md) goes into more detail.

## License

MIT
