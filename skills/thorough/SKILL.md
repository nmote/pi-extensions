---
name: thorough
description: Suggest selectively when the cost of mistakes warrants extra review time and tokens. Only with explicit opt-in, develop an independently reviewed spec and dispatch to Bakery or execute interactively.
---

Complexity alone is not consent. Before starting, require an explicit request for this workflow or acceptance of your suggestion. Respect user overrides at any step. Rigor grants no permissions.

## Agree on the work

Reuse conversational requirements and existing artifacts. Investigate feasibility and answer what the code can. Discuss consequential ambiguities with the user, giving context and a recommendation.

Draft `spec.md` in a temporary directory created with `mktemp -d "${TMPDIR:-/tmp}/thorough.XXXXXXXX"`. Use a permanent repository document only if the user requests one.

Cover outcome, behavior, constraints, non-goals and observable acceptance criteria. For exploration, capture objectives, constraints, progress measures and initial direction. Have an independent Pi subagent review feasibility, gaps, scope and unintended consequences. Evaluate findings and revise.

Share the file path with the user for approval. State the agreed next step: by default approval dispatches to Bakery with `rigor: thorough`. Reread inline feedback and revise in place until agreed. Skip human review if directed. If asked for a plan before dispatch, follow the planning step below and present it as requested.

For Bakery dispatch, once approved or if approval was waived, add or update the backlog item with the agreed spec and decisions, not just a file path. Include any reviewed plan, verification strategy, review outcome and remaining design. Set `rigor: thorough` and `assignedTo: bakery`. Preserve existing context and use the current revision for body updates. Don't add a confirmation or plan gate. Report the item ID and any pickup blockers; assignment isn't execution.

## Planning and interactive execution

If the user chooses interactive execution, stay in-session without dispatch or a required backlog item.

1. Make a concise plan and verification strategy. Have an independent Pi subagent assess coverage, feasibility, scope, risks and unnecessary complexity against the spec. Evaluate findings and revise. Reuse independently reviewed plans; review uncovered design. A spec alone needs full plan review.
2. Execute directly or delegate bounded work. Resolve ordinary details yourself. Ask the user about consequential ambiguities or changes to intent, scope or acceptance criteria. Revisit affected plans and independently re-review material approach changes.
3. Validate each increment. Before delivery, give an independent Pi subagent the spec, plan, exact diff range and check results. Instruct it to use `implementation-reviewer`. For integration review interactions and combined behavior, not unchanged reviewed work. Evaluate findings, fix substantive issues, rerun affected checks and repeat review for material changes. Report unresolved blockers rather than claiming completion.
4. Keep decisions, questions and answers, current plan, reviews, deliveries, pending checks and next steps on the item if applicable, otherwise in session notes. On resume reconcile with Git and delivery state before continuing. Don't repeat completed work.
