# Session topic

Automatically generates session titles and summaries of your latest request and completed work. Select an authenticated background model with [`/small-model`](../small-model/README.md); model calls may incur costs.

Metadata requests use a tool schema with provider-enforced validation where supported, and ordinary tool calls otherwise. Text responses fall back to JSON parsing. Local field constraints still apply; invalid responses are reported without retries.

## Usage accounting

Each background call records its reported usage immediately in a native `session-topic` entry, attributed to the response provider and model. These entries count toward session totals and per-model breakdowns, not main assistant usage or projected model context. Reported zero usage is recorded; responses without usage and post-shutdown replies add nothing. Navigation can conservatively suppress old calls, including on a veto. A versioned per-call journal restores persisted writes without duplicating native entries.

Legacy `pendingUsage` fields are ignored on resume. They are not charged, reconciled, or carried into newly persisted state.

## Slash commands

- `/topic [auto|off|refresh]` — Show the topic, latest-request summary, and model; enable/disable automatic updates; or request a topic refresh after the next completed agent turn.

## Agent tools

None.
