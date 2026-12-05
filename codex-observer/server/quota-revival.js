'use strict';

// Each viewer remembers only the exhausted windows it actually saw. Rate limits
// belong to the account, so switching chats keeps that evidence.
// Window length identifies the same limit even when primary/secondary positions change.
function createQuotaRevivalTracker() {
  const exhausted = new Map();
  return function observe(selected, now = Date.now()) {
    const remaining = selected?.quotaRemainingPercent;
    if (!selected?.id || !Number.isFinite(remaining) || remaining < 0 || remaining > 100) return false;

    let confirmed = false;
    let correctedEarly = false;
    for (const row of selected.limits || []) {
      const reset = Date.parse(row.resetsAt);
      const sampled = Date.parse(row.sampledAt);
      if (!(reset > now && sampled <= now) || !Number.isFinite(row.windowMinutes) || row.windowMinutes <= 0 ||
          !Number.isFinite(row.usedPercent) || row.usedPercent < 0 || row.usedPercent > 100) continue;
      const key = JSON.stringify([row.limitId || row.name, row.windowMinutes]);
      const last = exhausted.get(key);
      if (last && sampled <= last.sampled) continue;
      if (row.usedPercent === 100) {
        if (remaining === 0) exhausted.set(key, {reset, sampled});
      } else if (last && sampled >= last.reset) {
        exhausted.delete(key);
        confirmed = true;
      } else if (last && now < last.reset) {
        // We saw the balance recover *before* its deadline. Do not present that
        // correction as a scheduled refresh later. An old row arriving *after*
        // the deadline is inconclusive; wait for a genuinely new sample.
        exhausted.delete(key);
        correctedEarly = true;
      }
    }
    return confirmed && !correctedEarly && !exhausted.size && remaining > 0;
  };
}

if (typeof module !== 'undefined') module.exports = {createQuotaRevivalTracker};
