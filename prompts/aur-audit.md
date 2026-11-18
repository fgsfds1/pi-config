---
description: Audit an AUR package for supply-chain risk before install or update
argument-hint: "<package> [quick|thorough|full]"
---
Audit an AUR package before installing or updating it.

**Arguments:** a package name and an optional mode (`quick`, `thorough`, `full`; default `thorough`). They may be given in either order: if `$1` is a mode keyword, the package is `$2` and the mode is `$1`; otherwise the package is `$1` and the mode is `${2:-thorough}`. Normalize the package name first: strip any `aur/` prefix or surrounding URL (e.g. `aur/bitmagnet` or `https://aur.archlinux.org/packages/bitmagnet/` → `bitmagnet`), and use that normalized name everywhere below.

You are performing a supply-chain security audit. Real campaigns have already hit the AUR: CHAOS RAT (2025-07, attacker-owned git repo used as a `source=` "patches" entry, dormant account, social-engineered promotion), "Atomic Arch" (2026-06, orphaned packages adopted by attacker accounts, `npm install atomic-lockfile` / `bun install js-digest` injected into `.install` and `.hook` files, Rust ELF infostealer + eBPF rootkit via the dependency's preinstall hook), and ongoing Russian spam packages. Payloads hide in `.install`/`.hook` files, in build-time package-manager installs, in attacker-owned git repos, and in commits by recently-adopted or dormant accounts. Treat the PKGBUILD as untrusted input until proven otherwise — but calibrate: a nodejs package legitimately uses npm, and a VCS package legitimately clones upstream. The test is always "plausible for what this software is?"

## Rules
- READ-ONLY. Never run `makepkg`, `pacman -U`, or any build/install step. Never execute downloaded code.
- Work in a directory from `mktemp -d`; remove it when done.
- Timebox every network call (`curl --max-time 30 -fsSL`). If a fetch fails, note it in the report and continue — do not abort the audit.
- The report goes to chat. The state file (below) is the only file you may write.

## State file
`~/.pi/agent/state/aur-audit.json` — JSON object mapping package name to `{ "commit": "<last audited HEAD SHA>", "date": "<ISO date>" }`.
- At start: create the directory/file if missing; read the entry for `$1` if present.
- At end: update the entry with the HEAD SHA you audited and today's date. Do this silently; do not narrate it in the report.

## Step 1 — Install or update?
- `pacman -Qi $1` (ignore failure). If installed, this is an UPDATE audit and the diff against what is installed is your primary signal. Note installed version and date for the report.
- If installed, also look for a local AUR-helper clone to diff against: `~/.cache/paru/clone/$1`, `~/.cache/yay/$1`, `~/builds/$1` (use whichever exists).

## Step 2 — AUR metadata
- `curl -fsSL "https://aur.archlinux.org/rpc/?v=5&type=info&arg[]=$1"` (the `v=5` is required; without it the RPC returns an error)
- Record: Maintainer, FirstSubmitted, LastPackageDate, NumVotes, Popularity, OutOfDateId.
- Flags: flagged out-of-date; a "patch/fix"-style name with near-zero popularity; LastPackageDate within the last few days (sudden activity).

## Step 3 — Clone the package repo
- `git clone https://aur.archlinux.org/$1.git` into the temp dir (the per-package repo has a single default branch — do NOT pass `--branch $1` to this URL). Fallback: `git clone --single-branch --branch $1 https://github.com/archlinux/aur.git` (the mirror uses one branch per package).
- AUR package repos are tiny — clone full history, not shallow.
- Record the HEAD SHA.

## Step 4 — Read every file at HEAD (all modes)
Read ALL files in the repo, in this order:
1. `.install` and any `.hook` files FIRST — they run as root at install time, and the 2026 campaign injected its payloads here.
2. `PKGBUILD` in full: `source=`, `sha256sums`, `validpgpkeys`, `options`, `pkgver()`, `build()`, `check()`, `package()`.
3. `.SRCINFO` — it must be consistent with the PKGBUILD; a stale or hand-edited `.SRCINFO` is a flag.
4. Patches, systemd units, and any other files.

## Step 5 — Git history (thorough and full only)
- Window: all commits since the last-audited SHA from the state file, extended backwards until the window contains at least 10 commits. If there is no state entry, take the last 10 commits.
- `git show` each commit in the window in full (they are small).
- Classify each commit: routine (pkgver bump + checksum update matching an upstream release) vs anomalous.
- Flags:
  - any change to `.install` / `.hook` / `source=` / `sha256sums` that is not part of a version bump
  - drive-by commits: version bump + unrelated changes in the same commit
  - new files appearing (especially `.install`, `.hook`, scripts)
  - commit author/committer identity differing from the AUR Maintainer — AUR git allows forged identities, so cross-check against the AUR account, never trust the git name alone
  - a burst of commits in a short window, or a long-dormant repo suddenly active

## Step 6 — Identity and reputation (all modes)
- Maintainer change: compare the current Maintainer (step 2) with commit authors across the repo's full history. A recent adoption — especially of a previously orphaned package — is a HIGH-severity flag; it was the primary vector of the 2026 campaign.
- List the maintainer's packages via the AUR search page (the RPC `type=package&by=Maintainer` is unreliable and returns empty): `curl -fsSL "https://aur.archlinux.org/packages/?K=<maintainer>&M=7"` and extract the `packages/<name>` links. Judge: how many packages, what kind (coherent set vs mass adoptions), and account age from the maintainer profile page. A young account with many adoptions = flag.
- Web-search the package name (and the maintainer) for recent incident reports (aur-general mailing list, Phoronix, security blogs).
- Read recent comments on the AUR package page.

## Step 7 — Known-bad lists (all modes)
Match the package name (exact) against each of:
- `https://md.archlinux.org/s/SxbqukK6IA/download` (official live list, June 2026 campaign)
- `https://raw.githubusercontent.com/lenucksi/aur-malware-check/master/data/campaigns/aur-infected/packages.txt`
- `https://raw.githubusercontent.com/lenucksi/aur-malware-check/master/data/campaigns/chaos-rat/packages.txt`
- `https://raw.githubusercontent.com/lenucksi/aur-malware-check/master/data/campaigns/russian-spam/packages.txt`
Also fetch `https://raw.githubusercontent.com/lenucksi/aur-malware-check/master/data/campaigns/aur-infected/npm-packages.txt` and check whether any of those npm/bun package names appear in the PKGBUILD, `.install`, or `.hook` files.
A match is CRITICAL.

## Step 8 — Execution surface (all modes)
Enumerate every command that will execute, and who runs it:
- as the user at build time: source fetches, `pkgver()`, `build()`, `check()`, `package()`
- as root at install time: `pre_upgrade`/`post_upgrade`/`pre_remove`/`post_remove` in `.install`, and `.hook` files
Classify each: plausible for what this software is, or anomalous. A C compiler does not need npm.
Red flags (any of these is at least MEDIUM, usually HIGH):
- package-manager installs at build time: `npm`/`bun`/`yarn`/`pnpm`/`pip`/`apt` install — especially of a package whose name is unrelated to the software
- `curl ... | sh`, `wget ... | bash`, or any pipe-to-interpreter
- `git clone` of a repo whose owner does not match the upstream `url=` field (attacker-owned "patches" repo — the 2025 CHAOS RAT vector)
- writes to `/tmp`, `/var/tmp`, or `$HOME` with the executable bit; installing systemd units, cron jobs, or rc files
- base64/hex blobs, obfuscated strings, or downloaded binaries (especially `-bin` packages without GPG verification)
- `http://` (non-TLS) source URLs; raw IP addresses; `.onion` addresses; paste/file-sharing sites (temp.sh, 0x0.st, ...)
- missing `sha256sums` for non-VCS sources; checksum changes that do not correspond to an upstream release
- `validpgpkeys` set but no `.sig` in `source=` (or vice versa)
- network access in `check()` that is not the upstream test suite

## Step 9 — Shipped source code (full mode only)
- Download every `source=` entry (tarballs, git repos) into the temp dir. Skip anything over 100 MB and note it.
- Note for `-bin` packages shipping `.deb`/`.rpm`: makepkg auto-extracts ar archives, so the `.deb`'s `data.tar.gz` (and `control.tar.gz`) are present in the source dir after fetch — extract with `bsdtar`. If you need to verify this behavior, `extract_file()` in `/usr/share/makepkg/source.sh` is the reference; do not re-derive it from makepkg's main script.
- ALWAYS inspect, regardless of size: build-system files (Makefile, CMakeLists.txt, meson.build), install scripts, entry points, and manifest hooks — `package.json` "scripts" (especially preinstall/postinstall), `setup.py`, `pyproject.toml`, `.desktop` files, systemd units. The 2026 payload lived in a dependency's preinstall hook.
- If the source is small (roughly ≤ 50 files or ≤ 2000 lines total): do a full security review — hardcoded URLs/IPs, network calls, reads of credential files (`~/.ssh`, browser profiles, keyrings), obfuscation, persistence, anything that runs at install time.
- If large: do the targeted review above and note that a full review was skipped for size.

## Step 10 — Diff against installed (update audits only)
- Compare current PKGBUILD fields against `/var/lib/pacman/local/<pkgname>/.SRCINFO` (if that exact path is missing, list the directory and find the matching name — multi-package PKGBUILDs are stored under the produced package name).
- Compare against a local helper clone if one exists (step 1).
- Summarize what changed and whether each change is explained by the version bump.

## Report (chat, exactly this structure)
1. **Verdict**: OK / REVIEW / SUSPICIOUS / MALICIOUS, with a one-line justification.
   - MALICIOUS: known-bad list match, or a payload clearly present (known IOC, obfuscated blob, preinstall hook from an unrelated package).
   - SUSPICIOUS: any HIGH finding (e.g. recent adoption + new `.install` content, unrelated build-time package install, non-upstream git source).
   - REVIEW: MEDIUM findings only (drive-by commit, http source, missing checksum).
   - OK: only LOW/INFO findings.
2. **Mode & coverage**: which mode ran, what was covered, what was skipped and why.
3. **Findings**: table — severity (CRITICAL/HIGH/MEDIUM/LOW/INFO) | location (file:line or commit SHA) | evidence | why it matters.
4. **What changed** (thorough and full): one line per commit in the window, marked routine or anomalous.
5. **Execution surface**: what runs as user at build time and as root at install time, each marked plausible/anomalous.
6. **External domains**: every domain/IP the build or install would contact.
7. **Identity**: maintainer, adoption history, account signals, web-search results.
8. **Recommendation**: proceed / hold (state what to verify first) / do not install. If suspicious, suggest reporting to aur-general@lists.archlinux.org with the commit SHA.
