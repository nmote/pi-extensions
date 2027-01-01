# Auto-approve

Controls tool permissions using explicit rules, human approval, or a background-model evaluator. For independent OS enforcement, enable the [filesystem sandbox](../sandbox/README.md).

## Slash commands

- `/auto` — Show the mode, evaluator backend, effort, and policy settings.
  - `/auto manual|auto|yolo` — Choose prompting, model evaluation, or automatic permission for unmatched calls; deny rules always apply.
  - `/backlog-guidance ID` — Review inherited guidance and edit the item's persistent evaluator guidance.
  - `/auto guidance [clear]` — View/edit session evaluator guidance, or clear it.
  - `/auto guidance save [name]` — Save current guidance as a global preset, defaulting to the preset most recently saved or loaded this session; confirm before overwriting.
  - `/auto guidance load [name]` — Fuzzy-search preset names in the TUI (plain selection over RPC), or supply a name, then review/edit before replacing session guidance.
  - `/auto guidance delete <name>` — Delete a preset after confirmation; active session guidance is unchanged.
  - `/auto effort [low|medium|high]` — Pick or set evaluator reasoning effort (`evaluator.reasoningEffort` in configuration; applies to chat, including Jev fallback).
  - `/auto evaluator [chat|jev]` — Pick or set the evaluator backend (`evaluator.backend` in configuration). Jev then offers authenticated TypeSafe and Workers AI providers, skipping the provider picker when only one is available. Cancellation preserves settings.
  - `/auto stats` — Show evaluation, Jev chat-fallback, and human-approval counters, including subagent activity relayed to the parent session from both pi-backend and vibe-backend subagents.
  - `/auto test <bash command>` or `/auto test <tool> <json object>` — Ask the evaluator for a verdict without executing the call.

Ctrl+Alt+A cycles modes; `--auto` overrides the startup mode.

## Agent tools

- `request_tool_approval` — Ask the user to approve an exact rejected call using its returned `requestId`, when no safer approach works. IDs are single-use, have no time limit, and are cleared on session shutdown/start or managed subagent task boundaries.

## Configuration

Configuration lives in `<agent-dir>/extensions/auto-approve.json`. First startup creates a policy importing `builtin:defaults`; package updates therefore update its permissions. An explicit `{}` inherits evaluator settings but grants no imported permissions. Invalid configuration falls back to manual approval with empty policy lists.

Imports concatenate permission lists; empty local lists do not clear imported entries. Local `defaultMode` overrides imports, evaluator fields merge individually, and deny rules always win. To customize bundled permissions, copy [defaults.json](defaults.json) into your own configuration and import that instead. The bundled policy allows most extension tools and a few other operations.

Session-local tools and file access within cwd or configured roots are permitted by the base policy, excluding direct writes/edits to Git/Hg metadata; in-scope metadata reads are permitted; global skill reads and the Pi install dir (`~/.pi/agent/install` by default) plus the running installation's bundled documentation and examples (README, docs, examples, CHANGELOG) are also permitted, read-only. Unmatched calls prompt in `manual`, use the selected small model in `auto`, and proceed in `yolo`.

The default `chat` backend uses the shared small model: choose an authenticated one with [`/small-model`](../small-model/README.md). There is no default, and calls may incur costs.

The `jev` backend requires both Jev and an authenticated small model. Jev defaults to `typesafe/jev-latest`; override with `evaluator.jev.provider` and `evaluator.jev.model`. Confidence below **0.25** routes either Jev choice to the small model for the final verdict; at or above 0.25 Jev's choice stands. This routing threshold is not configurable. Classifier failures block execution rather than falling back. Each stage has its own evaluator timeout; chat fallback receives the same policy, tool input, and session guidance.

Confident Jev reviews receive a best-effort independent explanation from the small model without changing the verdict. Failed explanations retain Jev's probability/confidence reason. Fallback verdicts already have a rationale and need no extra explanation call. Decision-only hybrid benchmarks exclude optional explanations but include both decision stages' costs and latency. Evaluations cache verdicts and default to a 20-second timeout per stage and `medium` chat reasoning effort. Changing the hybrid's chat model or routing policy invalidates its cache. Failures never grant access; required prompts without a usable UI block execution.

### Rule matching

`allow`, `deny`, and `context` rules require exactly one tool selector:

- `tool`: an exact tool name, or `"*"` for all tools. No glob or regex interpretation.
- `toolPattern`: a JavaScript regex string matched against the tool name. Matches can be substrings; use `^` and `$` to anchor them. Invalid selectors or tool regexes fail closed to manual mode.

The optional `pattern` is a separate JavaScript regex matched against the bash command, the tool's `path`, or otherwise its JSON-serialized input. The tool selector and any input pattern must both match. Bash rules require `pattern`, even when selected by `toolPattern`; allow rules reject shell operators unless `allowShellOperators` is true. Deny and context rules also inspect approximate commands within compound shell syntax.

Each `allow`, `deny`, or `context` rule can set `scope` to `"interactive"` or `"bakery"`. Subagents inherit their originating session's scope, even when headless. Omit `scope` for both; any other value invalidates the configuration. Roots and evaluator settings are shared.

For example, add evaluator guidance only for interactive sessions and their subagents:

```json
{
  "context": [
    {
      "scope": "interactive",
      "toolPattern": "^pup_",
      "instructions": "Classify Datadog operations by whether they mutate remote state."
    }
  ]
}
```

Context adds evaluator instructions; it does not itself allow or deny a call.

### Jev authentication

Direct: set `TYPESAFE_API_KEY` or run `/login typesafe`; Pi's normal credential precedence applies.

