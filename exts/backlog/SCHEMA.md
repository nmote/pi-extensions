# Deferred backlog schema changes

Batch these with the next compatible migration. Remove entries when the associated cleanup ships.

## Structured Bakery questions

Store `question`, `context`, and `recommendation` separately on `ask` messages. Render Inbox sections and previews from those fields and remove the heading parser in `bakery/protocol.ts`. Preserve ambiguous legacy messages as plain text.
