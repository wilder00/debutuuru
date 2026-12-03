# Debutuuru architecture

Status (2026-11-20): **Phases 0–2 done**, Phase 3 (distribution) in progress.

Phase 2 (remotes), verified in the app with real SSH to GitHub:
- Fetch, pull (default / ff-only / rebase / merge) and push (publishing new
  branches with `-u`; force-with-lease behind a second click), with streamed
  progress, cancel, and failures classified into actionable advice.
- **SSH is never overridden by default.** Passwordless keys, ssh-agent,
  `~/.ssh/config`, `core.sshCommand` and credential managers work exactly as
  in the terminal. Verified: a WSL repo fetches with a passphrase-less key and
  no prompt at all.
- The WSL agent imports `SSH_AUTH_SOCK`, `PATH` and proxy variables from the
  user's login shell (`$SHELL -ilc`, 5 s timeout), because `wsl.exe -e` skips
  rc files where ssh-agents are usually started.
- Only when git/ssh really need input (a key passphrase, an unknown host key,
  an HTTPS password) do they call `GIT_ASKPASS`/`SSH_ASKPASS` (our own binary,
  `SSH_ASKPASS_REQUIRE=force`). The prompt goes over a token-authenticated
  loopback socket to the agent, then to an in-app dialog, and back. Answers
  are never logged or stored. Verified with a local HTTP server (credentials
  arrive intact, never in logs) and GitHub's real host-key prompt.
- Opt-in "Use WSL's SSH keys for Windows repositories" (`GIT_SSH_COMMAND=wsl.exe
  -e ssh`), for machines where keys live only in WSL. Verified fetching a
  Windows repo over SSH with the WSL key.
- git children get `stdin = null`, so nothing can read the agent's protocol pipe.

Phase 1, verified end to end on Windows 11 + Ubuntu (WSL2):
- The Linux agent is cross-built on Windows (`x86_64-unknown-linux-musl`,
  `rust-lld`, no C toolchain), deployed into the distro under a versioned,
  content-hashed name, and reached over one long-lived `wsl.exe` pipe.
- Agent file watchers (`notify`: inotify / ReadDirectoryChangesW) push
  `git.changed` events, so the UI refreshes by itself, also for WSL repos.
  Reads (inotify reports every file git opens) and the git folders
  themselves (Windows reports `.git` when `index.lock` comes and goes) are
  ignored, or each refresh's own `git status` would trigger the next one.
  A refresh reads the history (`git log`, 2,000 commits) only when a
  branch, tag or worktree HEAD moved; a hidden tab doesn't refresh, it
  refreshes when shown again.
- A killed WSL agent is detected (`agent.disconnected`), restarted on the next
  call, and watchers are re-armed automatically.
- Single instance: `debutuuru <path>` hands the path to the running app,
  which opens it in a tab. Tabs persist in settings (`session`, an additive
  field with no schema bump).
- Inside WSL, `debutuuru .` works through a shim the app installs at
  `~/.local/bin/debutuuru`. It only replaces a file it wrote itself.

Phase 3, in progress:
- Installers on every `v*` tag (msi, setup.exe, deb, rpm, AppImage), the
  Windows ones bundling the Linux agent.
- The Windows installers put the `debutuuru` CLI on PATH: it ships as
  `<app>\bin\debutuuru.exe`, and only that folder is added, so
  `uninstall.exe` never is. setup.exe (per user) runs
  `debutuuru windows-path add|remove` from its install/uninstall hooks, which
  edits `HKCU\Environment\Path` in Rust, keeping the value's type
  (`%VAR%` entries stay unexpanded) and avoiding NSIS's 1024-character string
  limit that truncates long PATHs. The .msi (per machine) uses WiX's
  `Environment` element on the system PATH.
- In-app updates (`tauri-plugin-updater`): installers are signed in the
  release workflow, `latest.json` lists one entry per OS/arch/bundle type, and
  the app installs the same type it was installed with (setup.exe, msi,
  AppImage, deb, rpm). It checks once 5 s after start (Settings › Updates can
  turn that off) and only shows a status-bar button; nothing installs until
  the user clicks. On Windows the installer runs in passive mode and restarts
  the app.

