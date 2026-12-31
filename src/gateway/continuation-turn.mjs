import { CANONICAL_BUILT } from "../openai-contract.mjs";
import { buildContinuationPlan } from "./continuation-cache.mjs";

export const GATEWAY_PRE_OUTPUT_CONTINUATION_FALLBACK_CODES = Object.freeze(new Set([
  "CONTINUATION_STALE_HANDLE",
  "NATIVE_TURN_FAILED",
  "NATIVE_PRECONDITION_REQUIRED",
  "NATIVE_HTTP_REJECTED",
  "NATIVE_INVALID_STATUS",
]));

// Standalone plugins preserve their deterministic 412 precondition contract
// (no silent retry on NATIVE_PRECONDITION_REQUIRED) while still falling back
// cleanly on stale or transiently rejected delta continuation handles before output.
export const PLUGIN_PRE_OUTPUT_CONTINUATION_FALLBACK_CODES = Object.freeze(new Set([
  "CONTINUATION_STALE_HANDLE",
  "NATIVE_TURN_FAILED",
  "NATIVE_HTTP_REJECTED",
  "NATIVE_INVALID_STATUS",
]));

export function parseOptInBooleanEnv(value) {
  if (typeof value !== "string") return false;
  const raw = value.trim().toLowerCase();
  return raw === "1" || raw === "true";
}

export function resolveOptInBoolean(explicitConfig, envValue) {
  if (typeof explicitConfig === "boolean") return explicitConfig;
  return parseOptInBooleanEnv(envValue);
}

/**
 * Request-scoped coordinator around ContinuationCache shared by Gateway and
 * standalone plugins. Owns plan evaluation, lease acquisition/release,
 * single-use delta dispatch, pre-output stale-handle fallback, saved prompt
 * char accounting, post-delivery commit, and final lease disposal.
 */
