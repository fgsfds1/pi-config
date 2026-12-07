/**
 * Work-time extension — live work timers in the pi footer, beside tokens/context/model.
 *
 * Renders a custom footer (ctx.ui.setFooter) that mirrors pi's built-in footer —
 * pwd line, a stats line, and any other extensions' setStatus() lines — but
 * inserts the work-time numbers right-aligned on the stats line, immediately to
 * the left of the model/thinking name:
 *
 *   ~/project (main)
 *   ↑12.3k ↓4.5k R98k W1.2k $0.042 12.3%/128k          work 1m 12s · turn 18s · tools 42%  anthropic/claude • high
 *
 * Three timings, refreshed once a second while pi works:
 *
 *   work   — overall work time: cumulative time pi has spent actively working
 *            this session. Pauses when the agent stops (turn end / settled) or
 *            blocks on a user prompt (permission / question). Background tasks
 *            (subprocess_spawn etc.) run outside the agent loop, never counted.
 *            A subagent tool call is synchronous: the child's wall-clock counts
 *            as work, and its real tool time is credited from the timing the
 *            subagent extension reports on the tool result (see tools below).
 *   turn   — time since the last turn: resets at the start of each agent run
 *            (a new user message that kicks off a run), counts up while the agent
 *            works, freezes at turn end. Wall-clock duration of the current (or,
 *            when idle, last) work cycle. A user action that doesn't start a run
 *            (an extension command, `!` bash, `/tree`) does not reset it.
 *   tools  — share of work time spent actually executing tools, measured from
 *            tool_execution_start → tool_execution_end wall-clock spans (never
 *            the "Thinking..." gap between a tool finishing and the next model
 *            stream), as a percentage of overall work time. The subagent tool is
 *            the exception: the child's reported tool time is credited instead of
 *            the wall-clock span, so a whole subagent isn't counted as tool time.
 *
 * Persistence: the cumulative counters (overall work, model, last cycle) are
 * saved to the session via pi.appendEntry() at each agent_settled and restored
 * on session_start / session_tree, so a reload or resume within the same session
 * does not lose them. A brand-new session starts at zero. Timings are otherwise
 * per-session; they are not shared across sessions.
 *
 * Method: pi wraps one user message in an agent run (agent_start … agent_settled)
 * that may span several turns of model+tool calls. Work time is the wall-clock
 * span of that loop, minus any user-prompt wait. Tool time is measured directly
 * from tool-execution spans (first tool_execution_start of a batch to the last
 * tool_execution_end), bracketed per parallel batch — so it counts only time
 * tools ran, not the request-prep / time-to-first-token gaps around them. The
 * subagent tool is credited the child's reported tool time (the subagent
 * extension sums the child's tool durations and reports them via the tool
 * result's details.timing) rather than the subagent's wall-clock span.
 * Model time (sum of assistant stream durations) is tracked for the /work-time
 * readout only; the tool percentage no longer depends on it. (An earlier version
 * derived tool time as work − model, which wrongly counted the "Thinking..."
 * gap after a tool call as tool time.)
 *
 * NOTE: this replaces the built-in footer. The stats line is rebuilt from
 * ctx.sessionManager / ctx.getContextUsage() / ctx.model (same sources the
 * built-in footer uses); pi's auto-compact "(auto)" tag, subscription "(sub)"
 * suffix and experimental "xp" badge are not reachable from an extension and are
 * omitted. If pi changes its footer layout, update renderFooter() below to match.
 *
 * Commands:
 *   /work-time          print the current timings
 *   /work-time reset    zero the counters (and the persisted state)
 */

import { isAbsolute, relative, resolve, sep } from "node:path";
import type {
  ExtensionAPI,
  ExtensionContext,
  ReadonlyFooterDataProvider,
  SessionEntry,
} from "@earendil-works/pi-coding-agent";
import type { Usage } from "@earendil-works/pi-ai";
import { truncateToWidth, visibleWidth, type TUI } from "@earendil-works/pi-tui";