Known gaps: the native Linux desktop build hasn't been run yet (only built in
CI).
Watching repos under `/mnt/c` from WSL misses Windows-side edits (drvfs has
no inotify); open those as Windows paths instead.

## Goals

1. A GitKraken-class git client, then a home for other developer tools:
   terminals and task runner, GitHub/GitLab, containers and services, and
   more that we haven't picked yet.
2. Windows install that works on Windows repos **and** WSL repos at native speed.
   Linux install that works on Linux. Also usable from WSLg.
3. Opened from any terminal: `debutuuru .` in PowerShell, bash, or a WSL shell.
4. Versioned and safe to upgrade, since the app, the WSL agent, saved settings
   and the UI all evolve separately.

## Measured constraints (this machine, 2026-11-20)

| Fact | Consequence |
| --- | --- |
| `wsl.exe -e git` ≈ 170 ms per call vs ≈ 40 ms for native git | Never shell out per git call. Run an **agent inside WSL**. |
| Windows can't receive file-change events for `\\wsl.localhost` files | File watching must run inside WSL (the agent). |
| SSH keys live in WSL `~/.ssh`, no ssh-agent; Windows ssh-agent disabled; no credential helper | Use the user's own git/ssh setup; the app shows passphrase and password prompts (askpass). |
| WSLg available | The Linux build can also run inside WSL. |
| Ubuntu git 2.43, Windows git 2.51 | Check the git version at runtime and set a documented minimum. |
| Node v24 through fnm (not on PATH in plain shells) | Scripts and CI install or activate Node explicitly. |

## Components

```
┌──────────────────────── Desktop app (Tauri 2 + React/Vite/TS) ─────────────────────────┐
│ UI modules: git · terminal · tasks · forge (GitHub/GitLab) · containers · …             │
│        │ typed commands/events (TS types generated from Rust)                           │
│ Rust shell: windows/tabs, single instance, updater, askpass dialogs, settings           │
│        │ AgentClient (same API for both transports)                                     │
└────────┼───────────────────────────────────────────────┬────────────────────────────────┘
         │ in-process channel                            │ stdio (JSON-RPC, versioned)
   ┌─────▼──────┐                               ┌────────▼────────────────────────────┐
   │ Local agent│  host OS repos                │ WSL agent: `debutuuru agent --stdio`│
   └────────────┘                               │ started via one long-lived wsl.exe   │
                                                └─────────────────────────────────────┘
   Both agents = the same `debutuuru-agent` library: modules + native git + watcher + PTYs
```

| Crate / app | Role |
| --- | --- |
| `debutuuru-core` | Shared types plus git operations through the system `git` (worktrees, graph, status…). No transport. |
| `debutuuru-protocol` | Request, response and event messages, `PROTOCOL_VERSION`, handshake. Serde types, with TS types generated from them. |
| `debutuuru-agent` | Serves the protocol. Hosts **modules** that register namespaced methods (`git.status`, `term.spawn`, `docker.ps`…). File watching (`notify`) and long tasks streaming progress. |
| `debutuuru` (CLI) | `open`, `agent --stdio`, `askpass`, inspection commands. Statically linked (musl) on Linux so one binary runs in any distro. |
| `apps/desktop` | Tauri shell and React UI. |

### Why one agent library everywhere

Local repos use the agent in-process, and WSL repos use the same code over
stdio. Every module (git, terminals, Docker…) runs **where the resources
are**: a WSL terminal or WSL Docker runs inside WSL, natively. Adding a tool
means adding a module, not a new transport.

### Modules (the "more things")

- Compile-time modules for now: a Rust module in the agent plus a React feature
  folder, registered behind a namespace and a capability flag.
- The handshake reports which modules and versions an agent supports, so the UI
  hides features an older agent lacks.
- Runtime/third-party plugins (WASM) are a later decision. The namespaced
  protocol keeps that door open.

## WSL

1. The Windows installer bundles the Linux `debutuuru` binary (x86_64 musl).
2. On first use of a distro, the app copies it to
   `~/.local/share/debutuuru/bin/debutuuru-<version>` inside the distro. The
   versioned path means upgrades never break a running agent.