export function createContinuationTurn({
  cache = null,
  enabled = false,
  isEnabled = () => Boolean(enabled),
  canonical = null,
  plan = null,
  owner = null,
  partition = "",
  availableAccountIds = null,
  signal = null,
  fallbackCodes = GATEWAY_PRE_OUTPUT_CONTINUATION_FALLBACK_CODES,
  delivery = null,
} = {}) {
  const active = Boolean(enabled && cache && owner && canonical);
  const requestGuard = active ? cache.captureGuard(owner, null) : null;
  const continuationPlan = active ? (plan ?? buildContinuationPlan(canonical)) : null;

  let status = null;
  let lease = null;
  let leaseSettled = false;
  let deltaAttemptedOnLease = false;
  let winningUsedDelta = false;
  let winningSavedWireBytes = 0;
  let winningShouldSeed = false;
  let winningSeedGuard = null;
  let winningAccountId = null;
  let cachedPromptChars = 0;
  let lookupRecorded = false;

  if (active) {
    if (!continuationPlan?.eligible) {
      status = "bypass";
    } else if (continuationPlan.canHit) {
      lease = cache.acquireLease({
        owner,
        partition,
        prefixHash: continuationPlan.prefixHash,
        availableAccountIds,
      });
      status = lease ? "hit" : "miss";
    } else {
      status = "seed";
    }
  }

  return {
    get active() {
      return active;
    },
    get plan() {
      return continuationPlan;
    },
    get status() {
      return status;
    },
    get bypassReason() {
      return status === "bypass" ? (continuationPlan?.bypassReason ?? null) : null;
    },
    get preferredAccountId() {
      return lease && !leaseSettled ? lease.accountId : null;
    },
    get cachedPromptChars() {
      return cachedPromptChars;
    },
    get usedDelta() {
      return winningUsedDelta;
    },

    async runAttempt({
      accountId,
      recoveryCode = null,
      recoveryReason = null,
      onBeforeDispatch = null,
      onFallback = null,
      dispatch,
    }) {
      const canUseDelta = Boolean(
        lease &&
        !leaseSettled &&
        !deltaAttemptedOnLease &&
        accountId === lease.accountId &&
        !recoveryCode &&
        !recoveryReason,
      );
      if (lease && !leaseSettled && !deltaAttemptedOnLease && accountId !== lease.accountId) {
        lease.releaseWithoutCommit();
        leaseSettled = true;
        lease = null;
        if (status === "hit") status = "miss";
      }
      if (!canUseDelta && status === "hit") {
        status = "miss";
      }

      onBeforeDispatch?.({
        status,
        bypassReason: status === "bypass" ? (continuationPlan?.bypassReason ?? null) : null,
        canUseDelta,
      });

      const attemptSeedGuard = active
        ? {
            ...requestGuard,
            accountEpoch: cache.captureGuard(owner, accountId).accountEpoch,
          }
        : null;
      const shouldCaptureSeed = Boolean(
        active &&
        continuationPlan?.canSeed &&
        !recoveryCode &&
        !recoveryReason,
      );

      if (canUseDelta) {
        deltaAttemptedOnLease = true;
        const fullWireStr = canonical[CANONICAL_BUILT]?.messages?.[0]?.content ?? "";
        const savedChars = Math.max(0, continuationPlan.fullPromptChars - continuationPlan.deltaPromptChars);
        const savedBytes = Math.max(
          0,
          Buffer.byteLength(fullWireStr, "utf8") - Buffer.byteLength(continuationPlan.deltaPrompt ?? "", "utf8"),
        );
        cachedPromptChars = savedChars;
        delivery?.setCachedPromptChars?.(savedChars);

        try {
          const deltaResult = await dispatch({
            wireMessages: continuationPlan.deltaMessages,
            continuation: { bytes: lease.contBytes, expectedConvId: lease.convId },
            captureContinuation: true,
            isDelta: true,
            isFallback: false,
          });
          winningUsedDelta = true;
          winningSavedWireBytes = savedBytes;
          winningShouldSeed = false;
          winningSeedGuard = null;
          winningAccountId = accountId;
          return deltaResult;
        } catch (deltaErr) {
          const replayBlocked = Boolean(delivery?.isReplayBlocked?.(deltaErr));
          const canFallbackInPlace =
            !replayBlocked &&
            !signal?.aborted &&
            fallbackCodes.has(deltaErr?.code);
          lease.invalidate();
          leaseSettled = true;
          lease = null;
          if (!canFallbackInPlace) {
            // Preserve cachedPromptChars for this failed delta attempt in case the caller
            // salvages partial output; any subsequent retry attempt resets it to 0 on entry.
            throw deltaErr;
          }
          // Pre-output stale/rejected handle: evict without tainting account health
          // and immediately run Full Replay on the same account slot.
          cache.recordFallback();
          status = "fallback";
          cachedPromptChars = 0;
          delivery?.setCachedPromptChars?.(0);
          delivery?.discard?.();
          delivery?.onStatusChange?.("fallback");

          let fallbackAccountId = accountId;
          let fallbackShouldSeed = shouldCaptureSeed;
          let fallbackSeedGuard = attemptSeedGuard;
          let fallbackContext = null;
          if (typeof onFallback === "function") {
            fallbackContext = (await onFallback({ accountId, error: deltaErr })) ?? null;
            if (fallbackContext && typeof fallbackContext === "object") {
              if (typeof fallbackContext.accountId === "string" && fallbackContext.accountId) {
                fallbackAccountId = fallbackContext.accountId;
              }
              if (fallbackContext.canSeed === false) {
                fallbackShouldSeed = false;
              } else if (fallbackAccountId !== accountId) {
                // Account changed during fallback re-resolution; never seed under old owner/guard.
                fallbackShouldSeed = false;
              }
            }
          }

          const fallbackResult = await dispatch({
            captureContinuation: fallbackShouldSeed,
            isDelta: false,
            isFallback: true,
            fallbackContext,
          });
          winningUsedDelta = false;
          winningSavedWireBytes = 0;
          winningShouldSeed = fallbackShouldSeed;
          winningSeedGuard = fallbackShouldSeed ? fallbackSeedGuard : null;
          winningAccountId = fallbackAccountId;
          return fallbackResult;
        }
      }

      winningUsedDelta = false;
      winningSavedWireBytes = 0;
      winningShouldSeed = shouldCaptureSeed;
      winningSeedGuard = attemptSeedGuard;
      winningAccountId = accountId;
      cachedPromptChars = 0;
      delivery?.setCachedPromptChars?.(0);

      return await dispatch({
        captureContinuation: shouldCaptureSeed,
        isDelta: false,
        isFallback: false,
      });
    },

    commit(result, { incomplete = false } = {}) {
      if (!active || signal?.aborted || incomplete || !result) {
        if (lease && !leaseSettled) {
          lease.invalidate();
          leaseSettled = true;
        }
        return false;
      }
      const nextPrefixHash = continuationPlan?.computeNextPrefixHash({
        role: "assistant",
        content: result.content ?? "",
        tool_calls: result.calls ?? [],
      });
      if (result.continuationHandle && nextPrefixHash && isEnabled()) {
        if (winningUsedDelta && lease && !leaseSettled) {
          const ok = lease.commit({
            nextPrefixHash,
            nextContBytes: result.continuationHandle.bytes,
            nextConvId: result.continuationHandle.conversationId,
            savedWireBytes: winningSavedWireBytes,
          });
          leaseSettled = true;
          return ok;
        }
        if (winningShouldSeed && winningSeedGuard && winningAccountId) {
          return cache.commitSeed({
            owner,
            partition,
            accountId: winningAccountId,
            nextPrefixHash,
            contBytes: result.continuationHandle.bytes,
            convId: result.continuationHandle.conversationId,
            guard: winningSeedGuard,
          });
        }
      } else if (lease && !leaseSettled) {
        lease.invalidate();
        leaseSettled = true;
      }
      return false;
    },

    dispose() {
      if (active && !lookupRecorded) {
        cache.recordLookupResult(status, winningUsedDelta);
        lookupRecorded = true;
      }
      if (lease && !leaseSettled) {
        if (deltaAttemptedOnLease) lease.invalidate();
        else lease.releaseWithoutCommit();
        leaseSettled = true;
      }
    },
  };
}
