---
"@baruchiro/paperless-mcp": minor
---

Advertise MCP tool annotations (`title`, `readOnlyHint`, `destructiveHint`, `idempotentHint`, `openWorldHint`) on every tool, so clients that gate tool calls on those hints can tell a read from a write or a delete instead of treating every tool as a write.
