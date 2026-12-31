import crypto from "node:crypto";
import * as protocol from "../native-provider.mjs";
import {
  CANONICAL_BUILT,
  CANONICAL_PROMPT_CHARS,
  CANONICAL_IMAGE_COUNT,
  MODEL_MODES,
  temporaryChatForMode,
  temporaryChatForAccountModel,
} from "../openai-contract.mjs";
import { RESPONSE_TOOL_IDENTITIES } from "../responses-tool-namespaces.mjs";
import { normalizeAnthropicMessagesRequest } from "../anthropic-contract.mjs";
import {
  GEMINI_REQUEST_META,
  normalizeGeminiGenerateContentRequest,
} from "../gemini-api-contract.mjs";
import {
  GATEWAY_PRE_OUTPUT_CONTINUATION_FALLBACK_CODES,
} from "./continuation-turn.mjs";
import { buildContinuationPlan } from "./continuation-cache.mjs";
import { fault } from "./state.mjs";
import { resolveSessionIdentity, describeRequest } from "./request-identity.mjs";
import { safeNativeEvidence } from "./native-evidence.mjs";
import { observeNative } from "./native-diagnostic.mjs";
import { createRequestTimings } from "./request-timings.mjs";
import { createResponseDelivery } from "./response-delivery.mjs";
import { createAnthropicDelivery } from "./anthropic-delivery.mjs";
import { createGeminiDelivery } from "./gemini-api-delivery.mjs";
import { NO_OUTPUT_FAILURES, errorPayload, effectiveMaxImages } from "./http-utils.mjs";

