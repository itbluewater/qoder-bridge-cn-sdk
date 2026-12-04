class AppError extends Error {
  constructor(status, code, message, type = 'server_error') {
    super(message);
    this.name = 'AppError';
    this.status = status;
    this.code = code;
    this.type = type;
  }
}

function openAiError(res, error) {
  const status = error.status || 500;
  const code = error.code || 'internal_error';
  const type = error.type || (status >= 500 ? 'server_error' : 'invalid_request_error');
  const message = error.publicMessage || error.message || 'Internal server error';

  return res.status(status).json({
    error: {
      message,
      type,
      code,
    },
  });
}

function anthropicError(res, error) {
  const status = error.status || 500;
  const type = error.type || (status >= 500 ? 'api_error' : 'invalid_request_error');
  const message = error.publicMessage || error.message || 'Internal server error';

  return res.status(status).json({
    type: 'error',
    error: {
      type,
      message,
    },
  });
}

function apiError(req, res, error) {
  // originalUrl keeps the API prefix when a guard is mounted at /v1.
  const url = String(req.originalUrl || req.url || req.path || '').split('?')[0];
  return (/^\/(?:v1\/){0,2}messages(?:\/count_tokens)?\/?$/i.test(url) ? anthropicError : openAiError)(res, error);
}

module.exports = {
  AppError,
  anthropicError,
  openAiError,
  apiError,
};