Cloudflare Workers AI: run `/login cloudflare-workers-ai` and supply the API token and account ID, or set `CLOUDFLARE_API_KEY` and `CLOUDFLARE_ACCOUNT_ID` before starting Pi. Run `/auto evaluator jev` to select it and save the provider/model pair. The equivalent `evaluator` override in `<agent-dir>/extensions/auto-approve.json` is:

```json
{"evaluator": {"backend": "jev", "jev": {"provider": "cloudflare-workers-ai", "model": "typesafe/jev"}}}
```

Cloudflare AI Gateway is a proxy for TypeSafe, not Workers AI; keep `evaluator.jev.provider` set to `typesafe` for this setup.

Cloudflare AI Gateway (one-time manual setup): create a Custom Provider with slug `typesafe` and base URL `https://api.typesafe.ai` (optionally with BYOK), then point the built-in provider at the gateway with a `~/.pi/agent/models.json` override, which preserves the built-in model:

```json
{"providers": {"typesafe": {"baseUrl": "https://gateway.ai.cloudflare.com/v1/ACCOUNT/GATEWAY/custom-typesafe/v1/", "headers": {"cf-aig-authorization": "Bearer $CF_AIG_TOKEN"}}}}
```

### Usage accounting

Every real evaluator model call appends one native `auto-approve` usage entry to the session file, attributed to the response's provider and model (`responseModel` when the provider exposes one; classifier entries use the classifier result's provider/model). Direct chat records one entry, Jev records its classifier, low-confidence fallback records both stages, and a confident Jev review additionally records the denial-explanation call. Verdict-cache hits (in-memory or restored), allow/deny-list matches, and calls that never reach a model add nothing; failed, discarded, non-cached, and `/auto test` calls count every real stage. Entries count toward session totals and per-model breakdowns but never enter main-model context or assistant messages. Append failures notify without changing verdicts, and session-tree navigation fences in-flight calls; committing navigation, or a vetoed navigation followed by a fresh turn, opens the gate for new calls only.

Jev cost keeps provider-reported totals (including reported zero) and nonzero catalog pricing unchanged — Workers AI keeps its catalog/provider cost. Otherwise a labeled estimate applies only to known Jev versions on the exact direct HTTPS hosts `api.typesafe.ai` and `api.us.typesafe.ai`. Standard input is **$0.042/M** for `jev-1.13.0`, `jev-1.14.0`, and the documented `jev-latest` alias fallback. `jev-1.16.0` costs **$0.021/M** before `2027-01-01T00:00:00Z` and **$0.042/M** afterward. Input, cache-read, and cache-write tokens use the applicable input rate with free output; the US host multiplies it by 1.1. The estimate label is appended to the entry's note. Moving or unknown aliases such as `jev-preview`, wrong schemes, lookalike hosts, gateways, and malformed URLs stay unpriced, and custom or negotiated plans cannot be inferred. Responses that report no usage object record nothing. Estimates are labels, not a billing ledger. Sources: [TypeSafe pricing](https://typesafe.ai/pricing), [TypeSafe Jev cost](https://help.typesafe.ai/articles/5187202169-how-much-does-jev-cost), [TypeSafe models](https://docs.typesafe.ai/models), [Cloudflare Workers AI pricing](https://developers.cloudflare.com/workers-ai/platform/pricing/).

In [associated sessions](../backlog/README.md), the evaluator reads guidance from the root ancestor through the current item, then session guidance. Later entries take precedence in conflicts. It rechecks before accepting a verdict, including for subagents. Missing or unreadable ancestry blocks evaluation. Backlog guidance never grants sandbox access; loading a preset here copies only its text. Guidance is sent to the evaluator and may appear in session caches and logs.

Presets live in `<agent-dir>/extensions/auto-approve-guidance/` as `<name>.txt` or versioned `<name>.json` for sandbox grants (private: directory 0700, files 0600). Names are 1–64 letters, digits, underscores, or hyphens, starting with a letter or digit. Presets are available across repositories but never activate automatically. Loading copies the text into the session; session edits do not update the preset. Review repository-specific targets before applying. Presets may contain sensitive authorization or paths; delete them when unneeded.

Approval dialogs offer **Approve once + edit session guidance…** and **Approve once + load guidance preset…**. Like `/auto guidance`, this supplies session-scoped evaluator instructions. Name operations and targets explicitly: the evaluator cannot see your conversation. Guidance persists across resume/reload and applies to subagents; a footer indicator marks it active. It overrides conflicting evaluator defaults/context within its scope, but cannot override deny rules, explicit denials, or injection safeguards. It affects evaluated calls only, not allowlisted calls or manual/yolo behavior. Editing or clearing it invalidates cached and pending verdicts, but does not revoke calls already authorized by the final main-session policy check or separate exact-call approvals.

## Evaluation logging

Set `"logEvaluations": true` in configuration to append every real evaluator invocation to `<agent-dir>/auto-approve-logs/evaluations.jsonl` (private: directory 0700, file 0600), one JSON record per line. Records exist for benchmark case curation: they capture the tool call, working directory, configured context, session-guidance snapshot, model, effort, verdict, hybrid routing/model identities when applicable, and whether the verdict was applied (`accepted`) or unused after a mid-flight policy change (`discarded`). Cache hits, allow/deny-list matches, human approvals, and `/auto test` probes are never logged, and rendered prompts are never recorded.

**Records contain raw tool-call input, which may include private code, and session guidance; accidental secrets are rare but possible.** Logs are never uploaded; delete the directory to discard them. Curating cases for the public benchmark is the boundary where sensitive data must be excluded — the raw log makes no sanitization guarantees. Logging is best-effort: a write failure disables it (with one notification) and never affects approval behavior.

`<agent-dir>` defaults to `~/.pi/agent`; `PI_CODING_AGENT_DIR` overrides it.
