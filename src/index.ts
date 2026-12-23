import type {
  ExtensionAPI,
  ExtensionContext,
  SessionEntry,
} from "@earendil-works/pi-coding-agent";
import { Scheduler } from "./scheduler";
import {
  rebuildFromBranch,
  recordCancelled,
  recordCreated,
  recordFired,
} from "./persist";
import { renderWidgetLines } from "./widget";
import { pickCompanion, type CompanionStyle } from "./anim";
import { detectColorMode, type ColorMode } from "./sprite";
import { humanizeDuration } from "./duration";
import { parseKgCommand } from "./command";
import { detectUsageLimit, providerFamily, type Cached429, type ProviderFamily } from "./limits/detect";
import {
  checkAutoResumeGates,
  decideAutoResume,
  type AutoResumeDecision,
  type AutoResumeState,
} from "./guards";
import {
  fallbackStreak,
  isErrorHandled,
  recordResumeDecision,
  type ResetSource,
  type ResumeDecisionEntry,
} from "./resume-log";
import { errText, type UsageResult } from "./limits/client";
import { fetchCodexReset } from "./limits/codex";
import { fetchAnthropicReset } from "./limits/anthropic";
import { fetchGeminiReset } from "./limits/gemini";
import {
  loadSettings,
  defaultSettingsIO,
  globalSettingsPath,
  projectSettingsPath,
  DEFAULT_SETTINGS,
  type KeepGoingSettings,
} from "./settings";
import { getAgentDir, readStoredCredential } from "@earendil-works/pi-coding-agent";
import { defaultLeaseIO, leasePath, refreshLease, type LeaseRole } from "./lease";

/**
 * pi-keep-going — thin adapter wiring the pure scheduler/detect/guards/settings
 * modules to a live Pi session. The `/kg` command schedules one-shot follow-ups;
 * on a settled usage-limit error the extension auto-resumes at the reset time.
 */

const WIDGET_ID = "keep-going";

const RETIRED_NOTICE =
  "pi-keep-going is retired; pi-seat now resumes after usage limits. " +
  "To move: pi install npm:pi-seat, then pi remove npm:pi-keep-going";

/**
 * Companion frame interval. Deliberately slower than a spinner: the animation is
 * blinks and ear twitches, which read fine this slow, and the widget can be on
 * screen for hours during a usage-limit wait, where every frame is a wakeup on
 * an otherwise idle process.
 */
const ANIMATION_INTERVAL_MS = 900;

