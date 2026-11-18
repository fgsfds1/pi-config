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
- A project's own `AGENTS.md` is more specific than these policies and wins where they
  conflict.
