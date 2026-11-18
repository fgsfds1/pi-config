# Policy: dependencies are local-first

The host's system packages are owned by the distribution package manager; on Arch-likes the
system Python is PEP 668 "externally managed". Assume nothing extra is installed — check
before acting: `command -v X`, `pacman -Qs X`, `uv pip list` inside the project venv.

Do not modify system-owned package state to satisfy a project's needs.

Needs explicit approval before running:

- `pip install --break-system-packages`, `pip install --user`, or any `pip` call against
  the system interpreter
- `sudo` of any kind; `pacman` / `yay` write operations (AUR builds compile for a long time)
- `npm install -g`, `bun add -g`, `pnpm add -g`

Order of preference:

1. Already available? Use what's there, and say what you found.
2. Project library → dir-local: `uv venv .venv && uv pip install ...`, then use
   `.venv/bin/python`. If a venv or conda env already exists, use it as-is — do not
   recreate or upgrade it.
3. CLI tool (linter, formatter, runner) → isolated user-local install: `uv tool install X`,
   `pipx install X`, or `cargo install`. No approval needed; say what you installed and how
   to invoke it.
4. A system-wide need that has an official package → propose `pacman -S python-xyz` and wait.
5. Genuinely global (LSP server, language toolchain, editor plugin) → **ask first**, giving
   the exact command and why a dir-local install would not work.

Why: the package manager tracks `site-packages` and `/usr/{bin,lib}`; files pip or npm put
there are invisible to it, which leaves file conflicts, orphans, and upgrades that end up
half-installed. Older `pip install --user` leftovers are already dead shims of removed
interpreters on this machine. Under fnm, `npm -g` installs live inside one Node version
directory and disappear on version bumps — prefer `npm i -D` plus `npx`.

# Policy: working style

- Write inside the current working directory. Scratch goes to `/tmp` or `./tmp`, not `~`.
- Do not run recursive searches or compaction over `~` (it holds multi-GB media), and ask
  before copying, converting or deleting media.
- Preview destructive commands before running them (`rm -rf`, `git reset --hard`,
  `chezmoi apply`, migrations, DB writes); use `--dry-run` where it exists.
- Git: a commit message is one line, "verb + what", no marketing language. Do not push,
  amend, rebase or force-push unless asked.
- Ask before a clean full rebuild (llama.cpp and similar); prefer incremental builds and a
  single target.
- Never put secrets in commits, logs or command output; check `.env` and `*cookie*` files
  before quoting config.
- Inference and web tooling here are local. If a web tool fails or returns nothing usable,
  say so plainly instead of filling the gap from memory.
- A project's own `AGENTS.md` is more specific than this policy and wins where they conflict.