3. It also installs a shim at `~/.local/bin/debutuuru`, so `debutuuru .` works
   from a WSL shell. The shim forwards to the Windows app with the
   `\\wsl.localhost\…` path, or to the Linux app if one is installed and
   WSLg is preferred. Settings › WSL command installs the same agent + shim
   without opening a repo, and shows whether a new terminal finds it (the
   user's `$SHELL -il`, run under `setsid` + `timeout -k`). If `~/.local/bin`
   isn't on PATH, an explicit "Add to PATH" button appends one marked line to
   `~/.zshrc`, `~/.bashrc` or `~/.profile`. Only running distros are checked
   automatically, so opening Settings never boots a distro.
4. The app runs one `wsl.exe -d <distro> -e …/debutuuru agent --stdio` per
   distro and reuses it for every repo in that distro.

## Terminal launch and single instance

- Windows installer: the `debutuuru` CLI goes on PATH (`debutuuru .`,
  `debutuuru open <path>`) in new terminals; it finds the app one folder up.
- Linux packages: `/usr/bin/debutuuru`.
- `tauri-plugin-single-instance`: a second launch hands its path to the running
  app, which opens it in a **new tab** instead of a new window.

## Git authentication

- Always uses the user's existing setup (ssh keys, ssh-agent, Git Credential
  Manager). The app never stores secrets.
- Remote operations run with `GIT_ASKPASS` / `SSH_ASKPASS` pointing to the
  agent's own executable (the desktop app for host repos, the agent binary in
  WSL), plus `SSH_ASKPASS_REQUIRE=force`. Started that way, the binary only
  forwards the prompt to the agent and prints the answer. This works the same
  inside WSL.
- Fetch, pull and push stream progress and can be cancelled.

## Versioning

| What | How |
| --- | --- |
| Product | One SemVer version for the workspace. Conventional Commits → release-plz Release PR → tag `vX.Y.Z` → installers. |
| App ↔ agent | `PROTOCOL_VERSION` in the handshake. On mismatch the app deploys its own matching agent build. Protocol changes are additive within a major version. |
| UI ↔ Rust | TS types generated from Rust (ts-rs/specta) and checked in CI, so drift fails the build. |
| Settings / workspaces | `schema_version` in every stored file, with ordered migrations and a backup before migrating. |
| Updates | `tauri-plugin-updater`: installers signed in CI (key in secrets), `latest.json` on the newest GitHub release, verified with the public key in the app. |
| Windows trust | Code-sign the installer (needs a certificate, decided later). Without it, SmartScreen warns. |
| Git | Minimum supported version checked at startup, with a clear message. |

## UI

- React + Vite + TypeScript, one feature folder per module.
- Commit graph: paginated log from the agent, virtualized list
  (TanStack Virtual), graph rows drawn on canvas/SVG per visible row.
- Tabs for repos, which can mix Windows and WSL repos.
- Files view: `git.tree` returns one folder level per call (working tree via
  `read_dir` + one `git check-ignore` per level, or a commit via `git
  ls-tree`), so `node_modules`/`target` cost nothing until opened.
  `git.read_file` reads from disk or `git cat-file`, caps at 2 MiB, detects
  binaries by NUL bytes, never follows symlinks, and refuses paths outside
  the repo. The viewer is CodeMirror 6, read-only, lazy-loaded (only renders
  visible lines; languages load on demand) and colored with `--syn-*` tokens.
- Window frame: on Windows the native title bar is off
  (`src-tauri/tauri.windows.conf.json`, merged by Tauri only on Windows:
  `decorations: false`, `shadow: true` for the shadow and Windows 11's
  rounded corners). Our title bar is the drag region
  (`data-tauri-drag-region`) and carries minimize / maximize / close
  (`core:window:allow-minimize`, `-toggle-maximize`, `-close`,
  `-start-dragging`). Tauri replaces arrays when merging configs, so that
  file repeats the whole window entry: **change the window size or colors in
  both files**. Linux keeps its window manager's title bar (Tauri has no
  shadow for undecorated windows there). Windows 11's Snap Layouts popup on
  the maximize button is lost; Win+Z and edge snapping still work.