export default function (pi: ExtensionAPI): void {
  let ctx: ExtensionContext | null = null;
  let scheduler: Scheduler | null = null;
  let settings: KeepGoingSettings = DEFAULT_SETTINGS;
  let cached429: Cached429 | null = null;
  let autoResume: AutoResumeState = { count: 0, lastResumeAt: null };
  // Generation guard: a per-session id + AbortController so a late usage-API
  // fetch cannot write into a session that was replaced (/new, /resume, fork)
  // or torn down while it was in flight.
  let generation = 0;
  let sessionAbort: AbortController | null = null;
  // Advisory single-firer lease: a second pi process on the same session becomes
  // a read-only reader and never fires, so scheduled jobs are sent exactly once.
  const leaseIO = defaultLeaseIO();
  let leaseRole: LeaseRole = "owner";
  let sessionLeasePath: string | null = null;
  let sessionId = "";
  // Companion animation. The style is rolled once per countdown, not per frame,
  // and the timer only exists while something is actually pending.
  let companionStyle: CompanionStyle | null = null;
  let companionTick = 0;
  let animationTimer: ReturnType<typeof setInterval> | null = null;
  let colorMode: ColorMode = "ansi256";
  let canAnimate = false;

  function stopAnimation(): void {
    if (animationTimer) {
      clearInterval(animationTimer);
      animationTimer = null;
    }
  }

  /** Run the frame timer only while a job is pending. */
  function syncAnimation(hasJobs: boolean): void {
    const wanted = canAnimate && hasJobs;
    if (wanted && !animationTimer) {
      animationTimer = setInterval(() => {
        companionTick += 1;
        refreshWidget();
      }, ANIMATION_INTERVAL_MS);
      animationTimer.unref?.();
    } else if (!wanted) {
      stopAnimation();
    }
  }

  function refreshLeaseRole(): void {
    if (!sessionLeasePath) return;
    leaseRole = refreshLease({
      io: leaseIO,
      path: sessionLeasePath,
      self: { pid: process.pid, sessionId },
      now: Date.now(),
    });
  }

  const AUTO_FETCH_TIMEOUT_MS = 10_000;
  function autoSignal(): AbortSignal {
    const timeout = AbortSignal.timeout(AUTO_FETCH_TIMEOUT_MS);
    return sessionAbort ? AbortSignal.any([sessionAbort.signal, timeout]) : timeout;
  }

  const remaining = (fireAt: number): string =>
    humanizeDuration(Math.max(0, Math.ceil((fireAt - Date.now()) / 1000)));

  const clock = (fireAt: number): string => {
    const d = new Date(fireAt);
    return `${String(d.getHours()).padStart(2, "0")}:${String(d.getMinutes()).padStart(2, "0")}`;
  };

  function refreshWidget(): void {
    if (!ctx || !scheduler) return;
    const jobs = scheduler.list();

    if (jobs.length === 0) {
      // Reset so the next countdown rolls a fresh animal.
      companionStyle = null;
      companionTick = 0;
    } else if (companionStyle === null) {
      companionStyle = pickCompanion();
    }

    const companion =
      canAnimate && companionStyle
        ? { style: companionStyle, tick: companionTick, mode: colorMode }
        : null;

    ctx.ui.setWidget(WIDGET_ID, renderWidgetLines(jobs, Date.now(), companion) ?? undefined);
    syncAnimation(jobs.length > 0);
  }

  function createScheduler(): Scheduler {
    return new Scheduler({
      now: () => Date.now(),
      isIdle: () => ctx?.isIdle() ?? true,
      sendUserMessage: (content, options) => pi.sendUserMessage(content, options),
      recordCreated: (job) => recordCreated(pi, job),
      recordCancelled: (id) => recordCancelled(pi, id),
      recordFired: (id) => recordFired(pi, id),
      onChange: refreshWidget,
      onTick: () => {
        refreshLeaseRole();
        refreshWidget();
      },
      canFire: () => leaseRole === "owner",
      onFire: (job, meta) => {
        if (meta.late) {
          ctx?.ui.notify(`Sent scheduled message after resume: "${job.message}"`, "info");
        }
      },
    });
  }

  function loadConfig(sessionCtx: ExtensionContext): KeepGoingSettings {
    return loadSettings({
      io: defaultSettingsIO(),
      globalPath: globalSettingsPath(),
      projectPath: sessionCtx.isProjectTrusted() ? projectSettingsPath(sessionCtx.cwd) : null,
    });
  }

  function setup(sessionCtx: ExtensionContext): void {
    ctx = sessionCtx;
    settings = loadConfig(sessionCtx);
    // Only the TUI draws widgets; elsewhere the frame timer would be pure waste.
    canAnimate = sessionCtx.mode === "tui";
    colorMode = detectColorMode(process.env);
    stopAnimation();
    companionStyle = null;
    companionTick = 0;
    cached429 = null;
    autoResume = { count: 0, lastResumeAt: null };
    generation += 1;
    sessionAbort?.abort();
    scheduler?.stop();
    scheduler = null;
    sessionLeasePath = null;
    // A session without a UI (print/json mode, subagent children) runs one prompt
    // and exits, so a scheduled job could never fire there; stay fully inert
    // instead of querying usage APIs, writing leases, or replaying due jobs.
    if (!sessionCtx.hasUI) {
      sessionAbort = null;
      return;
    }
    sessionAbort = new AbortController();
    sessionId = sessionCtx.sessionManager.getSessionId();
    sessionLeasePath = leasePath(getAgentDir(), sessionId);
    refreshLeaseRole();
    scheduler = createScheduler();
    scheduler.load(rebuildFromBranch(sessionCtx.sessionManager));
    scheduler.start();
    refreshWidget();
  }

  pi.on("session_start", (event, sessionCtx) => {
    setup(sessionCtx);
    if (event.reason === "startup" && sessionCtx.hasUI) sessionCtx.ui.notify(RETIRED_NOTICE, "warning");
  });
  pi.on("session_tree", (_event, sessionCtx) => setup(sessionCtx));
  pi.on("session_shutdown", () => {
    scheduler?.stop();
    scheduler = null;
    stopAnimation();
    companionStyle = null;
    ctx = null;
    cached429 = null;
    generation += 1;
    sessionAbort?.abort();
    sessionAbort = null;
  });

  // Cache the most recent 429 (for reset-time headers); clear it on any success.
  pi.on("after_provider_response", (event) => {
    if (event.status === 429) {
      cached429 = { status: event.status, headers: event.headers, at: Date.now() };
    } else if (event.status >= 200 && event.status < 300) {
      cached429 = null;
    }
  });

  // On a settled usage-limit error, decide whether to auto-resume.
  pi.on("agent_settled", async (_event, settledCtx) => {
    ctx = settledCtx;
    if (!scheduler) return;

    const branch = settledCtx.sessionManager.getBranch();
    const error = lastAssistantError(branch);
    if (!error) return;

    const detection = detectUsageLimit({
      provider: settledCtx.model?.provider ?? "",
      stopReason: error.stopReason,
      errorMessage: error.errorMessage,
      cached429,
      now: Date.now(),
    });
    if (!detection) return;
    if (isErrorHandled(branch, error.entryId)) return;

    const record = (
      decision: AutoResumeDecision,
      extra: Pick<ResumeDecisionEntry, "resetSource" | "usageError"> = {},
    ): void => {
      recordResumeDecision(pi, {
        errorEntryId: error.entryId,
        provider: detection.provider,
        action: decision.action,
        ...(decision.action === "schedule"
          ? { fireAt: decision.fireAt }
          : { reason: decision.reason }),
        ...extra,
      });
    };

    const gate = checkAutoResumeGates({
      settings: settings.autoResume,
      state: autoResume,
      now: Date.now(),
    });
    if (gate) {
      record(gate);
      if (gate.action === "notify") settledCtx.ui.notify(gate.reason, "warning");
      return;
    }

    // Passive channels can come up empty: before Pi 1.6.1, and still on the
    // Codex WebSocket transport, no HTTP 429 reaches `after_provider_response`
    // (cached429 stays null), and e.g. Anthropic's rate_limit_error body
    // carries no reset time. Fall back to the provider usage API; when
    // that fails too, the policy schedules a backoff retry instead.
    let reset = detection.reset;
    let resetSource: ResetSource | undefined = reset?.source;
    let usageError: string | undefined;
    if (!reset) {
      const gen = generation;
      const lookup = await lookupResetViaUsageApi(settledCtx);
      if (gen !== generation || !scheduler) return; // session replaced meanwhile
      if (lookup.ok) {
        reset = lookup.reset;
        resetSource = "usage-api";
      } else {
        usageError = lookup.error;
      }
    }

    const decision = decideAutoResume({
      reset,
      settings: settings.autoResume,
      state: autoResume,
      now: Date.now(),
      fallbackStreak: fallbackStreak(branch),
    });
    if (decision.action === "schedule" && decision.basis === "fallback") {
      resetSource = "fallback";
    }
    record(decision, { resetSource, usageError });

    if (decision.action === "schedule") {
      scheduler.add({
        fireAt: decision.fireAt,
        message: settings.autoResume.message,
        kind: "auto-resume",
      });
      autoResume = { count: autoResume.count + 1, lastResumeAt: Date.now() };
      settledCtx.ui.notify(
        decision.basis === "fallback"
          ? `Usage limit reached (${detection.provider}) but the reset time is unknown (${usageError ?? "no reset time"}) — retrying at ${clock(decision.fireAt)}.`
          : `Usage limit reached (${detection.provider}) — auto-resuming at ${clock(decision.fireAt)}.`,
        "info",
      );
    } else if (decision.action === "notify") {
      settledCtx.ui.notify(decision.reason, "warning");
    }
    // "skip" is not notified; the decision entry records it.
  });

  pi.registerCommand("kg", {
    description:
      "Schedule a one-shot follow-up message (/kg 40m keep going). Also: /kg list, /kg cancel, /kg auto.",
    getArgumentCompletions: (prefix: string) => {
      const options = ["auto", "list", "cancel", "10m", "30m", "1h"];
      const items = options
        .filter((option) => option.startsWith(prefix))
        .map((value) => ({ value, label: value }));
      return items.length > 0 ? items : null;
    },
    handler: async (args, commandCtx) => {
      // Without a UI the process exits after this prompt; nothing would fire.
      if (!commandCtx.hasUI) return;
      ctx = commandCtx;
      if (!scheduler) {
        scheduler = createScheduler();
        scheduler.start();
      }
      await runCommand(args, commandCtx);
    },
  });

  async function runCommand(args: string, c: ExtensionContext): Promise<void> {
    const sched = scheduler;
    if (!sched) return;
    const command = parseKgCommand(args, settings.defaultMessage);

    switch (command.kind) {
      case "help":
        c.ui.notify(
          "Usage: /kg <40m|2h30m|90s> [message] | /kg list | /kg cancel | /kg auto",
          "info",
        );
        return;

      case "error":
        c.ui.notify(command.reason, "error");
        return;

      case "auto": {
        const provider = c.model?.provider;
        const family = provider ? providerFamily(provider) : null;
        if (!provider || !family) {
          c.ui.notify(
            "Auto mode isn't supported for the current provider. Use /kg <duration> instead.",
            "warning",
          );
          return;
        }
        const token = await c.modelRegistry.getApiKeyForProvider(provider);
        if (!token) {
          c.ui.notify(`No credential available for ${provider}. Use /kg <duration> instead.`, "warning");
          return;
        }
        const gen = generation;
        const now = Date.now();
        let result: UsageResult;
        try {
          result = await resolveAutoReset(c, provider, family, token, autoSignal(), now);
        } catch (e) {
          result = { ok: false, error: errText(e) };
        }
        if (gen !== generation) return; // session was replaced while awaiting the fetch
        if (!result.ok) {
          c.ui.notify(`Auto mode failed: ${result.error} Use /kg <duration> to schedule manually.`, "warning");
          return;
        }
        const fireAt = result.reset.at.getTime() + settings.autoResume.bufferSeconds * 1000;
        const job = sched.add({ fireAt, message: command.message, kind: "auto" });
        c.ui.notify(
          `Auto: usage resets ~${clock(result.reset.at.getTime())}; sending "${job.message}" at ${clock(fireAt)}.`,
          "info",
        );
        return;
      }

      case "list": {
        const jobs = sched.list();
        if (jobs.length === 0) {
          c.ui.notify("No scheduled messages.", "info");
          return;
        }
        const lines = jobs.map((job) => `• ${remaining(job.fireAt)} — ${job.message}`);
        c.ui.notify(`Scheduled:\n${lines.join("\n")}`, "info");
        return;
      }

      case "cancel": {
        const jobs = sched.list();
        if (jobs.length === 0) {
          c.ui.notify("Nothing to cancel.", "info");
          return;
        }
        if (jobs.length === 1) {
          sched.cancel(jobs[0].id);
          c.ui.notify(`Cancelled "${jobs[0].message}".`, "info");
          return;
        }
        const labels = jobs.map(
          (job, i) => `${i + 1}. ${remaining(job.fireAt)} — ${job.message}`,
        );
        const choice = await c.ui.select("Cancel which scheduled message?", labels);
        if (!choice) return;
        const index = labels.indexOf(choice);
        if (index >= 0) {
          sched.cancel(jobs[index].id);
          c.ui.notify(`Cancelled "${jobs[index].message}".`, "info");
        }
        return;
      }

      case "schedule": {
        const job = sched.add({
          fireAt: Date.now() + command.seconds * 1000,
          message: command.message,
          kind: "manual",
        });
        c.ui.notify(
          `Scheduled "${job.message}" in ${humanizeDuration(command.seconds)}.`,
          "info",
        );
        return;
      }
    }
  }

  /** Usage-API lookup for auto-resume; failures carry a reason for the decision log. */
  async function lookupResetViaUsageApi(c: ExtensionContext): Promise<UsageResult> {
    const provider = c.model?.provider;
    const family = provider ? providerFamily(provider) : null;
    if (!provider || !family) return { ok: false, error: "No usage API for this provider." };
    try {
      const token = await c.modelRegistry.getApiKeyForProvider(provider);
      if (!token) return { ok: false, error: `No credential available for ${provider}.` };
      return await resolveAutoReset(c, provider, family, token, autoSignal(), Date.now());
    } catch (e) {
      return { ok: false, error: errText(e) };
    }
  }

  async function resolveAutoReset(
    c: ExtensionContext,
    provider: string,
    family: ProviderFamily,
    token: string,
    signal: AbortSignal,
    now: number,
  ): Promise<UsageResult> {
    if (family === "codex") return fetchCodexReset({ token, signal, now });
    if (family === "anthropic") return fetchAnthropicReset({ token, signal, now });
    // gemini: projectId is an index-signature field on the OAuth credential.
    // One-off read-only lookup (no refresh); modelRegistry.authStorage was removed in pi 0.80.8.
    const cred = readStoredCredential(provider);
    const raw = cred && cred.type === "oauth" ? (cred as Record<string, unknown>).projectId : undefined;
    const projectId = typeof raw === "string" ? raw : undefined;
    return fetchGeminiReset({ token, projectId, signal, now });
  }

  function lastAssistantError(
    branch: SessionEntry[],
  ): { entryId: string; stopReason?: string; errorMessage?: string } | null {
    for (let i = branch.length - 1; i >= 0; i -= 1) {
      const entry = branch[i];
      if (entry.type === "message" && entry.message.role === "assistant") {
        return {
          entryId: entry.id,
          stopReason: entry.message.stopReason,
          errorMessage: entry.message.errorMessage,
        };
      }
    }
    return null;
  }
}
