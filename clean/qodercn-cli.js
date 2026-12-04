'use strict';
// CLI utilities are only for CN executable discovery and --list-models.
// Inference and client tools always use qodercn-sdk-bridge.js.
const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');
const childProcess = require('node:child_process');
const { AppError } = require('./errors');
const { redactString } = require('./redact');
const { parseCliModelList } = require('./models');
const MAX_OUTPUT_BYTES = 10 * 1024 * 1024;

function getCliBackend() {
  const installed = path.join(os.homedir(), '.qoder-cn', 'bin', 'qoderclicn', process.platform === 'win32' ? 'qoderclicn.exe' : 'qoderclicn');
  const command = process.env.CLI_COMMAND || process.env.QODERCN_CLI_PATH || (fs.existsSync(installed) ? installed : 'qoderclicn');
  return { name: 'cn', command: resolveCliCommand(command),
    bundlePackage: '@qodercn-ai/qoderclicn', bundlePath: path.join('bundle', 'qoderclicn.js'),
    homeDir: path.join(os.homedir(), '.qoderworkcn'), tokenEnvVar: 'QODERCN_PERSONAL_ACCESS_TOKEN' };
}

function getCliEnvironment() {
  const env = { ...process.env };
  for (const key of ['QODER_WORKING_DIR', 'QODER_SESSION_ID', 'QODER_SESSION_NAME', 'QODER_APPEND_SYSTEM_PROMPT', 'QODER_MCP_LAZY']) delete env[key];
  return env;
}

function buildSpawnCommand(command, args, backend) {
  if (process.platform === 'win32' && /\.(cmd|bat)$/i.test(command)) {
    const cfg = backend || getCliBackend();
    const bundle = path.join(
      path.dirname(command),
      'node_modules',
      cfg.bundlePackage,
      cfg.bundlePath
    );
    if (fs.existsSync(bundle)) {
      return {
        command: process.execPath,
        args: [bundle, ...args],
      };
    }
    return {
      command: process.env.ComSpec || 'cmd.exe',
      args: ['/d', '/s', '/c', command, ...args],
    };
  }
  return { command, args };
}

function hasPathSeparator(command) {
  return /[\\/]/.test(command);
}

function pathEnv(env = process.env) {
  const key = Object.keys(env).find((name) => name.toLowerCase() === 'path');
  return key ? env[key] || '' : '';
}

function executableExists(filePath) {
  try {
    return fs.statSync(filePath).isFile();
  } catch (_) {
    return false;
  }
}

function resolveCliCommand(command, env = process.env) {
  if (process.platform !== 'win32' || hasPathSeparator(command)) return command;

  const commandExt = path.extname(command);
  const defaultExts = ['.cmd', '.exe', '.bat', '.com'];
  const envExts = (env.PATHEXT || '')
    .split(';')
    .map((ext) => ext.trim().toLowerCase())
    .filter(Boolean);
  const candidateExts = commandExt
    ? ['']
    : [...defaultExts, ...envExts.filter((ext) => !defaultExts.includes(ext))];

  for (const dir of pathEnv(env).split(';').filter(Boolean)) {
    for (const ext of candidateExts) {
      const candidate = path.join(dir, command + ext);
      if (executableExists(candidate)) return candidate;
    }
  }

  return command;
}

function appendChunk(chunks, chunk, currentBytes) {
  const nextBytes = currentBytes + chunk.length;
  if (nextBytes > MAX_OUTPUT_BYTES) {
    throw new AppError(502, 'upstream_output_too_large', 'Qoder CN CLI output exceeded the limit.');
  }
  chunks.push(chunk);
  return nextBytes;
}

function listCliModels({ timeoutMs = 15000, rootDir = process.cwd() } = {}) {
  const backend = getCliBackend();
  const command = resolveCliCommand(process.env.CLI_COMMAND || process.env.QODERCN_CLI_PATH || backend.command);
  const spawnSpec = buildSpawnCommand(command, ['--list-models'], backend);
  const env = getCliEnvironment();

  return new Promise((resolve, reject) => {
    let stdoutBytes = 0;
    let stderrBytes = 0;
    const stdoutChunks = [];
    const stderrChunks = [];
    let settled = false;
    let timedOut = false;
    let forceSettleTimer = null;
    let exitFallbackTimer = null;

    const child = childProcess.spawn(spawnSpec.command, spawnSpec.args, {
      cwd: rootDir,
      env,
      windowsHide: true,
      stdio: ['ignore', 'pipe', 'pipe'],
    });

    const finish = (fn, value) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      clearTimeout(forceSettleTimer);
      clearTimeout(exitFallbackTimer);
      fn(value);
    };

    const timeoutError = () =>
      new AppError(504, 'upstream_timeout', `${backend.command} --list-models timed out.`);

    const timer = setTimeout(() => {
      timedOut = true;
      forceSettleTimer = setTimeout(() => {
        finish(reject, timeoutError());
      }, 3000);
      child.kill();
    }, timeoutMs);

    child.stdout.on('data', (chunk) => {
      try {
        stdoutBytes = appendChunk(stdoutChunks, chunk, stdoutBytes);
      } catch (error) {
        child.kill();
        finish(reject, error);
      }
    });

    child.stderr.on('data', (chunk) => {
      try {
        stderrBytes = appendChunk(stderrChunks, chunk, stderrBytes);
      } catch (error) {
        child.kill();
        finish(reject, error);
      }
    });

    child.on('error', (error) => {
      finish(
        reject,
        new AppError(
          500,
          'cli_spawn_failed',
          `Failed to start ${backend.command} --list-models: ${redactString(error.message)}`
        )
      );
    });

    const handleClose = (code) => {
      if (settled) return;
      if (timedOut) {
        finish(reject, timeoutError());
        return;
      }
      const stdout = Buffer.concat(stdoutChunks).toString('utf8');
      const stderr = Buffer.concat(stderrChunks).toString('utf8');
      if (code !== 0) {
        const detail = redactString(stderr || stdout).trim();
        const suffix = detail ? ` ${detail.slice(0, 240)}` : '';
        finish(reject, new AppError(502, 'model_list_failed', `${backend.command} --list-models failed.${suffix}`));
        return;
      }
      finish(resolve, parseCliModelList(stdout));
    };

    child.on('exit', (code) => {
      exitFallbackTimer = setTimeout(() => handleClose(code), 1500);
    });

    child.on('close', (code) => {
      clearTimeout(exitFallbackTimer);
      handleClose(code);
    });
  });
}

module.exports = { getCliBackend, getCliEnvironment, listCliModels };