- Opening: besides the path bar and `debutuuru .`, "Open folder… / Open
  file…" (Ctrl+O) use the native dialog (`tauri-plugin-dialog`, only
  `dialog:allow-open`); on Windows "Browse in WSL (distro)…" starts it at
  `\\wsl.localhost\<distro>\<home>` (`wsl_home`), so picked paths arrive in
  the WSL form the agent routing already handles. Folders and files can also
  be dropped on the window (Tauri's drag-drop event; `path_kind` tells them
  apart). A file opens its repository (root found through the repo's agent,
  so it works in WSL too) and shows the file in Files. Opened repos are
  remembered in `session.recent_repos` (20, additive field).
- Quick open (Ctrl+P) and command palette (Ctrl+Shift+P), as in VS Code:
  one box (`shell/Palette.tsx`) searches the active repo's files
  (`git.list_files`: tracked + untracked, minus ignored and deleted, or a
  commit's tree) or, after ">", the commands (`shell/commands.ts`, "Group:
  Action" labels). Matching is fuzzysort (Sublime-style); a command can open a
  second list (branches, themes, languages). The palette acts on repo tabs
  through a small event bus (`lib/bus.ts`), never by running git itself;
  destructive commands (force push) stay out of it. Ctrl+P is caught in the
  capture phase, so it works inside the editor and WebView2 doesn't print.
- Following imports (Ctrl+click in Files): `links.ts` finds imports and links
  by language with regexes (TS/JS, CSS/SCSS/Less, Rust, Go, Markdown, HTML,
  Python, C/C++) and turns each into candidate repo paths: relative paths,
  tsconfig/jsconfig `paths` and `baseUrl`, `mod`/`crate::`/`super::` and
  workspace crates, the `go.mod` module, Python packages. `git.stat_paths`
  (≤ 64 per call, working tree or a commit) says which exist; the first one
  opens. No language server: external packages aren't followed.
- Go to definition (Ctrl+click on a name, `definitions.ts`), still without a
  language server: per-language patterns (functions, variables, constants,
  types, methods, fields…) written once as JS regexes and translated to POSIX
  ERE. In order: the file the name is imported from (resolved like an
  import), this file (the nearest definition above, for locals), then the
  whole repo with `git.grep` (`git grep -E`, same language, working tree with
  untracked files or a commit; module v14). One result jumps to its line;
  several open a picker. No types: `obj.save()` offers every `save`. The
  Folder tab has no repo search, only the first two steps.
- HTML preview (`HtmlView.tsx`): by default the page goes into a `srcdoc`
  iframe without scripts, its relative files inlined as data URLs, and a CSP
  with no network. Running its scripts is the user's choice (once, or always
  for a folder: `settings.preview.trusted`). The page is then served by the
  shell's `preview:` protocol (`src-tauri/src/preview.rs`, files through the
  agent) under a random per-page token that maps to one repo and commit, in
  an iframe sandboxed with `allow-scripts` only. That origin has no
  capabilities, so Tauri refuses its IPC (checked on Windows: `invoke` from a
  page has no effect, although `__TAURI_INTERNALS__` is injected into the
  frame); never grant it any. Internet is a second choice, kept in the
  token's CSP. WebView2 runs the frame in its own process, so a busy page
  doesn't block the app; WebKitGTK (Linux) is not checked yet.
  A running page can read what the protocol serves, so it serves less than
  the repo: no path with a dot segment (`.git`, `.env`…), no symlink
  (`fs.read_bytes`/`git.read_bytes` refuse them), and in a working tree no
  file git ignores, except under the folder of a page that is ignored itself
  (a build in `dist/`). CSP doesn't cover WebRTC: a page can still send data
  out through STUN/TURN (checked, also with
  `--force-webrtc-ip-handling-policy`), so the notice says so instead of
  promising no network.
- Markdown renders by default (Rendered / Source): react-markdown with GFM,
  emoji, GitHub alerts, KaTeX math and Mermaid (loaded only when a document
  has a diagram). Repo content is untrusted, so raw HTML goes through
  rehype-sanitize with GitHub's schema, Mermaid runs with securityLevel
  `strict`, the CSP still blocks scripts and remote images, repo images come
  as data URLs from `git.read_bytes` (≤ 10 MiB), and external links open in
  the browser through the opener plugin (http, https, mailto, tel only).
