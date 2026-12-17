'use strict';
// Shared client API codecs. Inference is provided only by the native MCP backend.
// Protocol reference: QwenLM/qwen-code f2fd49af7ebdcd33dddbe8a9eee926112558cddf.
const { randomUUID } = require('node:crypto');
const { AppError } = require('./errors');
const { log } = require('./logger');
const { redactString } = require('./redact');
const { trackRequest, extractTextFromMessages } = require('./usage');

const invalid = message => new AppError(400, 'invalid_request', message, 'invalid_request_error');
const toolReferenceText = name => `Discovered client tool: ${JSON.stringify(name)}.`;

function parts(content, role, toolNames) {
  if (typeof content === 'string') return content;
  return (content || []).map(block => {
    if (block.type === 'text') return { type: role === 'assistant' ? 'output_text' : 'input_text', text: block.text };
    if (block.type === 'tool_reference' && toolNames) {
      if (typeof block.tool_name !== 'string' || !block.tool_name.trim()) throw invalid('tool_reference requires a non-empty tool_name.');
      if (!toolNames.has(block.tool_name)) throw invalid(`Tool reference ${JSON.stringify(block.tool_name)} not found in available tools.`);
      // The Qoder MCP catalog already supplies the schema for the named tool.
      return { type: 'input_text', text: toolReferenceText(block.tool_name) };
    }
    if (block.type === 'document') {
      const source = block.source;
      let text;
      if (source?.type === 'text' && typeof source.data === 'string') text = source.data;
      else if (source?.type === 'content' && Array.isArray(source.content) && source.content.every(p => p.type === 'text')) text = source.content.map(p => p.text).join('\n');
      else if (source?.type === 'base64' && /^(?:text\/[^;]+|application\/(?:json|xml|xhtml\+xml))(?:;|$)/i.test(source.media_type || '')) {
        if (typeof source.data !== 'string' || !/^(?:[A-Za-z0-9+/]{4})*(?:[A-Za-z0-9+/]{2}==|[A-Za-z0-9+/]{3}=)?$/.test(source.data)) throw invalid('Document contains invalid base64 text.');
        try { text = new TextDecoder('utf-8', { fatal: true }).decode(Buffer.from(source.data, 'base64')); }
        catch { throw invalid('Document must contain UTF-8 text.'); }
      }
      if (text === undefined) throw invalid('This bridge supports text/HTML documents; extract PDF or binary documents as text first.');
      return { type: role === 'assistant' ? 'output_text' : 'input_text', text: (block.title ? `Document: ${block.title}\n` : '') + text };
    }
    if (block.type === 'image_url' && role !== 'assistant') return { type: 'input_image', image_url: block.image_url.url };
    if (block.type === 'image' && role !== 'assistant') {
      const source = block.source;
      if (source?.type === 'base64') return { type: 'input_image', image_url: `data:${source.media_type};base64,${source.data}` };
      if (source?.type === 'url') return { type: 'input_image', image_url: source.url };
    }
    throw invalid(`Bridge does not support content block: ${block.type}`);
  });
}