const ENTRY_TYPE = "work-time-state";
const TICK_MS = 1000;

// --- helpers mirrored from pi's built-in footer (so the output looks native) ---

/** Human duration: `42s`, `4m 07s`, `1h 02m`. */
function formatDuration(ms: number): string {
  if (!Number.isFinite(ms) || ms < 0) ms = 0;
  const total = Math.round(ms / 1000);
  const h = Math.floor(total / 3600);
  const m = Math.floor((total % 3600) / 60);
  const s = total % 60;
  if (h > 0) return `${h}h ${m.toString().padStart(2, "0")}m`;
  if (m > 0) return `${m}m ${s.toString().padStart(2, "0")}s`;
  return `${s}s`;
}

/** Compact token count, identical to pi's footer formatTokens. */
function formatTokens(count: number): string {
  if (count < 1000) return count.toString();
  if (count < 10000) return `${(count / 1000).toFixed(1)}k`;
  if (count < 1000000) return `${Math.round(count / 1000)}k`;
  if (count < 10000000) return `${(count / 1000000).toFixed(1)}M`;
  return `${Math.round(count / 1000000)}M`;
}

/** Replace $HOME with ~, identical to pi's footer formatCwdForFooter. */
function formatCwdForFooter(cwd: string, home: string | undefined): string {
  if (!home) return cwd;
  const resolvedCwd = resolve(cwd);
  const resolvedHome = resolve(home);
  const rel = relative(resolvedHome, resolvedCwd);
  const insideHome =
    rel === "" || (rel !== ".." && !rel.startsWith(`..${sep}`) && !isAbsolute(rel));
  if (!insideHome) return cwd;
  return rel === "" ? "~" : `~${sep}${rel}`;
}

/** Collapse control chars/whitespace for a single-line status, like pi's footer. */
function sanitizeStatusText(text: string): string {
  return text.replace(/[\r\n\t]/g, " ").replace(/ +/g, " ").trim();
}

type Totals = {
  input: number;
  output: number;
  cacheRead: number;
  cacheWrite: number;
  cost: number;
  /** Cache-hit rate of the most recent assistant message, % (undefined if none). */
  latestCacheHitRate: number | undefined;
};

/** Sum usage across the session, mirroring pi's footer token accounting. */
function sumUsage(entries: readonly SessionEntry[]): Totals {
  const totals: Totals = {
    input: 0,
    output: 0,
    cacheRead: 0,
    cacheWrite: 0,
    cost: 0,
    latestCacheHitRate: undefined,
  };
  const add = (u: Usage | undefined) => {
    if (!u) return;
    totals.input += u.input ?? 0;
    totals.output += u.output ?? 0;
    totals.cacheRead += u.cacheRead ?? 0;
    totals.cacheWrite += u.cacheWrite ?? 0;
    totals.cost += u.cost?.total ?? 0;
  };
  for (const entry of entries) {
    if (entry.type === "message") {
      const msg = entry.message as { role?: string; usage?: Usage };
      if (msg.role === "assistant") {
        add(msg.usage);
        const u = msg.usage;
        if (u) {
          const promptTokens = (u.input ?? 0) + (u.cacheRead ?? 0) + (u.cacheWrite ?? 0);
          // Mirror pi's built-in footer: reset to undefined when the most recent
          // assistant message has zero prompt tokens, so a trailing zero-token
          // message doesn't leave a stale CH% on the stats line.
          totals.latestCacheHitRate =
            promptTokens > 0 ? ((u.cacheRead ?? 0) / promptTokens) * 100 : undefined;
        }
      } else if (msg.role === "toolResult") {
        add(msg.usage);
      }
    } else if (entry.type === "compaction" || entry.type === "branch_summary") {
      add((entry as { usage?: Usage }).usage);
    }
  }
  return totals;
}