- Diffs: the agent returns data, not diff text. `git.commit_details` gives a
  commit's message and its files against the first parent (`diff-tree -M`,
  name-status + numstat, so renames and binaries are known), and
  `git.file_versions` gives both sides of one file for a commit, staged
  (HEAD → index), unstaged (index → disk) or untracked change, with
  `read_file`'s limits. The UI draws them with `@codemirror/merge`: unified,
  split or whole file, word-level highlights, syntax colors, wrapping,
  unchanged runs folded to N context lines, Alt+↑/↓ between changes, and
  "ignore whitespace" as a line diff of whitespace-stripped lines (like
  `git diff -w`). Options live in `Settings.diff`. When one side is all LF and
  the other all CRLF (`core.autocrlf` checkouts), lines are compared without
  their endings.
- Languages: English (source and fallback), Spanish, Japanese and Korean, with
  i18next + react-i18next. Texts live in `src/i18n/locales/<lang>.json`
  (i18next JSON v4: plural keys follow each language's CLDR categories, and
  tools like Weblate read the format), keys are typed against `en.json`, and
  `scripts/check-locales.mjs` (part of `pnpm build`) fails on missing keys,
  plural forms or `{{variables}}`. The first start follows the system
  language; Settings › Language can fix one (`Settings.language`). `<html
  lang>` follows the UI language for screen readers and CJK glyph shapes
  (Han unification), and `:lang()` picks the Japanese or Korean fallback
  fonts. Agent results carry `OpOutcome.message` (git module v5) so the UI
  words them itself; git's own output stays in git's language.
- Updating a branch without checking it out (git module v13):
  `git.update_branch` runs `fetch <remote> <merge>:refs/heads/<branch>`
  with the branch's own `branch.<name>.remote`/`.merge`, which git only
  fast-forwards (a diverged branch is refused and reported as such) and
  refuses for a branch checked out anywhere (the UI offers Pull for the
  current one; one open in another worktree is reported). A remote branch
  fetches alone (`+refs/heads/x:refs/remotes/<remote>/x`).
- File icons: Material Icon Theme (MIT) through a Vite plugin
  (`vite.config.ts`): `virtual:file-icons` is its VS Code manifest reduced
  to name/extension/folder → icon, and its SVGs are served as
  `/file-icons/<icon>.svg` (copied into the build), loaded on first view.
- Tool windows: extras that aren't the core open in their own app window
  (`open_tool_window`, labels `logs` and `dictionary`), never modal, closed
  with the main window. The page reads `window.__DEBUTUURU_VIEW__` to render
  the tool instead of the app.
- Logs: `debutuuru_core::trace` records each git command (args, time, exit
  code, stderr shortened to 8 KiB) only while a sink is set; otherwise it
  costs one atomic load. The `set_logging` agent method (protocol-level,
  additive) sets the sink, and the agent sends a `log.command` event per
  command. The shell turns logging on in every agent (and WSL agents started
  later) when the log window opens and off when it closes, adds a line per
  UI request, and sends lines to that window only. Prompt answers never
  appear: they go through askpass, never in arguments.
- UI dictionary: reads the translations the app already ships
  (`i18n.getResourceBundle`), UI language beside the one chosen to learn.
- Deleting branches (git module v12): `git.branch_deletion_info` checks
  each branch first (checked out here or in a worktree, merged into HEAD,
  commits no other ref has via `rev-list <ref> --not --exclude=<ref> --all`,
  commits not pushed via `x@{upstream}..x`), so the UI explains the
  consequences before deleting. `git.delete_branches` runs `git branch -d`
  (or `-D` when the user chose to) per branch, so one refusal doesn't stop
  the rest; `git.delete_remote_branches` is a remote operation
  (`push <remote> --delete`).
- A file's changes in Files (git module v11): `DiffSource::Head` (HEAD →
  working tree, staged and unstaged together) for files with uncommitted
  changes, else `git.last_change` (`git log -1 --follow`, with the old name
  when that commit renamed it) shown as that commit's diff. The panel says
  which of the two it is. Side panels can be hidden (`Settings.layout`).