function isDesktopRuntimeNotice(text) {
  // Match the Desktop envelope only. Keep the original bytes, including its
  // optional token footer, when forwarding the event.
  const trimmed = text.trim();
  if (!trimmed.startsWith('# Environment update') && !trimmed.startsWith('<task-notification>') &&
      !trimmed.startsWith('[SYSTEM NOTIFICATION - NOT USER INPUT]')) return false;
  const event = trimmed.replace(/\r\n/g, '\n').replace(/<total_tokens>[^<>\n]*<\/total_tokens>$/, '').trimEnd();
  if (/^# Environment update\n[ \t]*- Primary working directory:[ \t]*[^\n]+$/.test(event)) return true;
  const taskStart = event.indexOf('<task-notification>');
  return (taskStart === 0 || (taskStart > 0 && event.startsWith('[SYSTEM NOTIFICATION - NOT USER INPUT]\n'))) &&
    event.endsWith('</task-notification>');
}

function buildRequest(body, anthropic) {
  if (!body || typeof body !== 'object') throw invalid('Request body must be an object.');
  if (!Array.isArray(body.messages) || !body.messages.length) throw invalid('messages must be non-empty.');
  if (body.tools !== undefined && !Array.isArray(body.tools)) throw invalid('tools must be an array.');
  const tools = (body.tools || []).map(tool => {
    if (!tool || typeof tool !== 'object') throw invalid('Each tool must be an object.');
    const fn = anthropic ? tool : tool.function;
    if ((!anthropic && tool.type !== 'function') || typeof fn?.name !== 'string' || !fn.name || (anthropic && tool.type && tool.type !== 'custom')) {
      throw invalid('Bridge accepts client function tools only.');
    }
    return { type: 'function', name: fn.name, description: fn.description || '', parameters: (anthropic ? fn.input_schema : fn.parameters) || { type: 'object', properties: {} }, strict: false };
  });
  const toolNames = anthropic ? new Set(tools.map(tool => tool.name)) : undefined;
  const input = [];
  if (anthropic && body.system) input.push({ role: 'system', content: parts(body.system, 'system') });
  for (const message of body.messages) {
    if (!message || typeof message !== 'object') throw invalid('Each message must be an object.');
    if (!['user', 'assistant', 'system', 'developer', 'tool'].includes(message.role)) throw invalid('Unsupported message role.');
    if (message.role === 'tool') {
      if (!message.tool_call_id) throw invalid('Tool result requires tool_call_id.');
      input.push({ type: 'function_call_output', call_id: message.tool_call_id, output: parts(message.content, 'user'), ...(message.is_error ? { is_error: true } : {}) });
      continue;
    }
    if (anthropic && Array.isArray(message.content)) {
      let pending = [];
      const flush = () => {
        if (pending.length) input.push({ role: message.role, content: parts(pending, message.role) });
        pending = [];
      };
      for (const block of message.content) {
        if (block.type === 'thinking' || block.type === 'redacted_thinking') continue;
        if (block.type === 'tool_use') {
          flush();
          input.push({ type: 'function_call', call_id: block.id, name: block.name, arguments: JSON.stringify(block.input || {}) });
        } else if (block.type === 'tool_result') {
          flush();
          const output = parts(block.content || '', 'user', toolNames);
          const references = Array.isArray(block.content)
            ? block.content.filter(part => part.type === 'tool_reference').map(part => part.tool_name) : [];
          input.push({ type: 'function_call_output', call_id: block.tool_use_id, output,
            ...(references.length ? { toolReferences: references } : {}), ...(block.is_error ? { is_error: true } : {}) });
        } else pending.push(block);
      }
      flush();
    } else {
      if (message.content) input.push({ role: message.role, content: parts(message.content, message.role) });
      for (const call of message.tool_calls || []) {
        input.push({ type: 'function_call', call_id: call.id, name: call.function.name, arguments: call.function.arguments });
      }
    }
  }
  let choice = body.tool_choice;
  if (anthropic && choice) choice = choice.type === 'any' ? 'required' : choice.type === 'tool' ? { name: choice.name } : choice.type;
  if (choice && typeof choice === 'object') {
    const name = choice.name || choice.function?.name;
    if (!tools.some(tool => tool.name === name)) throw invalid('tool_choice names an undeclared tool.');
    choice = { type: 'function', name };
  }
  if (choice && typeof choice !== 'object' && !['auto', 'none', 'required'].includes(choice)) throw invalid('Unsupported tool_choice.');
  if (!tools.length && (choice === 'required' || typeof choice === 'object')) throw invalid('tool_choice requires tools.');
  const max = body.max_output_tokens ?? body.max_tokens ?? 8192;
  if (!Number.isSafeInteger(max) || max < 1) throw invalid('max_tokens must be a positive integer.');
  const systemText = content => typeof content === 'string' ? content : content.map(p => {
    if (p.type !== 'input_text') throw invalid('System instructions must contain text only.');
    return p.text;
  }).join('\n\n');
  // Qoder accepts application rules through instructions, but rejects system
  // messages anywhere in history (including Desktop reminders between turns).
  for (const item of input) {
    if (['system', 'developer'].includes(item.role)) item.content = systemText(item.content);
  }
  const instructions = new Set();
  const history = [];
  let desktopCwd;
  for (const item of input) {
    // Claude Code appends a changing estimate for its own context budget.
    // Qoder has a separate budget, so this is neither a rule nor conversation history.
    if (anthropic && item.role === 'system' &&
        /^<system-reminder>\s*<total_tokens>\d+ tokens left<\/total_tokens>\s*<\/system-reminder>$/.test(item.content.trim())) continue;
    // Qoder accepts conversation input as user/assistant messages. Keep a
    // Desktop event at its turn, including when a client tool result is pending.
    if (history.length && item.role === 'system' && isDesktopRuntimeNotice(item.content)) {
      if (item.content.trimStart().startsWith('# Environment update')) {
        const line = item.content.match(/^[ \t]*- Primary working directory:[ \t]+([^\r\n]+)$/m);
        desktopCwd = line?.[1].replace(/[ \t]+\(was [^()]*\)$/, '').trim();
      }
      history.push({ role: 'user', content: '\n\n[Client runtime notification — not user input]\n' + item.content + '\n\n' });
    } else if (['system', 'developer'].includes(item.role)) instructions.add(item.content);
    else history.push(item);
  }
  return {
    model: body.model, input: history, ...(desktopCwd ? { desktopCwd } : {}),
    ...(instructions.size ? { instructions: [...instructions].join('\n\n') } : {}),
    stream: true, store: false, max_output_tokens: max,
    tools, tool_choice: choice || 'auto',
    ...(anthropic && body.tools?.some(tool => tool.defer_loading === true)
      ? { deferredTools: body.tools.filter(tool => tool.defer_loading === true).map(tool => tool.name) } : {}),
    parallel_tool_calls: body.parallel_tool_calls !== false && body.tool_choice?.disable_parallel_tool_use !== true,
  };
}

async function* frames(response) {
  if (!response.body) throw new AppError(502, 'upstream_error', 'Qoder returned no stream.');
  const reader = response.body.getReader();
  const decoder = new TextDecoder();
  let pending = '';
  try {
    for (;;) {
      const { value, done } = await reader.read();
      pending += decoder.decode(value, { stream: !done });
      let at;
      while ((at = pending.indexOf('\n')) >= 0) {
        const line = pending.slice(0, at).trim();
        pending = pending.slice(at + 1);
        if (line.startsWith('data:') && line.slice(5).trim() !== '[DONE]') yield JSON.parse(line.slice(5));
      }
      if (done) break;
    }
    if (pending.trim().startsWith('data:') && pending.trim().slice(5).trim() !== '[DONE]') yield JSON.parse(pending.trim().slice(5));
  } finally { await reader.cancel().catch(() => {}); reader.releaseLock(); }
}

async function serve(req, res, anthropic, runTransport) {
  const body = buildRequest(req.body, anthropic);
  const controller = new AbortController();
  const abort = () => { if (!res.writableEnded) controller.abort(); };
  res.once('close', abort);
  const signal = AbortSignal.any([controller.signal, AbortSignal.timeout(Number(process.env.QODERCN_TIMEOUT_MS || 180000))]);
  try {
    const transport = 'mcp-native';
    const upstream = await runTransport('mcp://client-tools', { signal, body: JSON.stringify(body) });
    if (!upstream.ok) {
      await upstream.body?.cancel();
      throw new AppError(upstream.status, 'native_transport_error', `Native MCP transport returned status ${upstream.status}.`);
    }
    res.setHeader('X-Qoder-Transport', transport);
    const sessionId = upstream.headers.get('X-Qoder-Bridge-Session');
    if (sessionId) res.setHeader('X-Qoder-Bridge-Session', sessionId);
    const id = (anthropic ? 'msg_' : 'chatcmpl-') + randomUUID();
    const created = Math.floor(Date.now() / 1000);
    const model = req.body.model;
    const blocks = new Map();
    let complete;
    let nextIndex = 0;
    let nextToolIndex = 0;
    const sse = (event, data) => res.write(`${anthropic ? `event: ${event}\n` : ''}data: ${JSON.stringify(data)}\n\n`);
    const chunk = (delta, finish_reason = null, usage) => ({ id, object: 'chat.completion.chunk', created, model,
      choices: [{ index: 0, delta, finish_reason }], ...(usage ? { usage } : {}) });
    if (req.body.stream) {
      res.setHeader('Content-Type', 'text/event-stream; charset=utf-8');
      res.setHeader('Cache-Control', 'no-cache, no-transform');
      res.setHeader('Connection', 'keep-alive');
      res.flushHeaders?.();
      if (anthropic) sse('message_start', { type: 'message_start', message: { id, type: 'message', role: 'assistant', model, content: [], stop_reason: null, stop_sequence: null, usage: { input_tokens: 0, output_tokens: 0 } } });
      else sse('', chunk({ role: 'assistant' }));
    }
    const open = (outputIndex, kind, item) => {
      let block = blocks.get(outputIndex);
      if (block) return block;
      block = { index: nextIndex++, toolIndex: kind === 'tool' ? nextToolIndex++ : undefined, kind, text: '', id: item?.call_id, name: item?.name, stopped: false };
      blocks.set(outputIndex, block);
      if (req.body.stream) {
        if (anthropic) sse('content_block_start', { type: 'content_block_start', index: block.index,
          content_block: kind === 'text' ? { type: 'text', text: '' } : { type: 'tool_use', id: block.id, name: block.name, input: {} } });
        else if (kind === 'tool') sse('', chunk({ tool_calls: [{ index: block.toolIndex, id: block.id, type: 'function', function: { name: block.name, arguments: '' } }] }));
      }
      return block;
    };
    const delta = (block, text) => {
      if (!text) return;
      block.text += text;
      if (!req.body.stream) return;
      if (anthropic) sse('content_block_delta', { type: 'content_block_delta', index: block.index,
        delta: block.kind === 'text' ? { type: 'text_delta', text } : { type: 'input_json_delta', partial_json: text } });
      else sse('', chunk(block.kind === 'text' ? { content: text } : { tool_calls: [{ index: block.toolIndex, function: { arguments: text } }] }));
    };
    const stop = block => {
      if (!block || block.stopped) return;
      block.stopped = true;
      if (req.body.stream && anthropic) sse('content_block_stop', { type: 'content_block_stop', index: block.index });
    };
    for await (const frame of frames(upstream)) {
      if (frame.type === 'error' || frame.type === 'response.failed') {
        const detail = frame.response?.error || frame.error || frame;
        const code = typeof detail.code === 'string' ? detail.code : 'upstream_error';
        const message = typeof detail.message === 'string' ? redactString(detail.message).replace(/[\r\n]/g, ' ').slice(0, 600) : 'Qoder Responses stream failed.';
        const status = /invalid|context_length|unsupported/i.test(code) ? 400 : /rate_limit|quota/i.test(code) ? 429 : 502;
        log('model stream rejected', { transport, model, upstream_code: code, error_message: message });
        throw new AppError(status, code, message, status === 400 ? 'invalid_request_error' : status === 429 ? 'rate_limit_error' : 'api_error');
      }
      const idx = frame.output_index;
      if (frame.type === 'response.output_item.added' && frame.item.type === 'function_call') {
        if (!body.tools?.some(t => t.name === frame.item.name) || !frame.item.call_id) throw new AppError(502, 'invalid_tool_call', 'Qoder returned an undeclared or invalid tool call.');
        open(idx, 'tool', frame.item);
      } else if (frame.type === 'response.output_text.delta' || frame.type === 'response.refusal.delta') delta(open(idx, 'text'), frame.delta);
      else if (frame.type === 'response.function_call_arguments.delta') {
        const block = blocks.get(idx);
        if (!block || block.kind !== 'tool') throw new AppError(502, 'invalid_tool_call', 'Qoder tool arguments arrived without a tool call.');
        delta(block, frame.delta);
      } else if (frame.type === 'response.output_item.done') {
        const item = frame.item;
        if (item.type === 'function_call') {
          if (!body.tools?.some(t => t.name === item.name) || !item.call_id) throw new AppError(502, 'invalid_tool_call', 'Qoder returned an undeclared tool.');
          const block = open(idx, 'tool', item);
          if (!block.text) delta(block, item.arguments);
          JSON.parse(block.text);
        } else if (item.type === 'message' && !blocks.get(idx)?.text) {
          const text = item.content.map(p => p.text || p.refusal || '').join('');
          if (text) delta(open(idx, 'text'), text);
        }
        stop(blocks.get(idx));
      } else if (frame.type === 'response.completed' || frame.type === 'response.incomplete') complete = frame.response;
    }
    if (!complete) throw new AppError(502, 'incomplete_stream', 'Qoder stream ended without a completion event.');
    for (const block of blocks.values()) stop(block);
    const list = [...blocks.values()];
    const calls = list.filter(b => b.kind === 'tool');
    const text = list.filter(b => b.kind === 'text').map(b => b.text).join('');
    const truncated = complete.status === 'incomplete' || complete.incomplete_details?.reason === 'max_output_tokens';
    const reason = truncated ? (anthropic ? 'max_tokens' : 'length') : calls.length ? (anthropic ? 'tool_use' : 'tool_calls') : (anthropic ? 'end_turn' : 'stop');
    const usage = complete.usage || {};
    const anthropicUsage = { input_tokens: usage.input_tokens || 0, output_tokens: usage.output_tokens || 0,
      ...(usage.cache_read_input_tokens !== undefined ? { cache_read_input_tokens: usage.cache_read_input_tokens } : {}),
      ...(usage.cache_creation_input_tokens !== undefined ? { cache_creation_input_tokens: usage.cache_creation_input_tokens } : {}) };
    const promptTokens = (usage.input_tokens || 0) + (usage.cache_read_input_tokens || 0) + (usage.cache_creation_input_tokens || 0);
    const openaiUsage = { prompt_tokens: promptTokens, completion_tokens: usage.output_tokens || 0, total_tokens: promptTokens + (usage.output_tokens || 0) };
    if (req.body.stream) {
      if (anthropic) {
        sse('message_delta', { type: 'message_delta', delta: { stop_reason: reason, stop_sequence: null }, usage: anthropicUsage });
        sse('message_stop', { type: 'message_stop' });
      } else {
        sse('', chunk({}, reason, openaiUsage));
        res.write('data: [DONE]\n\n');
      }
      res.end();
    } else if (anthropic) res.json({ id, type: 'message', role: 'assistant', model,
      content: list.map(b => b.kind === 'text' ? { type: 'text', text: b.text } : { type: 'tool_use', id: b.id, name: b.name, input: JSON.parse(b.text) }),
      stop_reason: reason, stop_sequence: null, usage: anthropicUsage });
    else res.json({ id, object: 'chat.completion', created, model, choices: [{ index: 0, finish_reason: reason,
      message: { role: 'assistant', content: text || null, ...(calls.length ? { tool_calls: calls.map(b => ({ id: b.id, type: 'function', function: { name: b.name, arguments: b.text } })) } : {}) } }], usage: openaiUsage });
    log('model request completed', { transport, model, tool_calls: calls.length, input_tokens: usage.input_tokens, output_tokens: usage.output_tokens });
    trackRequest({ model, inputText: extractTextFromMessages(req.body.messages), outputText: text, isError: false });
  } catch (error) {
    trackRequest({ model: req.body?.model, inputText: extractTextFromMessages(req.body?.messages), outputText: '', isError: true });
    throw error;
  } finally { res.removeListener('close', abort); }
}

// Local token estimation only; these helpers never build inference prompts.
function tokenCountText(content) {
  if (content == null) return '';
  if (typeof content === 'string') return content;
  if (!Array.isArray(content)) return String(content);

  return content
    .map((part) => {
      if (typeof part === 'string') return part;
      if (!part || typeof part !== 'object') return '';
      if (part.type === 'text') return part.text || '';
      if (part.type === 'tool_reference' && typeof part.tool_name === 'string') return toolReferenceText(part.tool_name);
      if (part.type === 'tool_result') {
        const toolText = tokenCountText(part.content);
        return toolText ? `<tool_result id="${part.tool_use_id || ''}">\n${toolText}\n</tool_result>` : '';
      }
      if (part.type === 'tool_use') {
        return `<tool_use name="${part.name || ''}" id="${part.id || ''}">\n${JSON.stringify(part.input || {})}\n</tool_use>`;
      }
      if (part.type === 'image') {
        const mediaType = part.source?.media_type || 'unknown';
        return `[image: ${mediaType}]`;
      }
      if (part.type === 'thinking') {
        return part.thinking ? `[thinking]\n${part.thinking}` : '';
      }
      if (part.type === 'document') {
        const label = part.name || part.source?.media_type || 'file';
        return `[document: ${label}]`;
      }
      if (part.type) {
        return `[unsupported content: ${part.type}]`;
      }
      if (part.text) return part.text;
      return '';
    })
    .filter(Boolean)
    .join('\n');
}

function estimateAnthropicInputTokens(body) {
  const text = [
    tokenCountText(body?.system),
    ...(Array.isArray(body?.messages)
      ? body.messages.map((message) => tokenCountText(message.content))
      : []),
  ].join('\n');
  return Math.max(1, Math.ceil(text.length / 4));
}

module.exports = { buildRequest, frames, serve, estimateAnthropicInputTokens };
