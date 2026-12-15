'use strict';

const desktopEntrypoints = new Set(['claude-desktop', 'claude-desktop-3p']);

function nativeId(value) {
  // Duplicate headers are joined with a comma in Node's HTTP parser.
  return typeof value === 'string' && value.length <= 512 && /^[\x21-\x2b\x2d-\x7e]+$/.test(value) ? value : undefined;
}

function readClientHints(req) {
  const user = req.body?.metadata?.user_id;
  let metadata;
  let legacySession;
  if (typeof user === 'string') {
    try { metadata = JSON.parse(user); } catch { legacySession = /(?:^|_)session_([0-9a-f-]{36})$/i.exec(user)?.[1]; }
  }
  const metadataSessionId = legacySession ?? metadata?.session_id;
  const generic = { kind: 'generic', metadataSessionId };

  // Older Claude Code versions put the documented attribution in the first
  // dedicated system block, without metadata.user_id.cc_entrypoint.
  const firstSystem = req.body?.system?.[0];
  const billing = firstSystem?.type === 'text' && typeof firstSystem.text === 'string'
    ? /^x-anthropic-billing-header:[^\r\n]*$/.exec(firstSystem.text)?.[0]
    : undefined;
  const billingEntrypoint = /(?:^|;)\s*cc_entrypoint=([a-z0-9_-]+)\s*(?=;|$)/i.exec(billing?.slice('x-anthropic-billing-header:'.length) ?? '')?.[1];
  const metadataEntrypoint = typeof metadata?.cc_entrypoint === 'string' ? metadata.cc_entrypoint : undefined;
  if (metadataEntrypoint && billingEntrypoint && metadataEntrypoint !== billingEntrypoint) return generic;
  const entrypoint = metadataEntrypoint || billingEntrypoint;

  const harnessSession = nativeId(req.get('x-deepseek-harness-session-id'));
  const userAgent = req.get('user-agent') || '';
  const harness = harnessSession || /^deepseek-harness\/[^\s(),]+(?:\s|$)/i.test(userAgent) ||
    /(?:^|\s)dsh-profile\/[a-z0-9._%-]+(?:\s|$)/i.test(userAgent);
  if (entrypoint && harness) return generic;

  if (desktopEntrypoints.has(entrypoint)) {
    const agent = nativeId(req.get('x-claude-code-agent-id'));
    const requestClass = req.get('x-claude-code-request-class');
    const sideRequest = requestClass === 'auxiliary' || requestClass === 'compaction' ? requestClass : undefined;
    return { kind: 'claude-desktop', metadataSessionId, sessionId: nativeId(req.get('x-claude-code-session-id')),
      lane: agent || sideRequest ? [agent, sideRequest] : undefined };
  }
  if (harness) {
    return { kind: 'deepseek-harness', metadataSessionId, sessionId: harnessSession,
      lane: req.get('x-deepseek-harness-compact') === '1' ? ['compaction'] : undefined };
  }
  return generic;
}

module.exports = { readClientHints };