- Folders of repositories (git module v10): opening a folder asks the agent
  `git.find_repos` first. Inside a repository it opens as before; otherwise
  the agent lists the clones and worktrees (`.git` folder or file) up to two
  levels down, skipping hidden folders and `node_modules`/`target`/…, and
  the UI opens them as a tab group (`Session.groups`, with
  `recent_groups`). More than 8 found: the user picks which. The agent does
  the search, so WSL folders are searched inside WSL. Names shown for tabs,
  recents, the palette and worktrees add parent folders only when two would
  look the same (`lib/names.ts`).
- Folder tab (`fs` module v1): a group's own folder is also a tab (the first
  of the group; a tab key that is a group's `folder` is a folder, not a
  repo), for the files next to the repositories, such as agents' notes. The
  agent's `fs.*` methods browse it read-only with the same `TreeEntry`/
  `FileContent` types as Files (`debutuuru_core::files::Folder`, which the
  working tree reuses), paths never leave the folder, and repositories inside
  come as `submodule`. `fs.watch` watches the folder itself plus every
  subfolder that isn't a repository or `node_modules`-like (inotify needs a
  watch per folder), picking up new subfolders after each change; the repos
  have their own watchers. Favorites (`Session.bookmarks`, per tab path) work
  the same in Files and in the Folder tab (`FileTree.tsx`).
- Tags (git module v9): `Snapshot.tags` lists them with one `for-each-ref`
  (kind, peeled commit, tagger, date, message without the signature, whether
  it's signed; signatures aren't verified). `git.create_tag` and
  `git.delete_tag` are local; `git.push_tag` (push, or `--delete` on the
  remote) is a remote operation like push, so it gets progress, cancel and
  askpass prompts, against `origin` or the only remote. Whether a tag is
  already on the remote isn't shown: knowing it needs `git ls-remote`, a
  network call that may ask for credentials.
- Terminal (stage 1): the agent's `term` module (`term.spawn/write/resize/
  kill`, events `term.output`/`term.exit`) runs programs in a pseudo-terminal
  with portable-pty (ConPTY on Windows); output is decoded as UTF-8 across
  reads. The UI is xterm.js 6 (fit + WebGL addons) in a bottom panel with
  tabs, resizable, or maximized to the whole window ("terminal only"). Ctrl+`
  shows it; inside it, keys go to the program except Ctrl+Shift+P, Ctrl+` and
  Ctrl+,. Profiles: the shell detects them (`term_profiles`: PowerShell 7,
  Windows PowerShell, cmd, Git Bash and each WSL distro on Windows; `$SHELL`
  and `/etc/shells` on Unix), and the user adds their own in Settings ›
  Terminal (`Settings.terminal`). WSL profiles run `wsl.exe -d <distro> --cd
  <path>` in the local agent, like Windows Terminal, so the agent inside WSL
  isn't needed. Colors come from the theme tokens with a transparent
  background; Nerd Fonts are font fallbacks for prompt icons. Tabs show the
  profile's icon (simple-icons, CC0, drawn in the text color) and can be
  renamed. Debutuuru stays MIT: Warp (AGPL-3.0) is a reference for ideas, not
  code. Next stages: command blocks via OSC 133 shell integration and an
  editor-style input (2), splits and restoring sessions (3).

## Roadmap

| Phase | Delivers |
| --- | --- |
| 0. Foundation | Workspace restructure (protocol, agent), React/Vite app, generated TS types, CI with Node, CLAUDE.md. |
| 1. Git MVP | Open local and WSL repos through agents, virtualized graph, branches, worktrees, status/stage/commit/diff, auto-refresh, single instance + tabs, `debutuuru .` on Windows/Linux/WSL. |
| 2. Remotes | Fetch, pull and push with askpass dialogs, progress and cancel. |
| 3. Distribution | Installers bundling the Linux agent, updater, settings migrations, first public release. |
| 4. Modules | Terminals + task runner, GitHub/GitLab, containers and services, each as an agent module and a UI feature. |
