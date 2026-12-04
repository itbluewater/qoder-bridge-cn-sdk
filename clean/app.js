'use strict';
const express = require('express');
const cors = require('cors');
const path = require('node:path');
const { anthropicError, openAiError, apiError, AppError } = require('./errors');
const { apiKeyGuard, isAllowedOrigin, localOnlyGuard } = require('./auth');
const { log } = require('./logger');
const qoderCli = require('./qodercn-cli');
const { getActiveModels, setDynamicModels } = require('./models');
const { estimateAnthropicInputTokens } = require('./api-codec');
const { getUsage, resetUsage } = require('./usage');

const DEFAULT_DYNAMIC_MODELS_TTL_MS = 10 * 60 * 1000;
const DYNAMIC_MODELS_RETRY_BACKOFF_MS = 60 * 1000;
const DYNAMIC_MODELS_WAIT_MS = 8000;

function unrefDelay(ms) {
  return new Promise((resolve) => {
    const timer = setTimeout(resolve, ms);
    timer.unref?.();
  });
}

function createApp(options = {}) {
  const app = express();
  app.disable('x-powered-by');

  const enableDynamicModels = Boolean(options.enableDynamicModels);
  const dynamicModelsTtlMs = Number(
    options.dynamicModelsTtlMs || process.env.DYNAMIC_MODELS_TTL_MS || DEFAULT_DYNAMIC_MODELS_TTL_MS
  );
  let lastModelsRefreshAt = 0;
  let inFlightModelsRefresh = null;

  function refreshDynamicModels({ force = false } = {}) {
    const now = Date.now();
    if (!force && lastModelsRefreshAt > 0 && now - lastModelsRefreshAt < dynamicModelsTtlMs) {
      return Promise.resolve(getActiveModels());
    }
    if (inFlightModelsRefresh) {
      return inFlightModelsRefresh;
    }

    inFlightModelsRefresh = Promise.resolve()
      .then(() => qoderCli.listCliModels())
      .then((discovered) => {
        if (Array.isArray(discovered) && discovered.length > 0) {
          setDynamicModels(discovered);
          lastModelsRefreshAt = Date.now();
          log('dynamic models refreshed', {
            count: discovered.length,
            models: discovered.map((m) => m.id),
          });
        } else {
          lastModelsRefreshAt = Date.now() - dynamicModelsTtlMs + DYNAMIC_MODELS_RETRY_BACKOFF_MS;
          log('warning: CLI returned no models; keeping fallback list');
        }
        return getActiveModels();
      })
      .catch((error) => {
        // Back off briefly so failed discovery does not hammer the CLI on every request.
        lastModelsRefreshAt = Date.now() - dynamicModelsTtlMs + DYNAMIC_MODELS_RETRY_BACKOFF_MS;
        log('warning: dynamic model discovery failed; using fallback list', {
          message: error.message,
        });
        return getActiveModels();
      })
      .finally(() => {
        inFlightModelsRefresh = null;
      });

    return inFlightModelsRefresh;
  }

  app.refreshDynamicModels = refreshDynamicModels;

  // Reject foreign Hosts and cross-origin browser requests before anything
  // else, so a disallowed origin cannot even complete a CORS preflight.
  app.use(localOnlyGuard);
  app.use(
    cors({
      origin: (origin, callback) => callback(null, isAllowedOrigin(origin)),
      credentials: false,
    })
  );
  // Match the current Messages API HTTP ceiling; images and long histories
  // must not be rejected by the old text-only 1 MiB parser limit.
  const maxRequestBytes = options.maxRequestBytes ?? Number(process.env.MAX_REQUEST_BODY_BYTES || 128 * 1024 * 1024);
  if (!Number.isSafeInteger(maxRequestBytes) || maxRequestBytes < 1) throw new Error('MAX_REQUEST_BODY_BYTES must be a positive integer.');
  app.use(express.json({ limit: maxRequestBytes }));

  app.get('/health', (_req, res) => {
    res.json({ ok: true });
  });

  app.get('/', (_req, res) => {
    const backend = qoderCli.getCliBackend();
    // Deliberately no filesystem paths here: this route is reachable by the
    // local web console, and cli_home leaks the OS username. The paths are
    // printed to the server's own startup log instead.
    res.json({
      ok: true,
      name: 'qoder-proxy',
      mode: 'clean',
      cli_backend: backend.name,
    });
  });

  // Everything that can spend the user's Qoder quota or read local state sits
  // behind PROXY_API_KEY (a no-op until the user sets one).
  app.use('/v1', apiKeyGuard);
  app.use('/usage', apiKeyGuard);
  app.use(require('./qodercn-sdk-bridge').middleware);

  app.get(['/v1/models', '/models', '/v1/v1/models'], async (req, res) => {
    const forceRefresh = /^(1|true)$/i.test(String(req.query?.refresh || ''));
    if (forceRefresh) {
      await Promise.race([refreshDynamicModels({ force: true }), unrefDelay(DYNAMIC_MODELS_WAIT_MS)]);
    } else if (enableDynamicModels) {
      if (lastModelsRefreshAt === 0) {
        await Promise.race([refreshDynamicModels(), unrefDelay(DYNAMIC_MODELS_WAIT_MS)]);
      } else if (Date.now() - lastModelsRefreshAt >= dynamicModelsTtlMs) {
        // Stale-while-revalidate: answer immediately with cached models and refresh in background.
        refreshDynamicModels().catch(() => {});
      }
    }

    const activeModels = getActiveModels();
    res.json({
      object: 'list',
      data: activeModels.map((model) => ({
        id: model.id,
        object: 'model',
        created: 0,
        owned_by: 'qodercn',
        name: model.name,
        capabilities: {
          reasoning: model.reasoning || false,
        },
        ...(model.effortAlias ? { effort_alias: true } : {}),
      })),
    });
  });

  app.post(['/v1/messages/count_tokens', '/messages/count_tokens', '/v1/v1/messages/count_tokens'], (req, res) => {
    try {
      res.json({ input_tokens: estimateAnthropicInputTokens(req.body) });
    } catch (error) {
      anthropicError(res, error);
    }
  });

  // --- Usage / Credits API ---
  app.get('/usage/local', (_req, res) => {
    res.json(getUsage());
  });

  app.post('/usage/reset-local', (_req, res) => {
    resetUsage();
    res.json({ ok: true });
  });

  // --- Static Web Console at /ui ---
  const publicDir = path.join(__dirname, '..', 'public');

  // Redirect /ui → /ui/ so relative asset paths resolve correctly in the browser
  app.use('/ui', (req, res, next) => {
    if (req.originalUrl === '/ui' || req.originalUrl === '/ui?') {
      return res.redirect(301, '/ui/');
    }
    next();
  });

  // Serve /ui/ → index.html, and static assets under /ui/*
  app.get('/ui/', (_req, res) => {
    res.sendFile(path.join(publicDir, 'index.html'));
  });

  app.use('/ui', express.static(publicDir));

  app.use((_req, res) => {
    openAiError(res, new AppError(404, 'not_found', 'Route not found.'));
  });

  app.use((error, req, res, _next) => {
    if (error.type === 'entity.too.large') {
      log('request body rejected', { status: 413, limit_bytes: maxRequestBytes, request_bytes: error.length || error.received });
      const detail = new AppError(413, 'request_too_large', `Request body exceeds the local proxy limit of ${maxRequestBytes} bytes. Configure MAX_REQUEST_BODY_BYTES to change it.`, 'request_too_large');
      return apiError(req, res, detail);
    }
    apiError(req, res, error);
  });

  return app;
}

module.exports = { createApp };
