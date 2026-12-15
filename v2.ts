import { loadConfig } from "./src/utils/config.js";
import type { FallbackModel } from "./src/types/index.js";

type RetryError = {
  readonly type?: string;
  readonly message?: string;
  readonly status?: number;
};

type ModelRef = {
  readonly providerID: string;
  readonly id: string;
  readonly variant?: string;
};

type RetryEvent = {
  readonly sessionID: string;
  /** Model of the request that failed. Present on OpenCode v2 GA. */
  readonly model?: ModelRef;
  readonly error: RetryError;
  readonly attempt: number;
  decision: { retry: false } | { retry: true; delay: number };
};

type PromptEvent = {
  readonly sessionID: string;
  readonly prompt: { readonly text: string };
};

type Registration = { readonly dispose: () => Promise<void> | void };

type V2Context = {
  readonly location: { readonly directory: string };
  readonly session: {
    hook(
      name: "prompt",
      callback: (event: PromptEvent) => Promise<void> | void,
    ): Promise<Registration>;
    hook(
      name: "retry",
      callback: (event: RetryEvent) => Promise<void> | void,
    ): Promise<Registration>;
    prompt(input: {
      sessionID: string;
      text: string;
      resume: boolean;
    }): Promise<unknown>;
    // Optional so a host without model switching still gets wait behaviour.
    switchModel?(input: { sessionID: string; model: ModelRef }): Promise<unknown>;
    get?(input: { sessionID: string }): Promise<{ readonly model?: ModelRef } | undefined>;
  };
  readonly event?: {
    subscribe(options?: { signal?: AbortSignal }): AsyncIterable<SessionEvent>;
  };
};

type SessionEvent = {
  readonly type: string;
  readonly data?: { readonly sessionID?: string; readonly error?: RetryError };
};

const MAX_BACKOFF_MS = 60 * 60 * 1000;

/** Delay before retrying on a freshly selected fallback model. */
const SWITCH_DELAY_MS = 1000;

const RETRYABLE_ERROR_PATTERNS = [
  /\b429\b/i,
  /rate[\s_-]*limit/i,
  /too many requests/i,
  /quota/i,
  /usage limit/i,
  /resource[\s_-]*exhausted/i,
  /try again later/i,
  // Transient upstream failures that OpenCode classifies as ProviderInternal
  // (for example "Error from provider (Console Go): Upstream request failed:
  // Endpoint is unavailable."). These clear on their own, so wait them out
  // instead of letting the turn stop once OpenCode's own retry budget runs out.
  /endpoint is unavailable/i,
  /upstream request failed/i,
];

function isRetryableError(value: unknown): boolean {
  if (!value || typeof value !== "object") return false;
  const error = value as RetryError;
  if (error.status === 429) return true;
  const text = `${error.type ?? ""} ${error.message ?? ""}`;
  return RETRYABLE_ERROR_PATTERNS.some((pattern) => pattern.test(text));
}

function effectiveCooldown(cooldownMs: number | undefined): number {
  return Math.max(1000, cooldownMs ?? 60000);
}

function exponentialDelay(baseDelayMs: number, failureCount: number): number {
  const exponent = Math.min(Math.max(0, failureCount - 1), 52);
  return Math.min(Math.max(MAX_BACKOFF_MS, baseDelayMs), baseDelayMs * 2 ** exponent);
}

function sameModel(a: ModelRef | undefined, b: ModelRef | undefined): boolean {
  // Variant (reasoning-effort selector) is deliberately ignored when matching:
  // the chain is keyed by provider + model, so a session on glm-5.3#high must
  // still match a variant-less glm-5.3 chain entry and fall back.
  return a !== undefined && b !== undefined && a.providerID === b.providerID && a.id === b.id;
}

function toModelRef(model: FallbackModel): ModelRef {
  return { providerID: model.providerID, id: model.modelID };
}

/**
 * The models a session walks through on consecutive failures: its own model,
 * then the configured fallbacks listed after it. A model that is not in
 * `fallbackModels` has no fallbacks: it is retried after a cooldown when
 * otherModels is "wait" (or in "wait" mode), and otherwise never gets here.
 */
function chainFor(model: ModelRef | undefined, fallbacks: readonly ModelRef[]): ModelRef[] {
  if (model === undefined) return [];
  const index = fallbacks.findIndex((candidate) => sameModel(candidate, model));
  if (index < 0) return [model];
  // Carry the failed model's reasoning-effort variant onto fallbacks of the
  // SAME model so "same model, same effort" holds across providers (e.g.
  // zai-coding-plan/glm-5.3#high -> zai/glm-5.3#high). Different-model tiers
  // (e.g. a flash model) keep their own default effort.
  const variant = model.variant;
  const carry = (candidate: ModelRef): ModelRef =>
    variant && !candidate.variant && candidate.id === model.id ? { ...candidate, variant } : candidate;
  return [model, ...fallbacks.slice(index + 1).filter((candidate) => !sameModel(candidate, model)).map(carry)];
}

