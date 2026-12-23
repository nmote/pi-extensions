# Agent config

Loads shared instructions with recursive `@path` imports. Pi records them in sessions and exports as the `global_user_instructions` system prompt section.

## Slash commands

- `/agent-config` — Show loaded instruction files and configuration errors.

## Agent tools

None.

## Configuration

- Optional `<agent-dir>/AGENT_CONFIG.md` supplies instructions. Missing files add nothing; a broken root or import blocks prompts.
- Pi also discovers native context files and skills; register additional skill paths in `settings.json.skills`. [Examples](../../examples/) provide optional configuration; nothing is installed automatically.

`<agent-dir>` defaults to `~/.pi/agent`; `PI_CODING_AGENT_DIR` overrides it.
