# pi-config

My [pi](https://pi.dev) coding-agent configuration, synchronized across devices
via GitHub. Installed as a pi package: extensions, prompt templates, and skills.

## Setup (new device)

1. Install pi (see [quickstart](https://pi.dev/quickstart)).
2. Install this package — the repo is public, so **no auth is needed**:

   ```sh
   pi install git:github.com/fgsfds1/pi-config
   ```

3. **Optional, for pushing** (`/sync-up`): give the device write access —
   either add its SSH public key to GitHub, or configure a git credential
   (PAT) for `github.com`.

## Syncing

Pi keeps git packages in a live clone at
`~/.pi/agent/git/github.com/fgsfds1/pi-config` and loads resources directly
from it — **that clone is the working copy**. Edit files there; no separate
checkout needed. (Override the path with `PI_SYNC_DIR` if you move it.)

| Command | What it does |
|---|---|
| `/sync` | `git pull --rebase --autostash` in the clone → reload |
| `/sync-up [message]` | `git add -A` + commit + push in the clone → reload |

Workflow: edit files in the clone, `/sync-up "what changed"`, then `/sync`
on the other device. Conflicts are plain git conflicts — resolve in the
clone, then push.

> **Caveat:** `pi update --extensions` / `pi update --all` reset the clone to
> the remote when the remote has moved, wiping uncommitted edits. Run
> `/sync-up` first if you have unsaved changes.

## Prompt policy

`policy/*.md` files are injected into the system prompt by
`extensions/policy.ts`, so agent policy lives in this repo instead of a
machine-local `~/.pi/agent/AGENTS.md`: every device that has the package
installed gets the same rules, and they are versioned and reviewed like code.

Each file becomes its own section — `policy/local-packages.md` renders as
`<policy_local_packages>`, `policy/working-style.md` as `<policy_working_style>`.
One topic per file is the intended shape. Real sections are used rather than a
string rewrite of the whole prompt, so other extensions' prompt sections stay
intact and only changed sections become transcript deltas.

| Aspect | Behavior |
|---|---|
| Discovery | `policy/*.md`, sorted; names starting with `.` or `_` are skipped (drafts, notes) |
| Reload | a file is re-read only when its mtime/size changed, so an edit takes effect on the next message — no `/reload` |
| Position | after pi's built-in sections (`tools`, `rules`, `project_context`, `cwd`) |
| Size limit | files over 32 KB are skipped with a warning — they ride in every session's context |
| Command | `/policy` — prints the resolved directory, each file → section name, byte counts, problems |

The policy directory is resolved in this order: `PI_POLICY_DIR` → `policy/` next
to the extension file → `~/.pi/agent/git/github.com/fgsfds1/pi-config/policy` →
`~/.pi/agent/policy`. `PI_POLICY=0` disables injection for one process.

> **Don't duplicate:** an agent-directory `AGENTS.md`/`APPEND_SYSTEM.md` and this
> policy are both loaded — the same rule written in both is paid for twice.

## Web Search & Extract

`web_search` / `web_extract` are provided by a single extension
(`extensions/web-search.ts`) with **api-first, local-fallback** routing:

- **api backend** — a self-hosted [Firecrawl](https://github.com/firecrawl/firecrawl)
  instance. `web_search` calls `/v1/search`; `web_extract` calls `/v1/scrape`
  (renders JavaScript).
- **local backend** — no instance needed. `web_search` runs a local search
  engine chain (brave → google → duckduckgo → bing) built for restrictive
  firewalls; `web_extract` does a plain-HTTP fetch (no JS rendering, clearly
  labeled).

The `backend` parameter selects the routing: `auto` (default) uses the api
when it is configured and healthy, falling back to local when the api is
unavailable, fails, or returns nothing; `api` forces the api (errors instead
of falling back); `local` forces the local path.

### Configuration

| Var | Meaning |
|---|---|
| `PI_FIRECRAWL_URL` | Origin (scheme + host + port) of the instance, e.g. `http://firecrawl.internal:3002`. Do **not** include `/v1` — the client appends it. Unset or empty → api backend disabled (local paths only). Trailing slashes are trimmed. |
| `PI_FIRECRAWL_DISABLE` | Value `true` forces the api backend off even when `PI_FIRECRAWL_URL` is set. Any other value, or unset, has no effect. |
| `WEB_SEARCH_ENGINES` | Comma-separated local chain (subset/reordering of `brave,google,duckduckgo,bing`). |

Set these in your shell profile (e.g. `~/.bashrc`). The deployment target is a
**keyless** instance on a trusted internal network — the client sends no
Authorization header (the old `PI_FIRECRAWL_API_KEY` is removed).

### Security & privacy

- Every URL that will be fetched (the api `url` parameter **and** the local
  plain fetch, including every redirect target) passes an `assertPublicUrl`
  guard that denies `localhost`/`*.local` and private/loopback IPs
  (`127.*`, `0.*`, `10.*`, `169.254.*`, `172.16.*`–`172.31.*`, `192.168.*`,
  `::1`, `fc00::/7`, `fe80::/10`). A blocked URL is a clean tool error, not a
  crash. The guard is **string-based** (no DNS resolution): a public hostname
  that resolves to an internal IP is *not* caught — it is a guardrail against
  accidental or model-driven probing, not a security boundary.
- Consequence: the local fetch (and the api, for scrape targets) cannot reach
  private/loopback URLs. On an internal network, internal-page extraction
  needs the api backend pointed at a reachable instance.
- **Privacy:** the api path sends the query (search) and the target URL plus
  page content (extract) to the Firecrawl instance. On a trusted-network
  deployment that is the point; `PI_FIRECRAWL_DISABLE` and
  `backend: "local"` are the opt-outs.

## Work-time footer

`extensions/work-time.ts` adds three live timings to pi's footer, right-aligned
on the stats line immediately to the left of the model/thinking name, refreshed
once a second while pi works:

```
~/project (main)
↑12.3k ↓4.5k R98k W1.2k $0.042 12.3%/128k          work 1m 12s · turn 18s · tools 42%  anthropic/claude-opus • high
```

| Field | Meaning |
|---|---|
| **work** | Overall work time — cumulative time pi has spent actively working this session. Pauses when the agent stops (turn end) or blocks on a user prompt (permission / question). |
| **turn** | Time since the last turn — resets at the start of each agent run (a new user message that kicks off a run), counts up while the agent works, freezes at turn end. The wall-clock duration of the current (or last) work cycle. A user action that doesn't start a run (extension command, `!` bash, `/tree`) doesn't reset it. |
| **tools** | Share of work time spent actually executing tools — measured from `tool_execution_start` → `tool_execution_end` spans (not the "Thinking…" gap between a tool finishing and the next model stream), as a percentage of overall work time. The `subagent` tool is the exception: the child's reported tool time is credited instead of the wall-clock span, so a whole subagent isn't counted as tool time. |

Background tasks (`subprocess_spawn` etc.) run outside the agent loop and are
never counted. A `subagent` tool call is synchronous: the child's wall-clock
lands in **work**, and the `subagent` extension reports the child's real tool
time (summed from its tool durations) on the tool result, which this extension
credits to **tools** — so a long subagent no longer inflates the tool percentage.
In **parallel** mode the children's tool times are summed and then bounded to the
wall-clock the call actually took; a **nested** subagent (one that spawns its own)
still counts the grandchild's whole wall-clock as tool time, since only one level
of reporting is absorbed. `/work-time` prints the current numbers;
`/work-time reset` zeroes them.

**Persistence:** the cumulative counters are saved to the session via
`pi.appendEntry()` at each `agent_settled` and restored on `session_start` /
`session_tree`, so a reload or resume within the same session does not lose them.
A brand-new session starts at zero. No configuration; timings are per-session.

**Layout note:** this extension replaces pi's built-in footer (`ctx.ui.setFooter`)
and rebuilds the stats line from the same sources pi uses (`sessionManager`,
`getContextUsage()`, `model`). On a wide terminal everything fits; on a narrow one
the work-time segment is dropped first so the model name and thinking level
survive (only then is the model truncated, as pi's own footer does). pi's
auto-compact `(auto)` tag, subscription `(sub)` suffix and experimental `xp`
badge are not reachable from an extension and are omitted. If pi changes its
footer layout, update `renderFooter()` in the extension to match.

**Method:** pi wraps one user message in an agent run (`agent_start` …
`agent_settled`) that may span several turns of model + tool calls. Work time is
the wall-clock span of that loop minus any user-prompt wait. Tool time is
measured directly from tool-execution spans — the first `tool_execution_start`
of a batch to the last `tool_execution_end`, bracketed per parallel batch — so it
counts only time tools ran, not the request-prep / time-to-first-token gaps
around them (an earlier `work − model` derivation wrongly counted the
"Thinking…" gap after a tool call as tool time). Model time (sum of assistant
stream durations, `message_start` → `message_end`) is tracked for the
`/work-time` readout only; the tool percentage no longer depends on it.

## Per-device files (not synced)

These live in `~/.pi/agent/` and are intentionally **not** in this repo —
they are machine-specific or may contain secrets:

- `settings.json` — model/provider defaults, theme (see `settings.example.json`)
- `auth.json` — API keys and provider env overrides
- `trust.json` — project trust decisions (absolute paths)
- `models-store.json` — auto-generated model catalog
- `sessions/` — session history

The `.gitignore` guards against committing them by accident.

## Contents

- `extensions/`
  - `clipboard.ts` — `clipboard_read` / `clipboard_write` tools
  - `web-search.ts` — `web_search` / `web_extract` tools (Firecrawl api with local fallback) + `/websearch` command
  - `notify.ts` — desktop notifications on agent events
  - `subagent.ts` — delegate tasks to subagents (single / parallel / chain)
  - `subprocess.ts` — run subprocesses sync/async with status checks
  - `sync.ts` — `/sync` and `/sync-up` commands (this file)
  - `policy.ts` — injects `policy/*.md` into the system prompt + `/policy` command
  - `work-time.ts` — live work / turn / tool-time timers in the footer + `/work-time` command
- `policy/` — agent policy files injected by `extensions/policy.ts`
- `prompts/` — prompt templates (`.md` → `/name` commands)
- `skills/` — agent skills
