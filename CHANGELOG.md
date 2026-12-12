# Changelog

## Unreleased

- `promptveil/openai` for the OpenAI TypeScript SDK 7.x. `veilChat` covers Chat Completions, which also works with Ollama, vLLM and other servers that copy its shape, and `veilResponses` covers the Responses API. Both redact the request, restore the reply or its stream, and only put values back into tool call arguments for the types in `toolCallTypes`
- The OpenAI adapters take a `vault` option, for conversations the server keeps with `previous_response_id` or `conversation`
- `promptveil/mcp` for MCP servers. `veilServer` wraps an `McpServer` so everything its tools, resources and prompts return is redacted, and placeholders the model passes back in tool arguments get their values back only for the types listed per tool. `veilMcp` has the same pieces for other MCP libraries

## 0.2.0

- `promptveil/anthropic` with `veilMessages`, for the Anthropic TypeScript SDK 1.x. It redacts a request and restores the reply or its stream events, and passes signed thinking blocks through untouched
- `placeholderNote()`, a short system note that tells the model what the placeholders are. Both adapters now add it by default on calls where something was redacted, since without it models often remark on the placeholders or drop them. Turn it off with `note: false`

## 0.1.0

First version.

- `redact` swaps secrets, emails, card numbers, IPv4 addresses and phone numbers for placeholders, and the same value always gets the same placeholder
- `Vault.restore` puts the values back, with a `types` option for places like tool arguments where only some should come back
- Streaming restore through `restorer`, `restoreStream` and `restoreIterable`, which holds back only a partial placeholder at the end of a chunk
- `seal` and `Vault.unseal` encrypt a vault with AES-256-GCM for keeping it between requests
- Custom detectors through `patternDetector`, and custom secret rules in the same JSON format safetape uses
- `promptveil/ai-sdk`, a middleware for the Vercel AI SDK 7 that redacts every call and restores replies and streams, with a separate rule for tool call arguments
- `RestoreOptions.encode` and `escapeJsonString`, for putting values back into JSON safely
- `RedactOptions.context`, so new placeholders also avoid text elsewhere in a conversation
