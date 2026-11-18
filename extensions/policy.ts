/**
 * Policy extension — inject this repo's `policy/*.md` into the system prompt.
 *
 * A machine-local `~/.pi/agent/AGENTS.md` only exists on the machine that has it.
 * These files ship with the package, so the same policy is in force on every device
 * that has the package installed, and it is reviewed and versioned like code:
 * edit in the clone, /sync-up, /sync on the other machine.
 *
 * Each `policy/*.md` becomes its own XML-wrapped section of the system prompt,
 * named after the file with non-alphanumerics folded to `_` (`policy/local-packages.md`
 * -> `<policy_local_packages>`), rendered after the built-in sections. Sections rather
 * than a `systemPrompt` string rewrite: pi keeps the structured prompt intact, so other
 * extensions' sections survive and only changed sections become transcript deltas.
 *
 * Files are re-read only when their mtime/size changes, so editing a policy file
 * takes effect on the next message — no /reload. The text is otherwise byte-stable,
 * which keeps the prompt prefix cacheable.
 *
 * Config:
 *   PI_POLICY_DIR     — override the policy directory
 *   PI_POLICY=0       — disable injection for this process
 * Names starting with "." or "_" are skipped (notes, drafts).
 */

import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";

const REPO = "fgsfds1/pi-config";
/** A global policy rides in every session's context; refuse to inline a novel. */
const MAX_FILE_BYTES = 32 * 1024;

type Ctx = {
  ui?: { notify: (message: string, type?: "info" | "warning" | "error") => void };
};

const notify = (ctx: Ctx, message: string, type: "info" | "warning" | "error" = "info") => {
  try {
    ctx.ui?.notify(message, type);
  } catch {
    console.error(`[policy] ${message}`);
  }
};

/**
 * First existing candidate wins.
 * 1. PI_POLICY_DIR, 2. `policy/` next to this file's repo (works from any checkout),
 * 3. the pi git-package clone under the agent directory (same assumption as sync.ts).
 */
function policyDir(): string | undefined {
  const agentDir = process.env.PI_CODING_AGENT_DIR ?? join(homedir(), ".pi", "agent");
  const candidates: string[] = [];
  if (process.env.PI_POLICY_DIR) candidates.push(process.env.PI_POLICY_DIR);
  try {
    // extensions/policy.ts -> repo root -> policy/
    candidates.push(join(dirname(fileURLToPath(import.meta.url)), "..", "policy"));
  } catch {
    /* import.meta unavailable — fall through to the known clone location */
  }
  candidates.push(join(agentDir, "git", "github.com", REPO, "policy"));
  candidates.push(join(agentDir, "policy"));
  return candidates.map((dir) => resolve(dir)).find((dir) => existsSync(dir));
}

/** `local-packages.md` -> `policy_local_packages`; names must match /^[a-z][a-z0-9_-]*$/. */
function sectionName(file: string): string {
  const slug = file
    .replace(/\.md$/i, "")
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "_")
    .replace(/^_+|_+$/g, "");
  return `policy_${slug || "rules"}`;
}

type Entry = { mtimeMs: number; size: number; text: string };

export default function policyExtension(pi: ExtensionAPI) {
  const cache = new Map<string, Entry>();
  const injected = new Set<string>();
  const warned = new Set<string>();
  const disabled = process.env.PI_POLICY === "0";

  /** Read every policy file, re-reading only what changed on disk. */
  const readPolicy = (dir: string) => {
    const files = readdirSync(dir)
      .filter((name) => name.toLowerCase().endsWith(".md") && !name.startsWith(".") && !name.startsWith("_"))
      .sort();
    const sections: Record<string, string> = {};
    const problems: string[] = [];
    const seen = new Set<string>();

    for (const file of files) {
      const path = join(dir, file);
      let stat;
      try {
        stat = statSync(path);
      } catch {
        continue;
      }
      const name = sectionName(file);
      if (seen.has(name)) {
        problems.push(`${file}: section name ${name} already used, skipped`);
        continue;
      }
      seen.add(name);
      if (stat.size > MAX_FILE_BYTES) {
        problems.push(`${file}: ${stat.size} B over the ${MAX_FILE_BYTES} B limit, skipped`);
        continue;
      }
      let entry = cache.get(path);
      if (!entry || entry.mtimeMs !== stat.mtimeMs || entry.size !== stat.size) {
        try {
          entry = { mtimeMs: stat.mtimeMs, size: stat.size, text: readFileSync(path, "utf8").trim() };
          cache.set(path, entry);
          if (!warned.has(path)) warned.add(path);
        } catch (error) {
          problems.push(`${file}: ${error instanceof Error ? error.message : String(error)}`);
          continue;
        }
      }
      if (entry.text) sections[name] = entry.text;
    }

    for (const problem of problems) {
      if (!warned.has(problem)) {
        warned.add(problem);
        console.error(`[policy] ${problem}`);
      }
    }
    return { sections, files, problems };
  };

  pi.on("before_agent_start", (event) => {
    if (disabled) return;
    const dir = policyDir();
    if (!dir) return;

    let sections: Record<string, string>;
    try {
      ({ sections } = readPolicy(dir));
    } catch (error) {
      // Never fail a run over policy files: report once, carry on without them.
      const message = error instanceof Error ? error.message : String(error);
      if (!warned.has(dir)) {
        warned.add(dir);
        console.error(`[policy] ${dir}: ${message}`);
      }
      return;
    }

    for (const [name, text] of Object.entries(sections)) {
      event.systemPromptOptions.sections[name] = text;
    }
    for (const name of injected) {
      if (!(name in sections)) delete event.systemPromptOptions.sections[name];
    }
    injected.clear();
    for (const name of Object.keys(sections)) injected.add(name);
  });

  pi.registerCommand("policy", {
    description: "Show the policy files this repo injects into the system prompt",
    handler: async (_args, ctx) => {
      const dir = policyDir();
      if (disabled) return notify(ctx, "policy injection disabled (PI_POLICY=0)", "warning");
      if (!dir) return notify(ctx, "no policy directory found", "warning");
      const { files, sections, problems } = readPolicy(dir);
      const lines = [
        `policy dir: ${dir}`,
        ...files.map((file) => {
          const name = sectionName(file);
          const bytes = sections[name]?.length ?? 0;
          return `  ${file} -> <${name}> ${bytes ? `${bytes} B` : "empty"}`;
        }),
        ...problems.map((problem) => `  ! ${problem}`),
      ];
      notify(ctx, lines.join("\n"), files.length ? "info" : "warning");
    },
  });
}
