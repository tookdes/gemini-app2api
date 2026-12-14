// Verified native BardModeDowngradeReason values, not inferred from model identity.
export const QUOTA_DOWNGRADE_REASONS = Object.freeze({
  2: 'QUOTA_EXHAUSTED',
  3: 'FAST_FLASH_QUOTA_EXHAUSTED',
  6: 'GXU_QUOTA_EXHAUSTED',
  8: 'GXU_BUDGET_LOW',
});
export function quotaDowngradeCode(reason) {
  if (!Number.isSafeInteger(reason) || !Object.hasOwn(QUOTA_DOWNGRADE_REASONS, reason)) return null;
  return reason === 8 ? 'NATIVE_QUOTA_INSUFFICIENT' : 'NATIVE_QUOTA_EXHAUSTED';
}
export function isExplicitQuotaFailure(error) {
  return error?.status === 429 && ['NATIVE_QUOTA_EXHAUSTED', 'NATIVE_QUOTA_INSUFFICIENT'].includes(error.code);
}
export function isTransientQuotaDowngrade(error) {
  return error?.status === 429 && error?.code === 'NATIVE_QUOTA_INSUFFICIENT';
}

// The gateway maps both generation HTTP 429 and ProcessQuery gRPC 8 to
// 429, but the same codes also occur during auth, uploads and Web bootstrap.
export function isGenerationQuotaLimit(error, robin = true) {
  if (error?.status !== 429) return false;
  const ev = error.nativeEvidence;
  if (!ev || ev.phase === 'auth' || ev.phase === 'upload') return false;
  if (robin && error.code === 'NATIVE_QUOTA_INSUFFICIENT') return ev.downgradeReason === 8;
  if (!['NATIVE_RATE_LIMITED', 'NATIVE_QUOTA_EXHAUSTED'].includes(error.code)) return false;
  return ev.upstreamHttpStatus === 429 ||
    (robin && ev.grpcStatus === 8 && (ev.upstreamHttpStatus == null || ev.upstreamHttpStatus === 200));
}