/** One run of consecutive failures in a session, ended by a real user prompt. */
type Streak = {
  /** The session's model when the streak began; restored on the next real prompt. */
  original: ModelRef | undefined;
  chain: ModelRef[];
  /** Full passes through the chain that ended in failure; drives the backoff. */
  passes: number;
  /** The model this plugin last selected, if it switched at all. */
  selected?: ModelRef;
};

export default {
  id: "opencode-rate-limit-fallback",
  async setup(context: V2Context) {
    const { config } = loadConfig(context.location.directory, context.location.directory);
    if (!config.enabled) return;

    // "wait" never switches models; the other modes walk the fallback chain
    // first and only then decide between waiting ("cycle", "retry-last") and
    // giving up ("stop"). A session whose model is not in the chain is left
    // to OpenCode unless otherModels is "wait".
    const mode = config.fallbackMode;
    const otherModels = config.otherModels ?? "ignore";
    const fallbacks = mode === "wait" ? [] : (config.fallbackModels ?? [])
      .filter((model) => typeof model?.providerID === "string" && typeof model?.modelID === "string")
      .map(toModelRef);
    if (mode !== "wait" && fallbacks.length === 0 && otherModels !== "wait") return;
    const handles = (model: ModelRef | undefined) =>
      mode === "wait" || otherModels === "wait" || fallbacks.some((candidate) => sameModel(candidate, model));
    const cooldownMs = effectiveCooldown(config.cooldownMs);
    const resumeTimers = new Map<string, ReturnType<typeof setTimeout>>();
    const streaks = new Map<string, Streak>();

    // Cancellation. Handlers await the host (session.get, switchModel) and
    // resume later, so clearing the timers that exist when the user stops a
    // turn is not enough: a handler suspended at that moment would switch
    // models and schedule a new resume when it continues (#43). Each session
    // therefore has an epoch object, replaced when its pending work must stop
    // (a real prompt, an interruption, deletion), and every handler records
    // the epoch before its first await and drops its follow-up work once the
    // epoch or `disposed` changed. Host calls already made cannot be recalled.
    const epochs = new Map<string, object>();
    let disposed = false;
    const epochOf = (sessionID: string): object => {
      let epoch = epochs.get(sessionID);
      if (epoch === undefined) {
        epoch = {};
        epochs.set(sessionID, epoch);
      }
      return epoch;
    };
    const isCurrent = (sessionID: string, epoch: object) => !disposed && epochs.get(sessionID) === epoch;

    const cancelResume = (sessionID: string) => {
      const previous = resumeTimers.get(sessionID);
      if (previous) {
        clearTimeout(previous);
        resumeTimers.delete(sessionID);
      }
    };

    // Deleting the entry (rather than bumping a counter) keeps the map from
    // growing with deleted sessions; the next handler gets a fresh object.
    const invalidate = (sessionID: string) => {
      epochs.delete(sessionID);
      cancelResume(sessionID);
    };

    const scheduleResume = (sessionID: string, delay: number, epoch: object) => {
      cancelResume(sessionID);
      const timer = setTimeout(() => {
        resumeTimers.delete(sessionID);
        if (!isCurrent(sessionID, epoch)) return;
        void context.session.prompt({ sessionID, text: "", resume: true }).catch(() => {
          // A deleted or otherwise unavailable session must not keep retrying.
        });
      }, delay);
      resumeTimers.set(sessionID, timer);
    };

    const switchModel = async (sessionID: string, model: ModelRef): Promise<boolean> => {
      if (!context.session.switchModel) return false;
      try {
        await context.session.switchModel({ sessionID, model });
        return true;
      } catch {
        return false;
      }
    };

    const currentModel = async (sessionID: string): Promise<ModelRef | undefined> => {
      try {
        return context.session.get ? (await context.session.get({ sessionID }))?.model : undefined;
      } catch {
        return undefined;
      }
    };

    // Put the session back on its own model, unless someone picked another
    // model since this plugin switched it. Only unloading stops it: a second
    // prompt arriving meanwhile still wants the session's own model, and the
    // streak this restore was started from is already gone for that prompt.
    const restoreModel = async (sessionID: string, streak: Streak) => {
      if (streak.selected === undefined || streak.original === undefined) return;
      if (sameModel(streak.selected, streak.original)) return;
      const current = await currentModel(sessionID);
      if (disposed) return;
      if (current !== undefined && !sameModel(current, streak.selected)) return;
      await switchModel(sessionID, streak.original);
    };

    // `failed` just failed with a retryable error: select the model for the
    // next try and say when it is due. Undefined when the session's work was
    // cancelled while switching, so the caller must not act on it.
    const decide = async (
      sessionID: string,
      failed: ModelRef | undefined,
      epoch: object,
    ): Promise<RetryEvent["decision"] | undefined> => {
      let streak = streaks.get(sessionID);
      let position = streak?.chain.findIndex((model) => sameModel(model, failed)) ?? -1;
      if (!streak || (failed !== undefined && position < 0)) {
        // First failure, or the model was changed by someone else mid-streak:
        // start over from the model that just failed.
        streak = { original: failed, chain: chainFor(failed, fallbacks), passes: streak?.passes ?? 0 };
        streaks.set(sessionID, streak);
        position = 0;
      }

      let next: ModelRef | undefined = streak.chain[position + 1];
      let delay = SWITCH_DELAY_MS;
      if (next !== undefined && !(await switchModel(sessionID, next))) next = undefined;
      if (!isCurrent(sessionID, epoch)) return undefined;
      if (next === undefined) {
        // Every model in the chain failed on this pass (or switching is not possible).
        if (mode === "stop" && streak.chain.length > 1) return { retry: false };
        streak.passes += 1;
        delay = exponentialDelay(cooldownMs, streak.passes);
        const first = streak.chain[0];
        if (mode !== "retry-last" && first !== undefined && !sameModel(first, failed)) {
          if (await switchModel(sessionID, first)) next = first;
          if (!isCurrent(sessionID, epoch)) return undefined;
        }
      }
      if (next !== undefined) streak.selected = next;
      return { retry: true, delay };
    };

    const promptRegistration = await context.session.hook("prompt", async (event) => {
      // A real user prompt starts a fresh backoff sequence on the session's own
      // model and cancels everything still pending for the old one. The empty
      // prompt used to resume a failed turn must preserve the streak and epoch.
      if (event.prompt.text.trim().length === 0) return;
      invalidate(event.sessionID);
      const streak = streaks.get(event.sessionID);
      streaks.delete(event.sessionID);
      if (streak) await restoreModel(event.sessionID, streak);
    });

    const retryRegistration = await context.session.hook("retry", async (event) => {
      if (!isRetryableError(event.error) || !handles(event.model)) return;
      cancelResume(event.sessionID);
      const decision = await decide(event.sessionID, event.model, epochOf(event.sessionID));
      // A turn whose fallback was cancelled meanwhile is not retried on its behalf.
      event.decision = decision ?? { retry: false };
    });

    // OpenCode has its own ceiling on retries and fails the turn once it is
    // reached, even when this plugin asked for another try. Such a turn is
    // resumed when the next try is due. An interrupted turn stays stopped.
    const abort = new AbortController();
    const onEvent = async (event: SessionEvent) => {
      const sessionID = event.data?.sessionID;
      if (typeof sessionID !== "string") return;
      if (event.type === "session.deleted") {
        invalidate(sessionID);
        streaks.delete(sessionID);
        return;
      }
      if (event.type === "session.execution.interrupted") {
        // The streak stays so that the next real prompt restores the
        // session's own model; only the pending work is cancelled.
        invalidate(sessionID);
        return;
      }
      if (event.type !== "session.execution.failed") return;
      const streak = streaks.get(sessionID);
      if (!streak || !isRetryableError(event.data?.error)) return;
      const epoch = epochOf(sessionID);
      const failed = (await currentModel(sessionID)) ?? streak.selected ?? streak.original;
      if (!isCurrent(sessionID, epoch) || !handles(failed)) return;
      const decision = await decide(sessionID, failed, epoch);
      if (decision?.retry && isCurrent(sessionID, epoch)) scheduleResume(sessionID, decision.delay, epoch);
    };
    const watch = async (events: NonNullable<V2Context["event"]>) => {
      while (!abort.signal.aborted) {
        try {
          for await (const event of events.subscribe({ signal: abort.signal })) {
            void onEvent(event).catch(() => {});
          }
        } catch {
          // The stream broke; subscribe again below.
        }
        if (!abort.signal.aborted) await new Promise((resolve) => setTimeout(resolve, 1000));
      }
    };
    if (context.event) void watch(context.event);

    return async () => {
      // Everything is cancelled before the first await, so no handler that
      // resumes while the registrations are disposed can start new work.
      disposed = true;
      abort.abort();
      for (const timer of resumeTimers.values()) clearTimeout(timer);
      resumeTimers.clear();
      streaks.clear();
      epochs.clear();
      await promptRegistration.dispose();
      await retryRegistration.dispose();
    };
  },
};
