const OAUTH_HISTORY_BASELINE_KEY = 'fliud-oauth-history-baseline-v1';
const OAUTH_HISTORY_RETURN_KEY = 'fliud-oauth-history-return-v1';
const OAUTH_HISTORY_RETURN_TTL_MS = 60_000;

export function markOAuthHistoryBaseline() {
  try {
    sessionStorage.setItem(OAUTH_HISTORY_BASELINE_KEY, String(window.history.length));
  } catch {
    // History cleanup is a progressive enhancement when session storage is available.
  }
}

export function clearOAuthHistoryMarkers() {
  try {
    sessionStorage.removeItem(OAUTH_HISTORY_BASELINE_KEY);
    sessionStorage.removeItem(OAUTH_HISTORY_RETURN_KEY);
  } catch {
    // Ignore storage failures.
  }
}

export function cleanupOAuthHistory() {
  let baseline: number | null = null;
  try {
    const raw = sessionStorage.getItem(OAUTH_HISTORY_BASELINE_KEY);
    sessionStorage.removeItem(OAUTH_HISTORY_BASELINE_KEY);
    if (raw !== null) {
      const parsed = Number(raw);
      if (Number.isInteger(parsed) && parsed > 0) baseline = parsed;
    }
  } catch {
    return;
  }
  if (baseline === null) return;
  const addedEntries = window.history.length - baseline;
  if (addedEntries <= 0) return;
  try {
    sessionStorage.setItem(OAUTH_HISTORY_RETURN_KEY, String(Date.now()));
  } catch {
    // Still traverse back; only the bfcache reload hint is skipped.
  }
  window.history.go(-addedEntries);
}

export function consumeOAuthHistoryReturn() {
  try {
    const raw = sessionStorage.getItem(OAUTH_HISTORY_RETURN_KEY);
    if (raw === null) return false;
    sessionStorage.removeItem(OAUTH_HISTORY_RETURN_KEY);
    const markedAt = Number(raw);
    return Number.isFinite(markedAt) && Date.now() - markedAt < OAUTH_HISTORY_RETURN_TTL_MS;
  } catch {
    return false;
  }
}
