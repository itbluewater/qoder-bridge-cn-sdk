'use strict';
const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');
const crypto = require('node:crypto');
const { spawn, spawnSync, execFileSync } = require('node:child_process');
const { createInterface } = require('node:readline/promises');

const root = __dirname;
const serverPath = path.join(root, 'clean', 'server.js');
const cliPath = path.join(root, 'runtime', 'qoderclicn.exe');
const dataPath = path.join(root, 'data');
const processFile = path.join(dataPath, 'process.json');
const machineId = crypto.createHash('sha256').update(os.hostname() + '\0' + os.homedir()).digest('hex');

function loadConfig(folder = root) {
  const file = path.join(folder, 'data', 'config.json');
  let config = fs.existsSync(file) ? JSON.parse(fs.readFileSync(file, 'utf8')) : {};
  if (!Number.isInteger(config.port ?? 18963) || (config.port ?? 18963) < 1024 || (config.port ?? 18963) > 65535) {
    throw new Error('data/config.json 的 port 必须是 1024 至 65535 的整数。');
  }
  config.port ??= 18963;
  const changedMachine = config.machineId !== machineId;
  if (changedMachine || !config.apiKey) {
    config = { port: config.port ?? 18963, apiKey: crypto.randomBytes(32).toString('base64url'), machineId };
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, JSON.stringify(config, null, 2) + '\n', {mode: 0o600});
  }
  if (typeof config.apiKey !== 'string' || !/^[A-Za-z0-9_-]{32,}$/.test(config.apiKey)) {
    throw new Error('data/config.json 的 apiKey 无效；请使用至少 32 位的字母、数字、下划线或连字符。');
  }
  return config;
}

function connection(config) {
  console.log('\n请求地址: http://127.0.0.1:' + config.port);
  console.log('OpenAI Base URL: http://127.0.0.1:' + config.port + '/v1');
  console.log('API Key: ' + config.apiKey);
  console.log('协议: Anthropic Messages / OpenAI Chat Completions');
  console.log('所有模型统一使用原生 MCP 工具桥接。');
  console.log('配置文件: ' + path.join(dataPath, 'config.json'));
}

async function healthy(port) {
  try {
    const result = await fetch('http://127.0.0.1:' + port + '/health', {signal: AbortSignal.timeout(1200)});
    return result.ok && (await result.json()).ok === true;
  } catch { return false; }
}

function managedPid() {
  if (!fs.existsSync(processFile)) return null;
  const record = JSON.parse(fs.readFileSync(processFile, 'utf8'));
  if (!Number.isSafeInteger(record.pid) || record.pid <= 0 || record.serverPath !== serverPath) return null;
  // Check the executable's command line before stopping: a stale PID may belong to another app.
  const command = `[Console]::OutputEncoding = [System.Text.UTF8Encoding]::new($false); Get-CimInstance Win32_Process -Filter 'ProcessId = ${record.pid}' | Select-Object -ExpandProperty CommandLine`;
  const line = execFileSync('powershell.exe', ['-NoProfile', '-Command', command], {encoding: 'utf8', windowsHide: true}).trim();
  return line.toLowerCase().includes(serverPath.toLowerCase()) ? record.pid : null;
}

async function start(config) {
  if (managedPid() && await healthy(config.port)) {
    console.log('本文件夹的代理已在运行。');
    return;
  }
  const net = require('node:net');
  await new Promise((resolve, reject) => {
    const probe = net.createServer();
    probe.once('error', () => reject(new Error(`端口 ${config.port} 已被占用。请先停止旧代理，或修改 data/config.json 的 port。`)));
    probe.listen(config.port, '127.0.0.1', () => probe.close(resolve));
  });
  for (const file of [serverPath, cliPath]) if (!fs.existsSync(file)) throw new Error('缺少运行文件: ' + file);
  const env = {...process.env, PORT: String(config.port), PROXY_API_KEY: config.apiKey,
    CLI_COMMAND: cliPath, CLI_BACKEND: 'cn', CLI_USE_SAVED_LOGIN: '1',
    QODERCN_TIMEOUT_MS: '180000', QODERCN_REASONING_EFFORT: 'low',
    QODERCN_CLI_TOOLS: '', SERVER_TOOL_EXECUTION: '', DYNAMIC_MODELS: '1'};
  const output = fs.openSync(path.join(dataPath, 'proxy.log'), 'a');
  const error = fs.openSync(path.join(dataPath, 'error.log'), 'a');
  const child = spawn(process.execPath, [serverPath], {cwd: root, env, detached: true,
    windowsHide: true, stdio: ['ignore', output, error]});
  child.unref();
  fs.closeSync(output);
  fs.closeSync(error);
  fs.writeFileSync(processFile, JSON.stringify({pid: child.pid, serverPath}));
  for (let attempt = 0; attempt < 30; attempt++) {
    if (await healthy(config.port)) {
      console.log('代理已后台启动，关闭此窗口也会继续运行。');
      return;
    }
    await new Promise((resolve) => setTimeout(resolve, 200));
  }
  throw new Error('代理未能启动，请查看 data/error.log 和 data/proxy.log。');
}

function stop() {
  const pid = managedPid();
  if (!pid) {
    console.log('此文件夹没有正在运行的代理。');
    return;
  }
  const killed = spawnSync('taskkill.exe', ['/PID', String(pid), '/T', '/F'], {stdio: 'ignore', windowsHide: true});
  // A child may exit while taskkill walks the tree; verify the managed process itself.
  if (killed.error) throw killed.error;
  if (killed.status !== 0 && managedPid()) throw new Error('代理仍在运行，未能停止。');
  fs.rmSync(processFile, {force: true});
  console.log('代理及其请求进程已停止。');
}

async function main() {
  let command = process.argv[2];
  if (!command) {
    const menu = createInterface({input: process.stdin, output: process.stdout});
    try {
      console.log('Qoder 本地代理（Windows x64 便携版）\n1. 启动代理\n2. 查看连接信息\n3. 登录 Qoder 中国版\n4. 停止代理\n5. 查看运行状态\n0. 退出');
      command = {'1':'start','2':'config','3':'login','4':'stop','5':'status','0':'exit'}[(await menu.question('请选择: ')).trim()];
    } finally { menu.close(); }
  }
  if (command === 'exit') return;
  if (!['start', 'config', 'login', 'stop', 'status'].includes(command)) throw new Error('支持命令: start / config / login / stop / status');
  const config = loadConfig();
  if (command === 'config') connection(config);
  if (command === 'start') { await start(config); connection(config); }
  if (command === 'stop') stop();
  if (command === 'status') console.log(managedPid() && await healthy(config.port) ? '代理正在运行。' : '此文件夹的代理没有运行。');
  if (command === 'login') {
    console.log('使用 Qoder 官方 CLI 登录你自己的账号；账号凭据保存在当前 Windows 用户目录。');
    const login = spawnSync(cliPath, ['login'], {cwd: root, stdio: 'inherit'});
    if (login.error) throw login.error;
    process.exitCode = login.status ?? 1;
  }
}

module.exports = {loadConfig, machineId, managedPid};
if (require.main === module) main().catch((error) => {console.error('错误: ' + error.message); process.exitCode = 1;});
