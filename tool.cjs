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
const defaultPort = 18964;
const machineId = crypto.createHash('sha256').update(os.hostname() + '\0' + os.homedir()).digest('hex');

function loadConfig(folder = root) {
  const file = path.join(folder, 'data', 'config.json');
  let config = fs.existsSync(file) ? JSON.parse(fs.readFileSync(file, 'utf8')) : {};
  const port = config.port ?? defaultPort;
  if (!Number.isInteger(port) || port < 1024 || port > 65535) {
    throw new Error('data/config.json 的 port 必须是 1024 至 65535 的整数。');
  }
  config.port = port;
  const changedMachine = config.machineId !== machineId;
  if (changedMachine || !config.apiKey) {
    config = { port, apiKey: crypto.randomBytes(32).toString('base64url'), machineId };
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
    probe.once('error', () => reject(new Error(`端口 ${config.port} 已被占用。请在 data/config.json 中选择另一个空闲端口。`)));
    probe.listen(config.port, '127.0.0.1', () => probe.close(resolve));
  });
  for (const file of [serverPath, cliPath]) if (!fs.existsSync(file)) throw new Error('缺少运行文件: ' + file);
  const receiptDir = path.join(dataPath, 'receipts');
  fs.mkdirSync(receiptDir, { recursive: true });
  const env = {...process.env, PORT: String(config.port), PROXY_API_KEY: config.apiKey, QODER_BRIDGE_BASH_RECEIPTS: receiptDir,
    CLI_COMMAND: cliPath,
    QODERCN_TIMEOUT_MS: '180000', QODERCN_REASONING_EFFORT: 'low',
    DYNAMIC_MODELS: '1'};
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

function configureProject(directory, enable) {
  if (!directory || !path.isAbsolute(directory) || !fs.statSync(directory).isDirectory()) {
    throw new Error('请输入已存在的项目文件夹的完整路径。');
  }
  const settingsDir = path.join(directory, '.claude');
  const file = path.join(settingsDir, 'settings.local.json');
  const original = fs.existsSync(file) ? fs.readFileSync(file, 'utf8') : undefined;
  const settings = JSON.parse((original ?? '{}').replace(/^\uFEFF/, ''));
  const object = value => value !== null && typeof value === 'object' && !Array.isArray(value);
  if (!object(settings) || (settings.hooks !== undefined && !object(settings.hooks))) throw new Error('已有 hooks 配置格式无效，请检查：' + file);
  const groups = settings.hooks?.PreToolUse ?? [];
  if (!Array.isArray(groups) || groups.some(g => !object(g) || !Array.isArray(g.hooks))) throw new Error('已有 PreToolUse 配置格式无效，请检查：' + file);
  const handler = { type: 'command', command: path.join(root, 'runtime', 'node.exe'),
    args: [path.join(root, 'clean', 'bash-receipts.cjs'), 'hook', '--portable'] };
  const owned = h => h?.type === handler.type && h.command === handler.command &&
    JSON.stringify(h.args) === JSON.stringify(handler.args);
  const present = groups.some(g => g.matcher === 'Bash' && g.hooks.some(owned));
  if (present === enable) { console.log(enable ? '此项目已启用本包的 Hook。' : '此项目没有本包的 Hook。'); return; }
  settings.hooks ??= {};
  settings.hooks.PreToolUse = enable ? [...groups, { matcher: 'Bash', hooks: [handler] }] :
    groups.flatMap(g => {
      if (g.matcher !== 'Bash' || !g.hooks.some(owned)) return [g];
      const hooks = g.hooks.filter(h => !owned(h));
      return hooks.length ? [{ ...g, hooks }] : [];
    });
  if (!settings.hooks.PreToolUse.length) delete settings.hooks.PreToolUse;
  if (!Object.keys(settings.hooks).length) delete settings.hooks;
  fs.mkdirSync(settingsDir, { recursive: true });
  const serialized = JSON.stringify(settings, null, 2) + '\n';
  if (original === undefined) fs.writeFileSync(file, serialized, { flag: 'wx', mode: 0o600 });
  else {
    const pending = file + '.' + crypto.randomUUID() + '.tmp';
    try {
      fs.writeFileSync(pending, serialized, { flag: 'wx', mode: 0o600 });
      if (fs.readFileSync(file, 'utf8') !== original) throw new Error('设置文件已变更，请重试。');
      fs.renameSync(pending, file);
    } finally { fs.rmSync(pending, { force: true }); }
  }
  console.log((enable ? '已启用' : '已移除') + '本包的 Bash Hook：' + file);
}

async function runCommand(command, project) {
  if (command === 'exit') return;
  if (['enable-hook','disable-hook'].includes(command)) return configureProject(project, command === 'enable-hook');
  if (!['start', 'config', 'login', 'stop', 'status'].includes(command)) throw new Error('支持命令: start / config / login / stop / status / enable-hook / disable-hook');
  const config = loadConfig();
  if (command === 'config') connection(config);
  if (command === 'start') { await start(config); connection(config); }
  if (command === 'stop') stop();
  if (command === 'status') console.log(managedPid() && await healthy(config.port) ? '代理正在运行。' : '此文件夹的代理没有运行。');
  if (command === 'login') {
    console.log('使用 Qoder 官方 CLI 登录你自己的账号；账号凭据保存在当前 Windows 用户目录。');
    const login = spawnSync(cliPath, ['login'], {cwd: root, stdio: 'inherit'});
    if (login.error) throw login.error;
    return login.status ?? 1;
  }
}

async function main() {
  const [command, project] = process.argv.slice(2);
  if (command) {
    process.exitCode = (await runCommand(command, project)) ?? 0;
    return;
  }

  const commands = ['exit', 'start', 'config', 'login', 'stop', 'status'];
  const menu = createInterface({ input: process.stdin, output: process.stdout, terminal: false, prompt: '请选择: ' });
  const showMenu = () => {
    console.log('\nQoderBridge（Windows x64）\n1. 启动代理\n2. 查看连接信息\n3. 登录 Qoder 中国版\n4. 停止代理\n5. 查看运行状态\n0. 退出');
    menu.prompt();
  };
  try {
    showMenu();
    for await (const line of menu) {
      const choice = line.trim();
      if (choice === '0') break;
      if (!/^[1-5]$/.test(choice)) {
        console.error('请输入 0 到 5。');
      } else {
        // The login subprocess may need the console while the menu waits.
        menu.pause();
        try {
          const exitCode = await runCommand(commands[Number(choice)]);
          if (exitCode) console.error('登录未完成，退出代码 ' + exitCode + '。');
        } catch (error) { console.error('错误: ' + error.message); }
      }
      showMenu();
    }
  } finally { menu.close(); }
}

module.exports = {loadConfig, machineId, managedPid};
if (require.main === module) main().catch((error) => {console.error('错误: ' + error.message); process.exitCode = 1;});
