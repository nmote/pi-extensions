# Filesystem sandbox

Optional macOS guardrails for agent Bash (including background jobs), `read`, `edit`, `write`, `ls`, `find`, `grep` and supervised agents. Requires auto-approve and background-tasks together. Disabled by default.

- `/sandbox` — status and session toggle. `/sandbox on` and `/sandbox off` override the configured default for this session only.
- `/sandbox show` — effective roots, sources and runtime exceptions.
- `/auto guidance` — request task-specific access. The small model can list names and types under home, cwd and explicitly named paths; its provider can see these names. Review the concrete changes or apply just the text. Inference failure applies text without extra grants. Cancelling leaves guidance unchanged.

Editing replaces grants, including when disabled (no inference). Toggling alone preserves them. Clear guidance to revoke its grants for future launches. Resume and fork restore grants from the selected history without prompting. Named presets include confirmed grants; review on load. Pooled worktree grants follow the active `/wt #ID` path. Reopen guidance to replace any saved physical pool paths. A running process keeps its launch permissions. Start a fresh Vibe task if a retained process has stale permissions.

Agent Bash and Vibe use a private `$TMPDIR/pi` directory with or without sandboxing. Sessions share it for handoffs. Pi leaves its contents in place; the OS may clean them up.

## Configuration

`<agent-dir>/extensions/sandbox.json` uses [auto-approve](../auto-approve/README.md) file imports, without a bundled preset. Lists concatenate; local `enabled` wins. Reload after changing configuration.

```json
{
  "enabled": true,
  "imports": ["~/dotfiles/pi/sandbox.json"],
  "readRoots": ["~/.gitconfig"],
  "writeRoots": ["~/.cache/go-build"],
  "denyReadRoots": ["/data/private"]
}
```

- Reads are allowed except home directories, common user mounts and `denyReadRoots`. Nonstandard mounts may need explicit denials.
- The session cwd is writable, as is a child's approved cwd for that child. Auto-approve's configured read/write roots (including `/tmp` from `builtin:defaults`) also apply here. Pi installation resources, `<agent-dir>/bin` and global skills are readable.
- A registered linked worktree gets read/write access to the primary checkout’s entire shared `.git`, including refs, config and sibling administrative state, **not** other working files. Shared hooks remain write-denied. An overlapping `denyReadRoots` entry suppresses this automatic grant. Independent grants still apply.
- Pi checks registration and reciprocal Git pointers at launch, including for supervised agents. Pool slots require the active logical `/wt #ID` claim and matching ownership token. A changed checkout or claim requires reload. This access appears in `/sandbox show`, not saved guidance.
- Roots are literal files or directories, not globs. Write includes read. A grant reopens its scope inside a denied tree; a narrower denial protects that subtree. Unsupported combinations fail closed.
- The backlog directory (`PI_BACKLOG_DIR` or `<agent-dir>/backlog`) is write-denied even under writable roots, including child working directories and guidance grants. Use the host `backlog` tool for mutations.
- Sandbox grants don't authorize tool calls. Approval, including `/auto yolo`, doesn't bypass the sandbox. A configuration or startup error blocks covered calls. Fix and reload, or explicitly disable sandboxing.

Pi shell and filesystem results include a note when macOS reports a filesystem denial for that invocation, even on success. The note lists up to 10 distinct paths when available. Calls don't wait for logs: late or missing events can leave denials unreported. This does not affect enforcement.

## Testing

Run `npm test -- exts/sandbox` in a normal macOS terminal outside sandboxed Pi. If macOS denies nested `sandbox_apply` during the probe, only live enforcement tests skip. GitHub Actions requires the probe to succeed on macOS.

## Requirements and limits

Requires macOS `sandbox-exec` and a Node installation of Pi with its tool modules available. Optional searches need existing `rg` or `fd`; helpers don't download binaries.

On Linux, enabling the sandbox blocks covered calls. SRT cleanup can remove mount points that another running sandbox relies on. Leave sandboxing off for native execution.

Auto-approve checks direct `write` and `edit` paths, including symlinks, even without sandboxing. These checks are not filesystem isolation: paths can change after approval, and unsandboxed shell commands can write the backlog.

Sandboxed Git uses an empty `GIT_TEMPLATE_DIR` so `git init` skips sample hooks. Writable roots allow `.git/config` changes, including commands and `core.hooksPath` that can affect later Git invocations.

SRT 0.0.83 adds device and temporary paths, may allow `~/.npm/_logs` and `~/.claude/debug` when readable, and restricts writes such as Git hooks, `.gitmodules` and shell startup files. Guidance cannot lift mandatory restrictions.

Network, Unix sockets and inherited credentials remain available. Accessible services such as Docker can defeat filesystem isolation. Vibe runs inside the sandbox with additional access to its installation, supervisor and writable `~/.vibe`, including any credentials there. Pi, extensions, their configuration and session history are trusted. User `!`/`!!` and dedicated host tools such as web, cloud and backlog are outside this boundary. Review changes to trusted code before reloading.