export function createChatExecutor({
  store,
  accounts,
  provider,
  pool,
  admission,
  liveQueueWaitMs,
  continuationCache,
  conversationAutoCleanup,
  nativeDiagnostic,
  getAccountAccessToken,
  effectiveNativeSearchMaxPromptBytes,
  effectiveToolLimits,
  effectiveDefaultThinkingLevel,
  getDefaultThinkingLevel = null,
  chatStreamThoughts = false,
  getChatStreamThoughts = null,
  keepaliveHeadersDelayMs,
  slotControls,
  state,
}) {
  const { acquireTurnSlot, releaseTurnSlot } = slotControls;

  function assertPromptByteLimit(body) {
    const promptLimit = store.settings().maxPromptBytes;
    if (
      Number.isSafeInteger(promptLimit) &&
      promptLimit > 0 &&
      Number.isInteger(body?.__promptBytes) &&
      body.__promptBytes > promptLimit
    ) {
      throw fault("PROMPT_SIZE_LIMIT", 413);
    }
  }

  const normalizeGatewayBody = (route, body, settings) => {
    const maxImages = effectiveMaxImages(settings);
    const defaultThinkingLevel =
      typeof getDefaultThinkingLevel === "function"
        ? getDefaultThinkingLevel()
        : effectiveDefaultThinkingLevel;
    const shared = {
      maxImages,
      nativeSearchMaxPromptBytes: effectiveNativeSearchMaxPromptBytes,
      ...(effectiveToolLimits !== undefined ? { toolLimits: effectiveToolLimits } : {}),
      ...(defaultThinkingLevel !== undefined ? { defaultThinkingLevel } : {}),
    };
    if (route === "anthropic" || route === "anthropic_count_tokens") {
      return normalizeAnthropicMessagesRequest(body, {
        ...shared,
        allowRemoteImages: settings?.allowRemoteImages === true,
        countTokensOnly: route === "anthropic_count_tokens",
      });
    }
    if (route === "gemini" || route === "gemini_count_tokens") {
      const meta = body?.[GEMINI_REQUEST_META];
      return normalizeGeminiGenerateContentRequest(body, {
        ...shared,
        pathModel: meta?.pathModel,
        stream: route === "gemini" && (meta?.stream === true || body?.stream === true),
        allowRemoteImages: settings?.allowRemoteImages === true,
        countTokensOnly: route === "gemini_count_tokens",
      });
    }
    return route === "responses"
      ? protocol.normalizeResponsesRequest(body, { ...shared, includePrompts: false }).body
      : protocol.normalizeChatRequest(body, shared);
  };

  async function execute(
    req,
    res,
    body,
    { owner, route, playground = false, mcp = false, accountTestId = null, canonical: preNormalized = null, identity: preIdentity = null, admissionGrant = null, continuationPlan: preContinuationPlan = null } = {},
  ) {
    let grant = admissionGrant;
    const routing = grant?.reservation?.routing ?? pool.routing;
    const releaseGrant = () => {
      if (!grant) return;
      const g = grant;
      grant = null;
      g.release();
    };
    if (req.aborted || res.destroyed) {
      releaseGrant();
      return;
    }
    let settings, canonical, outputStreaming;
    try {
      // A conversation can grow past the point where the upstream finishes the turn at all.
      // Rejecting it up front turns a 70-200 s dead wait into an immediate, explicit answer.
      // Disabled by default (0).
      assertPromptByteLimit(body);
      settings = store.settings();
      if (!grant && state.getActive() >= settings.maxConcurrent) throw fault("GATEWAY_BUSY", 429);
      canonical = preNormalized ?? normalizeGatewayBody(route, body, settings);
      if (settings.allowRemoteImages !== true && canonical.messages.some(message =>
        Array.isArray(message.content) && message.content.some(part =>
          part.type === "image_url" && /^https?:/i.test(part.image_url.url))))
        throw fault("REMOTE_IMAGES_DISABLED", 403);
      if (canonical.native_youtube && settings.nativeYoutubeEnabled !== true)
        throw fault("NATIVE_YOUTUBE_DISABLED", 403);
      outputStreaming = !playground && body.stream === true;
    } catch (preError) {
      releaseGrant();
      throw preError;
    }
    let queueWaitMsValue = grant?.queueWaitMs ?? 0;
    const deadlineMs = settings.timeoutMs + 1000;
    const deadlineAt = Date.now() + deadlineMs;
    let hardDestroyTimer = null;
    const controller = new AbortController(),
      timer = setTimeout(() => {
        controller.abort(fault('REQUEST_DEADLINE', 504));
        if (res.headersSent && !res.destroyed && !res.writableEnded) {
          // Give delivery.interrupt() a short window to flush a clean SSE termination
          // frame (e.g. finish_reason: "tool_calls" + [DONE]); destroy immediately only
          // if the client socket is already backpressured, or after a 2s fallback.
          if (res.writableNeedDrain) {
            res.destroy?.();
          } else {
            hardDestroyTimer = setTimeout(() => {
              if (!res.destroyed && !res.writableEnded) res.destroy?.();
            }, 2000);
            hardDestroyTimer.unref?.();
          }
        }
      }, deadlineMs);
    timer.unref();
    state.controllers.add(controller);
    const requestTimings = createRequestTimings();
    const commonDeliveryOptions = {
      stream: outputStreaming,
      model: canonical.model,
      thinkingLevel: canonical.thinking_level,
      reasoningEffort: canonical.reasoning_effort ?? canonical.reasoning?.effort,
      ignoredTokenParameters: ['max_tokens', 'max_completion_tokens'].filter(key => canonical[key] !== undefined),
      promptChars: canonical[CANONICAL_PROMPT_CHARS] ?? 0,
      imageCount: canonical[CANONICAL_IMAGE_COUNT] ?? 0,
      deferEmptyStart: !playground && !accountTestId && !canonical.native_search && !canonical.native_youtube,
      signal: controller.signal,
      writeTimeoutMs: Math.min(settings.timeoutMs, 30000),
      onFirstPublishedText: () => observeNative(requestTimings, 'markFirstPublishedText'),
    };
    const delivery = route === 'anthropic'
      ? createAnthropicDelivery(res, {
          ...commonDeliveryOptions,
          responseModel: canonical.responseModel ?? canonical.model,
          includeAnthropicThinking: Boolean(canonical.includeAnthropicThinking),
          keepaliveHeadersDelayMs,
        })
      : route === 'gemini'
        ? createGeminiDelivery(res, {
            ...commonDeliveryOptions,
            streamFormat: body?.[GEMINI_REQUEST_META]?.streamFormat ?? 'json',
            responseModel: canonical.responseModel ?? canonical.model,
            includeGeminiThoughts: Boolean(canonical.includeGeminiThoughts),
            keepaliveHeadersDelayMs,
          })
        : createResponseDelivery(res, {
            ...commonDeliveryOptions,
            route,
            includeUsage: body.stream_options?.include_usage === true,
            parallelToolCalls: canonical.parallel_tool_calls ?? true,
            responseToolIdentities: canonical[RESPONSE_TOOL_IDENTITIES],
            keepaliveHeadersDelayMs: route === 'chat' ? keepaliveHeadersDelayMs : 0,
          });
    let resolveInFlight;
    const inFlightPromise = new Promise((r) => { resolveInFlight = r; });
    state.inFlightTasks.add(inFlightPromise);
    if (!grant) acquireTurnSlot();
    state.incTotalRequests();
    const id = "req_" + crypto.randomUUID(),
      at = Date.now();
    let accountId = null,
      status = 200,
      errorCode = null,
      toolCalls = 0,
      continued = false,
      prefixCacheActive = false,
      nativeEvidence = null,
      nativeResponseRevisions = null,
      previousRequestId = null,
      identity = { sessionId: undefined, source: "generated" },
      description = null,
      providerAttempts = 0;
    let outputIncomplete = false;
    const providerFailures = [];
    // Only bounded protocol labels, never tool arguments, call IDs or user text.
    let attemptTrace = {};
    let prefixCacheHeader = null;
    let prefixCacheBypassReason = null;
    // Web Agent and Native Tasks own different continuation mechanisms. A Robin
    // cursor found during admission is not proof either path used that cursor.
    const robinCacheStatus = () => attemptTrace.providerMode === "web-agent" ||
      attemptTrace.providerMode === "robin-task" ? null : prefixCacheHeader;
    const setPrefixCacheHeaders = () => {
      const cacheStatus = robinCacheStatus();
      if (cacheStatus) res.setHeader("X-Gemini-Prefix-Cache", cacheStatus);
      else res.removeHeader?.("X-Gemini-Prefix-Cache");
      if (cacheStatus === "bypass" && prefixCacheBypassReason) {
        res.setHeader("X-Gemini-Prefix-Cache-Reason", prefixCacheBypassReason);
      } else {
        res.removeHeader?.("X-Gemini-Prefix-Cache-Reason");
      }
    };
    const recordTransport = (mode) => {
      if (mode === "robin" || mode === "robin-task" || mode === "web-agent") attemptTrace.providerMode = mode;
    };
    let diagnostic = null;
    let lease = null;
    let leaseSettled = false;
    let deltaAttemptedOnLease = false;
    let prefixCacheCommitRejection = null;
    const observedTurnConversations = [];
    res.setHeader("X-Request-ID", id);
    res.setHeader("X-Gemini-Provider-Attempts", "0");
    res.setHeader("X-Gemini-Failover-Count", "0");
    if (queueWaitMsValue > 0) res.setHeader("X-Gemini-Queue-Wait-Ms", String(queueWaitMsValue));
    const disconnect = () => {
      if (!res.writableEnded) controller.abort(fault('CLIENT_DISCONNECTED', 499));
    };
    req.once("aborted", disconnect);
    res.once("close", disconnect);
    if (req.aborted || res.destroyed) disconnect();
    try {
      const publicRequest = !accountTestId && !playground;
      identity = publicRequest ? (preIdentity ?? resolveSessionIdentity(req.headers, canonical)) : { sessionId: undefined, source: "admin" };
      const sid = identity.sessionId;
      description = describeRequest(canonical);
      if (publicRequest && canonical.model === 'gemini-neon' && !canonical.native_search && !canonical.native_youtube)
        diagnostic = nativeDiagnostic.claim(id);
      prefixCacheActive = publicRequest && !mcp && settings.prefixCacheEnabled === true;
      const isNonTemporaryTurn = canonical.model !== "gemini-auto" || canonical.native_youtube;
      const requestGuard = continuationCache.captureGuard(owner, null);
      const cachePartition = sid || "";
      const continuationPlan = prefixCacheActive
        ? (preContinuationPlan ?? buildContinuationPlan(canonical))
        : null;
      const autoRoute = provider.autoRouteFor?.(canonical);
      const providerSelectionHint = publicRequest
        ? (provider.selectionHintFor?.(owner, canonical, identity.sessionId) ?? null)
        : null;
      const boundAccountId = providerSelectionHint?.preferredAccountId ??
        (routing.strict && continuationPlan?.canHit
          ? continuationCache.peekAccountId(owner, cachePartition, continuationPlan.prefixHash)
          : null);
      if (grant?.reservation?.boundAccountId && grant.reservation.boundAccountId !== boundAccountId) {
        // A queued one-shot task expired or was consumed before dispatch.
        // Do not silently replay it through a different provider/account.
        throw fault("SESSION_ACCOUNT_UNAVAILABLE", 503);
      }
      let winningUsedDelta = false;
      let winningSavedWireBytes = 0;
      let winningSeedGuard = null;
      let winningShouldSeed = false;
      if (prefixCacheActive) {
        if (!continuationPlan?.eligible) {
          prefixCacheHeader = "bypass";
          prefixCacheBypassReason = continuationPlan?.bypassReason ?? null;
        } else if (continuationPlan.canHit) {
          const availableAccountIds = grant?.reservation?.accountId
            ? new Set(pool.accountAllowed(grant.reservation.accountId, owner, routing) ? [grant.reservation.accountId] : [])
            : new Set(pool.available(canonical.model, autoRoute, { owner, boundAccountId, routing, publishedModel: canonical.model, excludeClearing: isNonTemporaryTurn }).map((a) => a.id));
          lease = continuationCache.acquireLease({
            owner,
            partition: cachePartition,
            prefixHash: continuationPlan.prefixHash,
            availableAccountIds,
          });
          prefixCacheHeader = lease ? "hit" : "miss";
        } else {
          prefixCacheHeader = "seed";
        }
      }
      const turn = async (acc, context) => {
        if (isNonTemporaryTurn && state.activeClearAccounts.has(acc)) {
          throw fault("ACCOUNT_CLEAR_IN_PROGRESS", 503);
        }
        // A fresh attempt inherits nothing from a discarded short fragment.
        if (providerAttempts > 0) delivery.discard();
        accountId = acc;
        providerAttempts++;
        const trace = attemptTrace = {};
        try { recordTransport(provider.modeFor?.(acc, canonical)); } catch { /* Diagnostics never gate routing. */ }
        let attemptDiagnostic = null;
        try { attemptDiagnostic = diagnostic?.attempt(); } catch {}
        const canUseDelta = Boolean(
          lease &&
          !leaseSettled &&
          lease.isCurrent() &&
          !deltaAttemptedOnLease &&
          acc === lease.accountId &&
          trace.providerMode !== "web-agent" &&
          !context.recoveryCode &&
          !context.recoveryReason,
        );
        if (lease && !leaseSettled && !deltaAttemptedOnLease && acc !== lease.accountId) {
          lease.releaseWithoutCommit();
          leaseSettled = true;
          lease = null;
          if (prefixCacheHeader === "hit") prefixCacheHeader = "miss";
        }
        // If a prior delta attempt failed via pool failover (e.g. quota/transient),
        // this retry runs Full Replay, so clear provisional "hit" header.
        if (!canUseDelta && prefixCacheHeader === "hit") {
          prefixCacheHeader = "miss";
        }
        if (!res.headersSent) {
          res.setHeader("X-Gemini-Provider-Attempts", String(providerAttempts));
          res.setHeader("X-Gemini-Failover-Count", String(providerAttempts - 1));
          if (context.responseSessionId) res.setHeader('X-Session-ID', context.responseSessionId);
          if (context.failoverReason) res.setHeader("X-Gemini-Failover-Reason", context.failoverReason);
          if (providerFailures.length) res.setHeader('X-Gemini-Recovery-Errors', [...new Set(providerFailures.map(f => f.code))].join(','));
          setPrefixCacheHeaders();
        }
        let attemptTiming = null;
        try { attemptTiming = requestTimings.startAttempt(); } catch {}
        const streamThoughtsActive =
          typeof getChatStreamThoughts === "function"
            ? getChatStreamThoughts() === true
            : Boolean(chatStreamThoughts);
        const includeThoughts = Boolean(
          ((route === "chat" && streamThoughtsActive) ||
            (route === "anthropic" && (streamThoughtsActive || Boolean(canonical.includeAnthropicThinking))) ||
            (route === "gemini" && (streamThoughtsActive || Boolean(canonical.includeGeminiThoughts)))) &&
          !playground &&
          !mcp &&
          !accountTestId &&
          !canonical.native_search &&
          !canonical.native_youtube,
        );
        const baseTurnOptions = {
          ...context,
          onTaskPhase(phase) {
            if (!["start", "resume", "writing", "queued", "handoff", "finish", "fallback"].includes(phase)) return;
            trace.taskPhase = phase;
            trace.providerMode = phase === "fallback" ? "robin" : "robin-task";
            if (!res.headersSent) setPrefixCacheHeaders();
            if (phase === "resume") trace.taskResumeAttempted = true;
            if (phase === "writing" || phase === "queued") trace.taskResultQueued = phase === "queued";
          },
          timeoutMs: settings.timeoutMs,
          preNormalized: true,
          nativeSearchMaxPromptBytes: effectiveNativeSearchMaxPromptBytes,
          ...(effectiveToolLimits !== undefined ? { toolLimits: effectiveToolLimits } : {}),
          incrementalOutput: true,
          includeThoughts,
          deferToolCalls: true,
          outputMode: outputStreaming ? 'stream' : 'buffered',
          getOutputCommitState: delivery.outputCommitState,
          ...(attemptTiming ? { timing: attemptTiming } : {}),
          ...(attemptDiagnostic ? { nativeDiagnostic: attemptDiagnostic } : {}),
        };
        const attemptSeedGuard = {
          ...requestGuard,
          accountEpoch: continuationCache.captureGuard(owner, acc).accountEpoch,
        };
        const shouldCaptureSeed = Boolean(
          prefixCacheActive &&
          trace.providerMode !== "web-agent" &&
          continuationPlan?.canSeed &&
          !context.recoveryCode,
        );
        try {
          const dispatch = async (wireOptions) => {
            if (!accountTestId && !pool.accountAllowed(acc, owner, routing)) throw fault("NO_AVAILABLE_ACCOUNTS", 503);
            const ordinary = Boolean(isNonTemporaryTurn && !canonical.native_search &&
              (canonical.native_youtube || !temporaryChatForAccountModel(accounts.record?.(acc), canonical.model)));
            const needsClearGuard = isNonTemporaryTurn || trace.providerMode === "web-agent";
            // Web Agent may be operating in saved-chat mode even for Auto. Never race a manual clear.
            if (needsClearGuard && state.activeClearAccounts.has(acc)) throw fault("ACCOUNT_CLEAR_IN_PROGRESS", 503);
            if (needsClearGuard) state.activeTurnsByAccount.set(acc, (state.activeTurnsByAccount.get(acc) || 0) + 1);
            const expectedConvId = wireOptions.continuation?.expectedConvId;
            const inFlightConvKey = expectedConvId ? `${acc}:${expectedConvId}` : null;
            if (inFlightConvKey) state.activeTurnConvIds.add(inFlightConvKey);
            try {
              const result = await provider.runTurn(acc, canonical, event => delivery.accept(event), wireOptions);
              if (ordinary && result?.providerMode !== "web-agent" && result?.providerMode !== "robin-task" && result?.conversationId)
                observedTurnConversations.push({ accountId: acc, conversationId: result.conversationId });
              return result;
            } catch (error) {
              if (ordinary && error?.providerMode !== "web-agent" && error?.providerMode !== "robin-task" && error?.conversationId)
                observedTurnConversations.push({ accountId: acc, conversationId: error.conversationId });
              throw error;
            } finally {
              if (inFlightConvKey) state.activeTurnConvIds.delete(inFlightConvKey);
              if (needsClearGuard) {
                const next = (state.activeTurnsByAccount.get(acc) || 0) - 1;
                if (next > 0) state.activeTurnsByAccount.set(acc, next);
                else state.activeTurnsByAccount.delete(acc);
              }
            }
          };
          if (canUseDelta) {
            deltaAttemptedOnLease = true;
            const fullWireStr = canonical[CANONICAL_BUILT]?.messages?.[0]?.content ?? "";
            const savedChars = Math.max(0, continuationPlan.fullPromptChars - continuationPlan.deltaPromptChars);
            const savedImages = Math.max(0, (canonical[CANONICAL_BUILT]?.images?.length ?? 0) - (continuationPlan.deltaWire?.images?.length ?? 0));
            const savedBytes = Math.max(0, Buffer.byteLength(fullWireStr, "utf8") - Buffer.byteLength(continuationPlan.deltaPrompt ?? "", "utf8"));
            try {
              const deltaResult = await dispatch({
                ...baseTurnOptions,
                wireMessages: continuationPlan.deltaMessages,
                deltaWire: continuationPlan.deltaWire,
                continuation: { bytes: lease.contBytes, expectedConvId: lease.convId },
                captureContinuation: true,
              });
              recordTransport(deltaResult.providerMode);
              winningUsedDelta = robinCacheStatus() === "hit" && deltaResult.continued === true;
              delivery.setCachedPromptChars(winningUsedDelta ? savedChars : 0, winningUsedDelta ? savedImages : 0);
              winningSavedWireBytes = winningUsedDelta ? savedBytes : 0;
              winningShouldSeed = false;
              winningSeedGuard = null;
              observeNative(attemptTiming, 'finish', true);
              return deltaResult;
            } catch (deltaErr) {
              const disposition = delivery.attemptDisposition(deltaErr);
              const canFallbackInPlace =
                !disposition.replayBlocked &&
                !controller.signal.aborted &&
                GATEWAY_PRE_OUTPUT_CONTINUATION_FALLBACK_CODES.has(deltaErr?.code);
              if (robinCacheStatus() === null) lease.releaseWithoutCommit();
              else lease.invalidate();
              leaseSettled = true;
              lease = null;
              if (!canFallbackInPlace) throw deltaErr;
              // Pre-output stale/rejected handle: evict without tainting account health
              // and immediately run Full Replay on the same account slot.
              continuationCache.recordFallback();
              prefixCacheHeader = "fallback";
              delivery.discard();
              if (!res.headersSent) setPrefixCacheHeaders();
              const fallbackResult = await dispatch({
                ...baseTurnOptions,
                captureContinuation: shouldCaptureSeed,
              });
              winningUsedDelta = false;
              winningSavedWireBytes = 0;
              winningShouldSeed = shouldCaptureSeed;
              winningSeedGuard = attemptSeedGuard;
              observeNative(attemptTiming, 'finish', true);
              return fallbackResult;
            }
          }
          winningUsedDelta = false;
          winningSavedWireBytes = 0;
          winningShouldSeed = shouldCaptureSeed;
          winningSeedGuard = attemptSeedGuard;
          delivery.setCachedPromptChars(0);
          const turnResult = await dispatch({
            ...baseTurnOptions,
            captureContinuation: shouldCaptureSeed,
          });
          observeNative(attemptTiming, 'finish', true);
          return turnResult;
        }
        catch (error) {
          observeNative(attemptTiming, 'finish', false);
          // Delivery owns the cross-attempt commit boundary: a held tiny prefix
          // or comment-only SSE keepalive header is still replaceable without splicing output.
          const disposition = delivery.attemptDisposition(error);
          error.responseStarted = disposition.replayBlocked;
          if (disposition.shortOutput) error.shortOutput = true;
          const evidence = safeNativeEvidence(error.nativeEvidence);
          recordTransport(error.providerMode);
          const failure = { ...trace, accountId: acc, status: Number.isInteger(error.status) && error.status >= 400 && error.status <= 599 ? error.status : 502,
            code: errorPayload(error).error.code, ...(evidence ? { nativeEvidence: evidence } : {}) };
          providerFailures.push(failure);
          if (evidence && error.providerMode !== "web-agent" && !(canonical.native_search && failure.code === "MODEL_DOWNGRADE_REJECTED")) try {
            accounts.recordUpstreamError(acc, { at: Date.now(), status: failure.status, code: failure.code,
              model: canonical.model, nativeEvidence: evidence });
          } catch { /* Diagnostic persistence must not replace the provider error. */ }
          throw error;
        }
      };
      const output = accountTestId
        ? await pool.runTest(accountTestId, { model: canonical.model, signal: controller.signal }, turn)
        : await pool.run({
            owner,
            sessionId: sid,
            signal: controller.signal,
            model: canonical.model,
            publishedModel: canonical.model,
            excludeClearing: isNonTemporaryTurn,
            reservation: grant?.reservation ?? null,
            deadlineAt,
            autoRoute,
            preferredAccountId: boundAccountId ?? lease?.accountId ?? null,
            acquireOrderedSlot: routing.strict && liveQueueWaitMs(routing) > 0 ? async selectionHint => {
              const waitMs = liveQueueWaitMs(routing);
              if (waitMs === 0) return null;
              const remaining = deadlineAt - Date.now();
              if (remaining <= 0) throw fault("REQUEST_DEADLINE", 504);
              const next = await admission.acquire({
                owner,
                model: canonical.model, selectionHint, accountOnly: true, waitMs,
                rawBytes: body.__promptBytes ?? 0, signal: controller.signal, maxWaitMs: remaining,
              });
              queueWaitMsValue += next.queueWaitMs;
              if (queueWaitMsValue > 0 && !res.headersSent) res.setHeader("X-Gemini-Queue-Wait-Ms", String(queueWaitMsValue));
              return next.reservation;
            } : null,
          }, turn);
      if (controller.signal.aborted) throw fault("REQUEST_CANCELLED", 499);
      const result = output.result;
      recordTransport(result.providerMode);
      nativeEvidence = safeNativeEvidence(result.nativeEvidence);
      try {
        if (result.providerMode !== "web-agent") accounts.recordProviderSuccess(accountId, canonical.model, result);
      } catch {
        /* A diagnostic-state write must not fabricate an inference failure. */
      }
      toolCalls = result.calls?.length ?? 0;
      if (Number.isSafeInteger(result.revisionCount) && result.revisionCount >= 0 && result.revisionCount <= 4096) {
        nativeResponseRevisions = result.revisionCount;
        if (!res.headersSent) res.setHeader('X-Gemini-Response-Revisions', String(nativeResponseRevisions));
      }
      continued = !!result.continued;
      if (!res.headersSent) {
        res.setHeader("X-Request-ID", id);
        res.setHeader("X-Session-ID", output.sessionId);
        setPrefixCacheHeaders();
        if (typeof result.providerMode === "string" && /^[a-z0-9-]{1,32}$/.test(result.providerMode)) res.setHeader("X-Gemini-Provider-Mode", result.providerMode);
        if (Number.isSafeInteger(result.resolvedModeCategory)) res.setHeader("X-Native-Mode", String(result.resolvedModeCategory));
        if (result.thinkingLevel !== null && result.thinkingLevel !== undefined) res.setHeader("X-Thinking-Level", String(result.thinkingLevel));
        if (typeof result.nativeSearch?.grounding_verified === "boolean") {
          res.setHeader("X-Gemini-Grounding-Verified", String(result.nativeSearch.grounding_verified));
        }
      }
      await delivery.complete(result);
      if (lease && !leaseSettled && robinCacheStatus() === null) {
        lease.releaseWithoutCommit();
        leaseSettled = true;
      }
      if ((accountTestId || pool.accountAllowed(accountId, owner)) && prefixCacheActive && robinCacheStatus() !== null && continuationPlan?.eligible && !controller.signal.aborted && !outputIncomplete) {
        const rejectCommit = (reason) => {
          prefixCacheCommitRejection = reason;
          continuationCache.recordCommitRejection(reason);
        };
        const nextPrefixHash = continuationPlan?.computeNextPrefixHash({
          role: "assistant",
          content: result.content ?? "",
          tool_calls: result.calls ?? [],
        });
        if (result.continuationHandle && nextPrefixHash && store.settings().prefixCacheEnabled === true) {
          if (winningUsedDelta && lease && !leaseSettled) {
            lease.commit({
              nextPrefixHash,
              nextContBytes: result.continuationHandle.bytes,
              nextConvId: result.continuationHandle.conversationId,
              savedWireBytes: winningSavedWireBytes,
              onReject: rejectCommit,
            });
            leaseSettled = true;
          } else if (winningShouldSeed && winningSeedGuard) {
            continuationCache.commitSeed({
              owner,
              partition: cachePartition,
              accountId,
              nextPrefixHash,
              contBytes: result.continuationHandle.bytes,
              convId: result.continuationHandle.conversationId,
              guard: winningSeedGuard,
              onReject: rejectCommit,
            });
          }
        } else {
          rejectCommit(store.settings().prefixCacheEnabled !== true ? "disabled" : !winningUsedDelta && !winningShouldSeed ? "seed_not_armed" : !result.continuationHandle ? result.continuationHandleRejection ?? "no_handle" : "no_next_hash");
          if (lease && !leaseSettled) {
          // A separate transport never consumed this Robin conversation head.
          if (robinCacheStatus() === null) lease.releaseWithoutCommit();
          else lease.invalidate();
          leaseSettled = true;
          }
        }
      }
    } catch (error) {
      if (controller.signal.reason?.code === 'REQUEST_DEADLINE') {
        error = Object.assign(fault('NATIVE_TURN_TIMEOUT', 504), { nativeEvidence: error.nativeEvidence });
      } else if (controller.signal.reason?.code === 'SERVER_SHUTDOWN') {
        error = Object.assign(fault('SERVER_SHUTDOWN', 503), { nativeEvidence: error.nativeEvidence });
        if (!res.headersSent) res.setHeader('Retry-After', '2');
      }
      status =
        Number.isInteger(error.status) &&
        error.status >= 400 &&
        error.status <= 599
          ? error.status
          : 502;
      errorCode = errorPayload(error).error.code;
      previousRequestId = errorPayload(error).error.previous_request_id ?? null;
      // Report the actual failure. Retrying never requires a local allowance.
      nativeEvidence = safeNativeEvidence(error.nativeEvidence);
      toolCalls = delivery.callCount;
      state.incTotalErrors();
      // Internal attempts have finished. Do not turn an empty failed operation into
      // a retryable 5xx, empty success, fabricated token limit, or model-written reply.
      if (!playground && !accountTestId && !canonical.native_search && !canonical.native_youtube && providerAttempts > 0 &&
          NO_OUTPUT_FAILURES.has(error.code) &&
          !(error.providerMode === 'web-agent' && error.code === 'NATIVE_CONNECTION_FAILED') &&
          !delivery.hasContent &&
          !error.partialResult?.content?.length && !error.partialResult?.calls?.length &&
          !res.destroyed && !res.writableEnded &&
          controller.signal.reason?.code !== 'CLIENT_DISCONNECTED') {
        // Codex treats HTTP422 as a reconnectable Responses stream failure;
        // its terminal HTTP400 path is required. Keep server_error + upstream cause.
        const terminalStatus = route === 'responses' ? 400 : 422;
        const terminal = Object.assign(fault('GENERATION_FAILED', terminalStatus), {
          terminalNoOutput: true, upstreamCode: errorCode, upstreamStatus: status, nativeEvidence,
        });
        if (!res.headersSent) {
          status = terminalStatus; errorCode = terminal.code; outputIncomplete = true; res.incomplete = true;
          res.setHeader('X-Should-Retry', 'false');
          throw terminal;
        }
        if (delivery.keepaliveOnlyHeaders) {
          error = terminal;
          errorCode = terminal.code;
        }
      }
      let interrupted = false;
      try {
        interrupted = await delivery.interrupt(error);
      } catch (interruptError) {
        error = interruptError;
        status = Number.isInteger(error.status) && error.status >= 400 && error.status <= 599 ? error.status : 502;
        errorCode = errorPayload(error).error.code;
      }
      if (interrupted) { status = 200; outputIncomplete = true; return; }
      if (res.headersSent) status = res.statusCode;
      throw error;
    } finally {
      if (lease && !leaseSettled) {
        if (deltaAttemptedOnLease) lease.invalidate();
        else lease.releaseWithoutCommit();
        leaseSettled = true;
      }
      let enqueuedRetired = false;
      for (const item of observedTurnConversations) {
        if (
          item.accountId &&
          item.conversationId &&
          !continuationCache.hasActiveConversation(item.accountId, item.conversationId) &&
          !state.activeTurnConvIds.has(`${item.accountId}:${item.conversationId}`)
        ) {
          if (conversationAutoCleanup.enqueue(item.accountId, item.conversationId)) {
            enqueuedRetired = true;
          }
        }
      }
      if (!state.isClosing() && (enqueuedRetired || (!accountTestId && !playground && !mcp))) {
        void conversationAutoCleanup.triggerSweep({ getAccessToken: getAccountAccessToken });
      }
      observeNative(diagnostic, 'finish', { status, errorCode, providerAttempts });
      if (grant) {
        releaseGrant();
      } else {
        releaseTurnSlot();
      }
      state.controllers.delete(controller);
      clearTimeout(timer);
      if (hardDestroyTimer !== null) clearTimeout(hardDestroyTimer);
      req.off("aborted", disconnect);
      res.off("close", disconnect);
      delivery.close();
      const timings = requestTimings.snapshot();
      const cacheStatus = robinCacheStatus();
      continuationCache.recordLookupResult(cacheStatus, continued);
      state.requests.unshift({
        id,
        at,
        path: accountTestId ? "/admin/api/accounts/test" : playground
          ? "/admin/api/playground"
          : mcp ? "/mcp"
          : route === "anthropic" ? "/v1/messages"
          : route === "gemini" ? (outputStreaming ? "/v1beta/models:streamGenerateContent" : "/v1beta/models:generateContent")
          : `/v1/${route === "responses" ? "responses" : "chat/completions"}`,
        model: canonical.model ?? "gemini-neon",
        accountId,
        status,
        durationMs: timings.totalMs,
        ...(queueWaitMsValue > 0 ? { queueWaitMs: queueWaitMsValue } : {}),
        timings,
        errorCode,
        ...(controller.signal.aborted ? { cancellationSource: controller.signal.reason?.code === 'REQUEST_DEADLINE' ? 'request_deadline'
          : controller.signal.reason?.code === 'SERVER_SHUTDOWN' ? 'server_shutdown' : 'client_disconnect' } : {}),
        ...(previousRequestId ? { previousRequestId } : {}),
        toolCalls,
        continued,
        ...attemptTrace,
        ...(cacheStatus ? { prefixCacheStatus: cacheStatus } : !prefixCacheActive && attemptTrace.providerMode !== "web-agent" && attemptTrace.providerMode !== "robin-task" ? { prefixCacheStatus: "disabled" } : {}),
        ...(cacheStatus === "bypass" && prefixCacheBypassReason ? { prefixCacheBypassReason } : {}),
        ...(prefixCacheCommitRejection ? { prefixCacheCommitRejection } : {}),
        sessionSource: identity.source,
        providerAttempts,
        providerFailures,
        ...(outputIncomplete ? { outputIncomplete: true } : {}),
        ...(nativeResponseRevisions !== null ? { nativeResponseRevisions } : {}),
        ...(description ? { promptBytes: description.promptBytes, inputMessages: description.messageCount,
          declaredTools: description.toolCount, imageCount: description.imageCount } : {}),
        ...(nativeEvidence ? { nativeEvidence } : {}),
      });
      state.requests.length = Math.min(200, state.requests.length);
      state.inFlightTasks.delete(inFlightPromise);
      resolveInFlight();
    }
  }

  return { execute, normalizeGatewayBody, assertPromptByteLimit };
}