type Timers = {
  overallMs: number;
  segmentStart: number | undefined;
  lastSegmentMs: number;
  pastModelMs: number;
  segModelMs: number;
  /** Cumulative tool-execution time from completed segments (event-measured). */
  pastToolMs: number;
  /** Tool-execution time in the current segment. */
  segToolMs: number;
  /** Number of tools currently executing (for parallel-batch bracketing). */
  activeTools: number;
  /** Wall-clock start of the current tool batch; undefined when none running. */
  toolWaitStart: number | undefined;
  /** When a user prompt paused an open tool span, the pause start (to shift it). */
  toolPauseStart: number | undefined;
  clockRunning: boolean;
  clockStart: number;
  agentRunning: boolean;
  pausedForPrompt: boolean;
};

type PersistedState = {
  overallMs: number;
  pastModelMs: number;
  pastToolMs: number;
  lastSegmentMs: number;
};

type Stats = {
  totalWork: number;
  turnMs: number;
  toolMs: number;
  toolPct: number;
  liveModel: number;
};

export default function workTimeExtension(pi: ExtensionAPI) {
  let ctx: ExtensionContext | undefined;
  let footerTui: TUI | undefined;
  let timer: ReturnType<typeof setInterval> | null = null;
  let assistantStepStart: number | undefined;
  // Wall-clock start of the current subagent tool call, to bound its tool time.
  let subagentSpanStart: number | undefined;

  const t: Timers = {
    overallMs: 0,
    segmentStart: undefined,
    lastSegmentMs: 0,
    pastModelMs: 0,
    segModelMs: 0,
    pastToolMs: 0,
    segToolMs: 0,
    activeTools: 0,
    toolWaitStart: undefined,
    toolPauseStart: undefined,
    clockRunning: false,
    clockStart: 0,
    agentRunning: false,
    pausedForPrompt: false,
  };

  const now = () => performance.now();

  function resetAll() {
    t.overallMs = 0;
    t.segmentStart = undefined;
    t.lastSegmentMs = 0;
    t.pastModelMs = 0;
    t.segModelMs = 0;
    t.pastToolMs = 0;
    t.segToolMs = 0;
    t.activeTools = 0;
    t.toolWaitStart = undefined;
    t.toolPauseStart = undefined;
    t.clockRunning = false;
    t.clockStart = 0;
    t.agentRunning = false;
    t.pausedForPrompt = false;
    assistantStepStart = undefined;
  }

  function computeStats(): Stats {
    const n = now();
    // Live "work" uses the pausable clock, NOT the segment wall-clock: during a
    // user-prompt pause the clock is stopped (clockRunning=false) so work freezes,
    // while "turn" keeps counting (segmentStart is wall-clock, by design). Using
    // segmentStart here would double-count the pre-pause interval and keep ticking
    // through the pause (the bug an earlier version had).
    const liveWork = t.clockRunning ? n - t.clockStart : 0;
    const totalWork = t.overallMs + liveWork;
    const segWork = t.segmentStart !== undefined ? n - t.segmentStart : 0;
    const liveModel = t.pastModelMs + t.segModelMs;
    // Tool time is measured directly from tool-execution spans, NOT derived as
    // work − model: the latter also counts request-prep / time-to-first-token
    // gaps (the "Thinking..." window after a tool call) as tool time.
    const toolMs = t.pastToolMs + t.segToolMs;
    // Clamp to 100 as defense-in-depth (tool spans are paused across prompts too,
    // but a stray overlap should never render e.g. 137%).
    const toolPct = totalWork > 0 ? Math.min(100, Math.round((toolMs / totalWork) * 100)) : 0;
    const turnMs = t.segmentStart !== undefined ? segWork : t.lastSegmentMs;
    return { totalWork, turnMs, toolMs, toolPct, liveModel };
  }

  function persist() {
    try {
      pi.appendEntry<PersistedState>(ENTRY_TYPE, {
        overallMs: t.overallMs,
        pastModelMs: t.pastModelMs,
        pastToolMs: t.pastToolMs,
        lastSegmentMs: t.lastSegmentMs,
      });
    } catch {
      /* persistence is best-effort; never break a run over it */
    }
  }

  function restore() {
    // getBranch() (not getEntries()) — pi's docs advise rebuilding from the
    // current branch, since abandoned branches are alternative histories. It
    // still includes custom entries (it walks parentId with no type filter), so
    // persistence survives; it just won't resurrect counters from a branch the
    // user navigated away from.
    const entries = ctx?.sessionManager.getBranch() ?? [];
    let found: Partial<PersistedState> | undefined;
    for (const e of entries) {
      if (e.type === "custom" && e.customType === ENTRY_TYPE && e.data) {
        found = e.data as Partial<PersistedState>;
      }
    }
    // Validate each field is a finite number: a hand-edited or legacy entry with
    // a non-numeric field would otherwise poison the counters (e.g. string +=).
    const num = (v: unknown): number =>
      typeof v === "number" && Number.isFinite(v) ? v : 0;
    t.overallMs = num(found?.overallMs);
    t.pastModelMs = num(found?.pastModelMs);
    t.pastToolMs = num(found?.pastToolMs);
    t.lastSegmentMs = num(found?.lastSegmentMs);
    // Live segment state always starts fresh on (re)load.
    t.segmentStart = undefined;
    t.segModelMs = 0;
    t.segToolMs = 0;
    t.activeTools = 0;
    t.toolWaitStart = undefined;
    t.toolPauseStart = undefined;
    t.clockRunning = false;
    t.clockStart = 0;
    t.agentRunning = false;
    t.pausedForPrompt = false;
    assistantStepStart = undefined;
  }

  function refresh() {
    footerTui?.requestRender();
  }

  /** Rebuild pi's footer, with the work-time numbers right-aligned before the model. */
  function renderFooter(width: number, footerData: ReadonlyFooterDataProvider): string[] {
    if (!ctx) return []; // defensive: never render with a torn-down context
    const theme = ctx.ui.theme;

    // Line 1 — pwd (+ git branch + session name).
    let pwd = formatCwdForFooter(ctx!.cwd, process.env.HOME || process.env.USERPROFILE);
    const branch = footerData.getGitBranch();
    if (branch) pwd = `${pwd} (${branch})`;
    const sessionName = ctx!.sessionManager.getSessionName();
    if (sessionName) pwd = `${pwd} • ${sessionName}`;
    const pwdLine = truncateToWidth(theme.fg("dim", pwd), width, theme.fg("dim", "..."));

    // Line 2 — stats (left) + work-time + model/thinking (right, right-aligned).
    const totals = sumUsage(ctx!.sessionManager.getEntries());
    const contextUsage = ctx!.getContextUsage();
    const contextWindow = contextUsage?.contextWindow ?? ctx!.model?.contextWindow ?? 0;
    const contextPercentValue = contextUsage?.percent ?? 0;
    const contextPercent =
      contextUsage?.percent !== null && contextUsage?.percent !== undefined
        ? contextPercentValue.toFixed(1)
        : "?";

    const statsParts: string[] = [];
    if (totals.input) statsParts.push(`↑${formatTokens(totals.input)}`);
    if (totals.output) statsParts.push(`↓${formatTokens(totals.output)}`);
    if (totals.cacheRead) statsParts.push(`R${formatTokens(totals.cacheRead)}`);
    if (totals.cacheWrite) statsParts.push(`W${formatTokens(totals.cacheWrite)}`);
    if (
      (totals.cacheRead > 0 || totals.cacheWrite > 0) &&
      totals.latestCacheHitRate !== undefined
    ) {
      statsParts.push(`CH${totals.latestCacheHitRate.toFixed(1)}%`);
    }
    if (totals.cost) statsParts.push(`$${totals.cost.toFixed(3)}`);

    const contextPercentDisplay =
      contextPercent === "?"
        ? `?/${formatTokens(contextWindow)}`
        : `${contextPercent}%/${formatTokens(contextWindow)}`;
    let contextPercentStr: string;
    if (contextPercentValue > 90) contextPercentStr = theme.fg("error", contextPercentDisplay);
    else if (contextPercentValue > 70) contextPercentStr = theme.fg("warning", contextPercentDisplay);
    else contextPercentStr = contextPercentDisplay;
    statsParts.push(contextPercentStr);

    let statsLeft = statsParts.join(" ");
    let statsLeftWidth = visibleWidth(statsLeft);
    if (statsLeftWidth > width) {
      statsLeft = truncateToWidth(statsLeft, width, "...");
      statsLeftWidth = visibleWidth(statsLeft);
    }

    // Work-time segment.
    const s = computeStats();
    const workStr = `work ${formatDuration(s.totalWork)} · turn ${formatDuration(s.turnMs)} · tools ${
      s.totalWork > 0 ? `${s.toolPct}%` : "—"
    }`;

    // Model + thinking side, with the provider prefix mirrored from pi's built-in
    // footer (the prefix is dropped when it doesn't fit alongside the stats).
    const modelName = ctx!.model?.id || "no-model";
    let modelPart = modelName;
    if (ctx!.model?.reasoning) {
      const thinkingLevel = ctx!.thinkingLevel || "off";
      modelPart =
        thinkingLevel === "off" ? `${modelName} • thinking off` : `${modelName} • ${thinkingLevel}`;
    }
    const modelWithProvider =
      footerData.getAvailableProviderCount() > 1 && ctx!.model
        ? `(${ctx!.model.provider}) ${modelPart}`
        : modelPart;

    // Fit the right side in priority order: model name first, then the work-time
    // segment, then the provider prefix (pi drops the prefix when tight). Truncate
    // the bare model only as a last resort. work-time sits immediately to the
    // left of the model name, flush to the right edge.
    const minPadding = 2;
    const fit = (right: string): string | undefined => {
      const rw = visibleWidth(right);
      if (statsLeftWidth + minPadding + rw <= width) {
        return statsLeft + " ".repeat(width - statsLeftWidth - rw) + right;
      }
      return undefined;
    };
    const candidates = [
      `${workStr}  ${modelWithProvider}`,
      `${workStr}  ${modelPart}`,
      modelWithProvider,
      modelPart,
    ];
    let statsLine: string | undefined;
    for (const candidate of candidates) {
      statsLine = fit(candidate);
      if (statsLine) break;
    }
    if (!statsLine) {
      // Even the bare model doesn't fit: truncate it, like pi's built-in footer.
      const availableForRight = width - statsLeftWidth - minPadding;
      const truncated = availableForRight > 0 ? truncateToWidth(modelPart, availableForRight, "") : "";
      statsLine =
        statsLeft +
        " ".repeat(Math.max(0, width - statsLeftWidth - visibleWidth(truncated))) +
        truncated;
    }

    // Dim statsLeft and the remainder separately (statsLeft may carry the colored
    // context %, whose reset must not clear an outer dim wrapper) — same as pi.
    const dimStatsLeft = theme.fg("dim", statsLeft);
    const remainder = statsLine.slice(statsLeft.length);
    const dimRemainder = theme.fg("dim", remainder);
    const statsLineOut = dimStatsLeft + dimRemainder;

    const lines = [pwdLine, statsLineOut];

    // Line 3 — other extensions' setStatus() text (we no longer use setStatus).
    const others = Array.from(footerData.getExtensionStatuses().entries())
      .filter(([key]) => key !== "work-time")
      .sort(([a], [b]) => a.localeCompare(b))
      .map(([, text]) => sanitizeStatusText(text));
    if (others.length > 0) {
      lines.push(truncateToWidth(others.join(" "), width, theme.fg("dim", "...")));
    }

    return lines;
  }

  function setupFooter() {
    if (!ctx?.hasUI) return;
    ctx.ui.setFooter((tui, _theme, footerData) => {
      footerTui = tui;
      return {
        dispose() {},
        invalidate() {},
        render(width: number) {
          return renderFooter(width, footerData);
        },
      };
    });
  }

  pi.on("session_start", async (_event, c) => {
    ctx = c;
    restore();
    setupFooter();
    refresh();
    if (timer) clearInterval(timer);
    // Only re-render on the 1 Hz tick while a run is active: renderFooter walks
    // every session entry via sumUsage, so ticking while idle is wasted work.
    // Idle/last-run values are pushed once by agent_settled / session_start.
    if (ctx.hasUI) timer = setInterval(() => { if (t.agentRunning) refresh(); }, TICK_MS);
  });

  pi.on("session_tree", async (_event, c) => {
    ctx = c;
    restore();
    refresh();
  });

  pi.on("session_shutdown", async () => {
    if (timer) {
      clearInterval(timer);
      timer = null;
    }
    // Best-effort: fold a still-running clock / open tool span and persist, so
    // work accumulated since the last settle isn't lost on quit/kill (L3).
    if (ctx) {
      const n = now();
      if (t.clockRunning) {
        t.overallMs += n - t.clockStart;
        t.clockRunning = false;
        t.clockStart = 0;
      }
      if (t.toolWaitStart !== undefined) {
        t.segToolMs += n - t.toolWaitStart;
        t.toolWaitStart = undefined;
      }
      persist();
    }
    footerTui = undefined;
    if (ctx?.hasUI) ctx.ui.setFooter(undefined);
    ctx = undefined;
  });

  pi.on("agent_start", async (_event, c) => {
    ctx = c;
    t.agentRunning = true;
    if (t.segmentStart === undefined && !t.pausedForPrompt) {
      t.segmentStart = now();
      t.segModelMs = 0;
      t.segToolMs = 0;
      t.activeTools = 0;
      t.toolWaitStart = undefined;
      t.toolPauseStart = undefined;
      assistantStepStart = undefined;
    }
    if (!t.clockRunning) {
      t.clockRunning = true;
      t.clockStart = now();
    }
    refresh();
  });

  pi.on("agent_settled", async (_event, c) => {
    ctx = c;
    t.agentRunning = false;
    const n = now();
    if (t.clockRunning) {
      t.overallMs += n - t.clockStart;
      t.clockRunning = false;
      t.clockStart = 0;
    }
    // Fold any still-open tool span (abort race) so its elapsed time isn't lost.
    if (t.toolWaitStart !== undefined) {
      t.segToolMs += n - t.toolWaitStart;
      t.toolWaitStart = undefined;
    }
    // Fold this segment's model + tool time into the cumulative totals. The
    // tool fold is unconditional so a stray tool span never leaks across runs.
    t.pastModelMs += t.segModelMs;
    t.pastToolMs += t.segToolMs;
    if (t.segmentStart !== undefined) {
      t.lastSegmentMs = n - t.segmentStart;
      t.segmentStart = undefined;
    }
    t.segModelMs = 0;
    t.segToolMs = 0;
    t.activeTools = 0;
    t.toolWaitStart = undefined;
    t.toolPauseStart = undefined;
    t.pausedForPrompt = false;
    assistantStepStart = undefined;
    subagentSpanStart = undefined;
    persist();
    refresh();
  });

  // Block on a user prompt: work time pauses; "turn" keeps counting (wall-clock
  // since the last user input, only stopped at turn end).
  pi.on("ui_prompt_start", async (_event, c) => {
    ctx = c;
    if (t.agentRunning && t.clockRunning) {
      t.overallMs += now() - t.clockStart;
      t.clockRunning = false;
      t.clockStart = 0;
      t.pausedForPrompt = true;
      // If a tool span is open, the prompt is blocking it (e.g. a permission gate
      // fires from beforeToolCall, after tool_execution_start): freeze the span so
      // the user's think-time isn't counted as tool time (H1).
      if (t.toolWaitStart !== undefined) t.toolPauseStart = now();
      refresh();
    }
  });

  pi.on("ui_prompt_end", async (_event, c) => {
    ctx = c;
    if (t.agentRunning && t.pausedForPrompt) {
      t.clockRunning = true;
      t.clockStart = now();
      t.pausedForPrompt = false;
      // Shift an open tool span forward by the pause duration so the wait is
      // excluded from tool time — matching the work clock, which also excludes it.
      if (t.toolWaitStart !== undefined && t.toolPauseStart !== undefined) {
        t.toolWaitStart += now() - t.toolPauseStart;
      }
      t.toolPauseStart = undefined;
      refresh();
    }
  });

  // Model time = sum of assistant stream durations (reference only; tool % no
  // longer depends on it).
  pi.on("message_start", async (event) => {
    if (event.message.role === "assistant") assistantStepStart = now();
  });

  pi.on("message_end", async (event) => {
    if (event.message.role !== "assistant") return;
    if (assistantStepStart !== undefined) {
      t.segModelMs += now() - assistantStepStart;
      assistantStepStart = undefined;
    }
  });

  // Tool time = wall-clock span of actual tool execution, bracketed per parallel
  // batch: first tool_execution_start opens the span, the last tool_execution_end
  // closes it. This counts ONLY time tools ran — never the "Thinking..." gap
  // between a tool finishing and the next model stream starting.
  //
  // Exception: the `subagent` tool. A subagent runs as a separate child process,
  // so its wall-clock span would count the *whole* subagent as tool time. The
  // subagent extension reports the child's real tool time via the tool result's
  // details.timing; we credit that instead and skip the wall-clock span. (The
  // subagent's wall-clock still runs the work clock, so its time lands in "work".)
  pi.on("tool_execution_start", async (event) => {
    if (event.toolName === "subagent") {
      // Track the call's wall-clock so we can bound the tool time it reports.
      subagentSpanStart = now();
      return;
    }
    if (t.activeTools === 0) t.toolWaitStart = now();
    t.activeTools++;
  });

  pi.on("tool_execution_end", async (event) => {
    if (event.toolName === "subagent") {
      const span =
        subagentSpanStart !== undefined ? now() - subagentSpanStart : undefined;
      subagentSpanStart = undefined;
      const timing = event.result?.details?.timing;
      if (timing && Number.isFinite(timing.toolMs) && timing.toolMs >= 0) {
        // In parallel mode several children report tool time concurrently, so the
        // sum can exceed how long the call actually took; bound it to the span.
        t.segToolMs +=
          span !== undefined && span > 0
            ? Math.min(timing.toolMs, span)
            : timing.toolMs;
      }
      return;
    }
    if (t.activeTools === 0) return; // stray end, ignore
    t.activeTools--;
    if (t.activeTools === 0 && t.toolWaitStart !== undefined) {
      t.segToolMs += now() - t.toolWaitStart;
      t.toolWaitStart = undefined;
    }
  });

  pi.registerCommand("work-time", {
    description: "Show or reset the work-time footer timers",
    handler: async (args, c) => {
      ctx = c;
      const sub = args.trim().toLowerCase();
      if (sub === "reset") {
        const wasRunning = t.agentRunning;
        resetAll();
        if (wasRunning) {
          // Re-arm the live clock so an in-flight run keeps counting from zero
          // instead of going uncounted until the next agent_start (L2).
          t.agentRunning = true;
          t.segmentStart = now();
          t.clockRunning = true;
          t.clockStart = now();
        }
        persist();
        refresh();
        c.ui.notify("work-time timers reset", "info");
        return;
      }
      const s = computeStats();
      const state = t.agentRunning
        ? "running"
        : t.pausedForPrompt
          ? "waiting for user"
          : "idle";
      c.ui.notify(
        [
          `work-time (${state})`,
          `  overall work   : ${formatDuration(s.totalWork)}`,
          `  since last turn: ${formatDuration(s.turnMs)}`,
          `  tool time      : ${formatDuration(s.toolMs)} (${s.toolPct}%)`,
          `  model time     : ${formatDuration(s.liveModel)}`,
        ].join("\n"),
        "info",
      );
    },
  });
}