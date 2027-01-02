# Nat's Pi Extensions

This is a set of Pi extensions I have built to fit my workflow. I intend it as a
quickly-evolving set of tools with no stability guarantees. I don't take issues
or pull requests. With that in mind, if you find this useful feel free to use
it, or fork it to suit your own purposes. This codebase is entirely written by
AI. I have done no more than skim the source code. Keep this in mind.

The extensions are installed as a set because they are interdependent. Each
extension's README lists its commands, agent tools, and usage requirements.

| Extension | Purpose |
|---|---|
| [agent-config](exts/agent-config/README.md) | Shared instructions with recursive imports |
| [auto-approve](exts/auto-approve/README.md) | Tool permissions, model-assisted approval and optional [filesystem sandbox](exts/sandbox/README.md) |
| [autonomous](exts/autonomous/README.md) | Continue work on a backlog item across progress summaries |
| [backlog](exts/backlog/README.md) | Persistent repository-labeled work and dependency graphs |
| [cloud-agents](exts/cloud-agents/README.md) | Cursor and Codex Cloud dispatch, status, and local handoff |
| [compaction-model](exts/compaction-model/README.md) | Compaction model selection and concise session handoffs |
| [conversation-only](exts/conversation-only/README.md) | Read conversation snapshots in terminal scrollback |
| [fast-mode](exts/fast-mode/README.md) | Opt-in Codex Fast inference and purchased-credit cost estimates |
| [keep-awake](exts/keep-awake/README.md) | Prevent macOS idle sleep during agent work |
| [model-list](exts/model-list/README.md) | Available Pi model discovery |
| [provider-ids](exts/provider-ids/README.md) | Provider request identifiers for troubleshooting |
| [redraw](exts/redraw/README.md) | Shortcut to repaint the screen |
| [session-memory](exts/session-memory/README.md) | Branch-aware session notes and todos |
| [session-topic](exts/session-topic/README.md) | Automatic session titles and summaries |
| [small-model](exts/small-model/README.md) | Shared background-model selection |
| [background-tasks](exts/background-tasks/README.md) | Supervised Pi and Vibe children, background Bash jobs, and `/jobs` |
| [web](exts/web/README.md) | Anonymous public-page fetching |
| [worktrees](exts/worktrees/README.md) | Create, switch and clean up Git worktrees with `/wt` |

[Bakery](bakery/README.md) runs assigned backlog tasks one at a time in a foreground terminal. It is separate from interactive Pi.

## Keyboard shortcuts

| Shortcut | Action | Extension |
|---|---|---|
| `Alt+L` | Repaint the screen | [redraw](exts/redraw/README.md) |
| `Alt+J` | Toggle the background task inspector | [background-tasks](exts/background-tasks/README.md) |
| `Ctrl+Alt+A` | Cycle approval modes | [auto-approve](exts/auto-approve/README.md) |
| `Ctrl+Alt+O` | Toggle the conversation-only snapshot | [conversation-only](exts/conversation-only/README.md) |
| `Escape` or `Ctrl+C` | Close the conversation-only snapshot while it is open | [conversation-only](exts/conversation-only/README.md) |

## Install

### Bakery and extensions

Use npm 12 with a compatible Node.js, automatic peer installation, Git and
`pi` on PATH. npm 10 and 11 can overwrite the global install while preparing
Git dependencies. Remove any other Pi registration of this package first.
Run as your usual user with a writable global npm prefix and its `bin` on PATH:

```sh
npm install -g github:nmote/pi-extensions --allow-git=root --allow-scripts=github:nmote/pi-extensions
bakery
```

If npm already allows Git and this package's scripts, just run
`npm install -g github:nmote/pi-extensions`.

The global postinstall registers the same directory with Pi. If lifecycle
scripts are disabled, run `pi install "$(npm root -g)/pi-extensions"` manually.
To update, quit Bakery, repeat the npm install and restart Pi and Bakery.
`pi update` doesn't manage this directory.

Remove the registration before uninstalling:

```sh
pi remove "$(npm root -g)/pi-extensions"
npm uninstall -g pi-extensions
```

### Extensions only

To get updates as I make improvements:

```sh
pi install git:github.com/nmote/pi-extensions
```

To pin to a specific version:

```sh
pi install git:github.com/nmote/pi-extensions@v0.1.0
```

### Local development

```sh
npm ci --ignore-scripts
pi install /absolute/path/to/pi-extensions
npm test
npm run check
```

Local installs load the checkout in place. Code edits take effect after `/reload`
or restart: no build, commit, push, or release is needed. After dependency changes,
rerun `npm ci --ignore-scripts` and restart. Local dependency installation and
updates are the checkout owner's responsibility. Limit tests/checks with
`./scripts/test exts/auto-approve` or `./scripts/check exts/background-tasks`.

Optionally, put `bakery` on PATH by linking this checkout instead of installing
from Git. `--ignore-scripts` leaves Pi's registration alone.

```sh
npm install -g . --ignore-scripts
```

Restart Bakery to pick up edits. To remove the link, run
`npm uninstall -g pi-extensions`.

In interactive Pi, use [`/skill:bakery`](exts/backlog/bakery/SKILL.md) to assign work, message workers and handle replies. For [PR delivery](bakery/README.md#pull-requests), Bakery checks outstanding PRs every two minutes. Authorize ready, human feedback and merge in PRs by default, or opt into autonomous delivery through verified merge.

Use `/skill:thorough` for an independently reviewed Markdown spec. Approval
dispatches to [Bakery](bakery/README.md) with `rigor: thorough` by default;
ask to stay interactive instead. Both paths use the bundled
[implementation reviewer](skills/implementation-reviewer/SKILL.md).

The repo-local [auto-approve curation skill](.agents/skills/auto-approve-curation/SKILL.md)
curates benchmark cases from private logs. Use `/skill:auto-approve-curation`
from this checkout; it is not included in installed package resources.

### Resource selection

Use `pi config`, or narrow the package entry in `<agent-dir>/settings.json`.

## Configuration

`<agent-dir>` defaults to `~/.pi/agent`; `PI_CODING_AGENT_DIR` overrides it.
Configuration and state are independent of the package checkout. See each
extension's README for its settings and [examples/](examples/) for optional
configuration; nothing there is installed automatically.

MIT licensed; see [LICENSE](LICENSE).
