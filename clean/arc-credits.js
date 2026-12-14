'use strict';
// Copied next to qodercn-sdk-bridge.js by scripts/install-qoder-credits.cjs.
// Only session IDs and official cumulative credit counters are retained; no prompts or credentials.
const fs = require('node:fs');
const path = require('node:path');
const ID = '[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}';
function markerOf(messages) {
  const markers = [...JSON.stringify(messages).matchAll(new RegExp('ARC_CREDIT_COMPARISON=(' + ID + '):(baseline|shared)', 'g'))];
  const last = markers.at(-1);
  return last ? { id: last[1], mode: last[2] } : null;
}
function record(sessionId, marker, result, model, directory = path.resolve(__dirname, '../data/arc-credits')) {
  if (!marker || !new RegExp('^' + ID + '$').test(marker.id) || !['baseline', 'shared'].includes(marker.mode)) return;
  // SDKResult.total_credits is session-cumulative, not a per-turn charge. Replace the snapshot; never sum snapshots.
  const total = result.total_credits;
  const valid = typeof total === 'number' && Number.isFinite(total) && total >= 0;
  fs.mkdirSync(directory, { recursive: true });
  const file = path.join(directory, `${marker.id}.${marker.mode}.${sessionId}.json`);
  const temporary = file + '.tmp';
  fs.writeFileSync(temporary, JSON.stringify({ version: 1, comparisonId: marker.id, mode: marker.mode, nativeSessionId: sessionId,
    model, unit: 'qoder-cn-credits', totalCredits: valid ? total : null, resultId: result.uuid,
    failed: Boolean(result.is_error), updatedAt: new Date().toISOString() }), { mode: 0o600 });
  fs.renameSync(temporary, file);
}
module.exports = { markerOf, record };

function recordUsage(nativeSessionId, desktopSessionId, result, model, directory = path.resolve(__dirname, '../data/arc-usage')) {
  const validId = value => typeof value === 'string' && /^[A-Za-z0-9_-]{1,200}$/.test(value);
  if (!validId(nativeSessionId) || !validId(desktopSessionId)) return;
  const folder = path.join(directory, desktopSessionId), file = path.join(folder, nativeSessionId + '.json');
  fs.mkdirSync(folder, { recursive: true });
  let previous;
  try { previous = JSON.parse(fs.readFileSync(file, 'utf8')); } catch {}
  if (result.uuid && previous?.resultId === result.uuid) return;
  const total = result.total_credits;
  const valid = typeof total === 'number' && Number.isFinite(total) && total >= 0;
  const previousKnown = typeof previous?.totalCredits === 'number' ? previous.totalCredits : null;
  const partial = !valid || (previousKnown !== null && total < previousKnown);
  const temporary = file + '.tmp';
  fs.writeFileSync(temporary, JSON.stringify({ version: 1, desktopSessionId, nativeSessionId, model, unit: 'qoder-cn-credits',
    totalCredits: partial ? previousKnown : total, partial,
    resultId: result.uuid, receiptCount: (previous?.receiptCount || 0) + 1,
    failed: Boolean(result.is_error), updatedAt: new Date().toISOString() }), { mode: 0o600 });
  fs.renameSync(temporary, file);
}
module.exports.recordUsage = recordUsage;
module.exports.sessionOf = req => {
  const value = req.get?.('X-ARC-Session');
  return typeof value === 'string' && /^[A-Za-z0-9_-]{1,200}$/.test(value) ? value : undefined;
};
