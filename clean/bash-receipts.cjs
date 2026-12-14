'use strict';
const fs = require('node:fs');
const path = require('node:path');

// Provision this directory outside the workspace for one bridge and its trusted
// local executor. A client API request cannot select the receipt directory.
const portable = require.main === module && process.argv.at(-1) === '--portable';
const root = portable ? path.resolve(__dirname, '../data/receipts') : process.env.QODER_BRIDGE_BASH_RECEIPTS;
const enabled = process.platform === 'win32' && !!root && path.isAbsolute(root);
// Parse only a literal absolute cd. The suffix is opaque and compared verbatim.
function splitCd(issued) {
  if (typeof issued !== 'string') return;
  const match = /^cd[ \t]+(\/[A-Za-z]\/[A-Za-z0-9._/-]+)[ \t]+&&[ \t]+/.exec(issued);
  if (!match || match[0].length === issued.length ||
      match[1].slice(3).split('/').some(part => !part || part === '.' || part === '..')) return;
  return { directory: match[1], command: issued.slice(match[0].length) };
}
function file(id, suffix) {
  if (!enabled || !/^call_[0-9a-f-]{36}$/.test(id)) throw new Error('Invalid local receipt');
  return path.join(root, id + suffix);
}
function read(id, suffix) {
  try { return JSON.parse(fs.readFileSync(file(id, suffix), 'utf8')); } catch { return undefined; }
}
function prepare(session, call) {
  if (!enabled || call.name !== 'Bash') return;
  const args = JSON.parse(call.arguments);
  const issued = args.command;
  const split = splitCd(issued);
  if (!split || args.run_in_background) return;
  const ticket = { toolUseId: call.call_id, bridgeSession: session, issued, ...split };
  try { fs.writeFileSync(file(call.call_id, '.pending'), JSON.stringify(ticket), { flag: 'wx', mode: 0o600 }); }
  catch { return; }
  return () => {
    for (const ext of ['.pending', '.json']) {
      try { fs.unlinkSync(file(call.call_id, ext)); } catch { /* Already expired or absent. */ }
    }
  };
}
function hook(event) {
  if (event.hook_event_name !== 'PreToolUse' || event.tool_name !== 'Bash') return;
  const ticket = read(event.tool_use_id, '.pending');
  const cmd = event.tool_input?.command;
  if (!ticket || ticket.toolUseId !== event.tool_use_id) return;
  const split = splitCd(ticket.issued);
  if (!split || split.command !== ticket.command || split.directory !== ticket.directory ||
      (cmd !== split.command && cmd !== ticket.issued)) return;
  const quote = value => "'" + value.replaceAll('\\', '/').replaceAll("'", "'\\''") + "'";
  const observer = [process.execPath, __filename, 'record', event.tool_use_id, ...(portable ? ['--portable'] : [])].map(quote).join(' ');
  // Sample at the suffix entry point. Preserve whichever form the executor
  // provided so its normal file permission checks see the same operation.
  const prefix = cmd.slice(0, cmd.length - ticket.command.length);
  const observed = prefix + observer + ' && ' + cmd.slice(prefix.length);
  return { hookSpecificOutput: { hookEventName: 'PreToolUse', updatedInput: {
    ...event.tool_input, command: observed,
  } } };
}
function record(id) {
  const ticket = read(id, '.pending');
  if (!ticket || ticket.toolUseId !== id) return;
  const cwd = fs.realpathSync.native('.').replaceAll('\\', '/');
  if (!/^[a-z]:\//i.test(cwd)) return;
  const physicalCwd = '/' + cwd[0].toLowerCase() + cwd.slice(2);
  if (physicalCwd !== ticket.directory) return;
  fs.writeFileSync(file(id, '.json'), JSON.stringify({
    toolUseId: id, bridgeSession: ticket.bridgeSession, command: ticket.command,
    physicalCwd,
  }), { flag: 'wx', mode: 0o600 });
}
if (require.main === module) {
  try {
    if (process.argv[2] === 'hook') {
      const output = hook(JSON.parse(fs.readFileSync(0, 'utf8')));
      if (output) process.stdout.write(JSON.stringify(output));
    } else if (process.argv[2] === 'record') record(process.argv[3]);
  } catch { /* The original operation can proceed without a usable receipt. */ }
}
module.exports = { enabled, prepare, splitCd, readReceipt: (_session, id) => read(id, '.json') };
