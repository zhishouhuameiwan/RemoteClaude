'use strict';
const { test, mock } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const {
  createPluginInstaller,
  compareVersions,
  marketplaceVersion,
  powershellLines,
  defaultPowerShell,
  REGISTRY_PATH_SCRIPT,
  pathDirs,
  findOnPath,
  findDesktopCli,
  desktopCliRoots,
  lastLine,
  defaultRun,
  BUNDLE_PARTS,
  MARKETPLACE,
  PLUGIN_ID,
} = require('../plugininstall');

const REPO_PLUGIN = path.join(__dirname, '..', '..', 'claude-plugin');

function tmpDir() {
  return fs.mkdtempSync(path.join(os.tmpdir(), 'rc-plugin-'));
}

function writeJson(file, data) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, JSON.stringify(data, null, 2));
}

function readJson(file) {
  return JSON.parse(fs.readFileSync(file, 'utf8'));
}

function touch(file) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, '');
}

/** 和仓库里一样布局的插件市场目录，带一个不该拷走的 test 目录 */
function makeBundle(dir, version) {
  writeJson(path.join(dir, '.claude-plugin', 'marketplace.json'), {
    name: MARKETPLACE,
    plugins: [{ name: 'remoteclaude', source: './remoteclaude' }],
  });
  writeJson(path.join(dir, 'remoteclaude', '.claude-plugin', 'plugin.json'), { name: 'remoteclaude', version });
  writeJson(path.join(dir, 'remoteclaude', 'hooks', 'hooks.json'), { hooks: {} });
  touch(path.join(dir, 'remoteclaude', 'scripts', 'approval.js'));
  touch(path.join(dir, 'remoteclaude', 'test', 'approval.test.js'));
  return dir;
}

/** 照 Claude Code 的样子写记录：插件市场指向 market，装了 installed 版，启没启用 */
function writeRecords(configDir, { market, installed, enabled = true }) {
  if (market) {
    writeJson(path.join(configDir, 'plugins', 'known_marketplaces.json'), {
      [MARKETPLACE]: { source: { source: 'directory', path: market }, installLocation: market },
    });
  }
  if (installed) {
    writeJson(path.join(configDir, 'plugins', 'installed_plugins.json'), {
      version: 2,
      plugins: { [PLUGIN_ID]: [{ scope: 'user', installPath: 'x', version: installed }] },
    });
  }
  writeJson(path.join(configDir, 'settings.json'), installed ? { enabledPlugins: { [PLUGIN_ID]: enabled } } : {});
}

function readJsonOr(file, fallback) {
  try {
    return readJson(file);
  } catch {
    return fallback;
  }
}

/**
 * 假的 Claude Code 命令行：照真的（2.1.296 上试过）改 configDir 里的记录。
 *   marketplace add <目录>：同名的直接改指向；install：没装就装上插件市场里的版本，装过的只重新启用、版本不变；
 *   update：换成插件市场里的版本。fail[命令] 让那条命令失败；noop 时什么都不写（模拟"回了 0 但没装上"）。
 * reg 是注册表里 Path 的值（{ HKLM, HKCU }，PowerShell 读出来的、已经展开），没有就是空的
 */
function fakeClaude(configDir, { fail = {}, noop = false, reg = {}, timedOut = false, spawnError = null } = {}) {
  const calls = [];
  const known = path.join(configDir, 'plugins', 'known_marketplaces.json');
  const installedFile = path.join(configDir, 'plugins', 'installed_plugins.json');
  const settingsFile = path.join(configDir, 'settings.json');
  const ok = (stdout = '') => ({ code: 0, stdout, stderr: '', timedOut: false });

  async function plugin(args) {
    const cmd = args.slice(1, args[1] === 'marketplace' ? 3 : 2).join(' ');
    if (fail[cmd]) return { code: 1, stdout: '', stderr: fail[cmd], timedOut: false };
    if (noop) return ok();
    const markets = readJsonOr(known, {});
    const settings = readJsonOr(settingsFile, {});
    const installed = readJsonOr(installedFile, { version: 2, plugins: {} });
    if (cmd === 'marketplace add') {
      const dir = args[3];
      markets[MARKETPLACE] = { source: { source: 'directory', path: dir }, installLocation: dir };
      writeJson(known, markets);
      writeJson(settingsFile, { ...settings, extraKnownMarketplaces: { [MARKETPLACE]: { source: { source: 'directory', path: dir } } } });
      return ok('✔ Successfully added marketplace');
    }
    if (cmd === 'marketplace update') return markets[MARKETPLACE] ? ok() : { code: 1, stdout: '', stderr: '✘ not found', timedOut: false };
    const market = markets[MARKETPLACE];
    if (!market) return { code: 1, stdout: '', stderr: `✘ Failed: Marketplace "${MARKETPLACE}" not found`, timedOut: false };
    const version = await marketplaceVersion(market.installLocation);
    const entries = installed.plugins[PLUGIN_ID];
    if (cmd === 'install') {
      if (!entries) installed.plugins[PLUGIN_ID] = [{ scope: 'user', version }];
      writeJson(installedFile, installed);
      writeJson(settingsFile, { ...readJsonOr(settingsFile, {}), enabledPlugins: { [PLUGIN_ID]: true } });
      return ok();
    }
    if (cmd === 'update') {
      if (!entries) return { code: 1, stdout: '', stderr: '✘ Failed to update plugin: not installed', timedOut: false };
      installed.plugins[PLUGIN_ID] = [{ scope: 'user', version }];
      writeJson(installedFile, installed);
      return ok();
    }
    throw new Error('没想到的命令 ' + args.join(' '));
  }

  const run = async (file, args, o) => {
    if (/powershell\.exe$/i.test(file)) {
      // REGISTRY_PATH_SCRIPT：系统的、用户的 Path 各一行，没有的那个输出空行
      assert.deepEqual(args, ['-NoProfile', '-NonInteractive', '-Command', REGISTRY_PATH_SCRIPT]);
      return { code: 0, stdout: `${reg.HKLM || ''}\r\n${reg.HKCU || ''}\r\n`, stderr: '', timedOut: false };
    }
    calls.push({ file, args, o });
    if (spawnError) throw spawnError;
    if (timedOut) return { code: null, stdout: '', stderr: '', timedOut: true };
    return plugin(args);
  };
  return { run, calls };
}

/**
 * 一套临时环境：bundle 是随包的插件（bundled 版），bin 里放假的 node.exe、claude.exe（node、cli 为 false 时不放）
 */
function setup({ bundled = '1.0.12', node = true, cli = 'claude.exe', fake = {} } = {}) {
  const root = tmpDir();
  const bundleDir = makeBundle(path.join(root, 'bundle'), bundled);
  const bin = path.join(root, 'bin');
  fs.mkdirSync(bin);
  if (node) touch(path.join(bin, 'node.exe'));
  if (cli) touch(path.join(bin, cli));
  const configDir = path.join(root, 'config');
  const env = {
    PATH: bin,
    LOCALAPPDATA: path.join(root, 'local'),
    APPDATA: path.join(root, 'roaming'),
    SystemRoot: 'C:\\Windows',
    ComSpec: 'C:\\Windows\\System32\\cmd.exe',
  };
  const claude = fakeClaude(configDir, fake);
  const logs = [];
  const inst = createPluginInstaller({ platform: 'win32', bundleDir, env, configDir, run: claude.run, log: (m) => logs.push(m) });
  const commands = () => claude.calls.map((c) => c.args.slice(0, c.args[1] === 'marketplace' ? 3 : 2).join(' '));
  return { root, bundleDir, bin, configDir, env, inst, calls: claude.calls, commands, logs };
}

// ---------------------------------------------------------------- 小函数

test('compareVersions：按数字比，不是按字符串', () => {
  assert.ok(compareVersions('1.0.12', '1.0.9') > 0);
  assert.ok(compareVersions('1.0.9', '1.0.12') < 0);
  assert.equal(compareVersions('1.0', '1.0.0'), 0);
  assert.ok(compareVersions('2.0.0', '1.99.99') > 0);
});

test('powershellLines：按行、去掉空行；出错退出、运行不了都是空的', async () => {
  const reply = (r) => async () => r;
  assert.deepEqual(await powershellLines(reply({ code: 0, stdout: 'C:\\A;C:\\B\r\n\r\nC:\\C\r\n' }), 'ps', 'x', {}), ['C:\\A;C:\\B', 'C:\\C']);
  assert.deepEqual(await powershellLines(reply({ code: 1, stdout: 'x' }), 'ps', 'x', {}), []);
  const broken = async () => {
    throw new Error('spawn ENOENT');
  };
  assert.deepEqual(await powershellLines(broken, 'ps', 'x', {}), []);
});

test('powershellLines：真的 PowerShell 输出中文目录名不乱码，PATH 里中文目录下的 node.exe 找得到', async () => {
  const dir = path.join(tmpDir(), '中文目录', '张三', 'nodejs');
  touch(path.join(dir, 'node.exe'));
  // 和 REGISTRY_PATH_SCRIPT 一样先把输出设成 UTF-8，只是改读一个带中文的环境变量（不去改注册表）
  const script = REGISTRY_PATH_SCRIPT.split(';')[0] + '; $env:RC_T';
  const lines = await powershellLines(defaultRun, defaultPowerShell(), script, { ...process.env, RC_T: `C:\\Windows;${dir}` });
  assert.deepEqual(lines, [`C:\\Windows;${dir}`]);
  assert.equal(findOnPath(pathDirs(lines), ['node.exe']), path.join(dir, 'node.exe'));
});

test('pathDirs：拼起来、去掉引号和空的、不分大小写去重', () => {
  assert.deepEqual(pathDirs(['C:\\A;;"C:\\B"', 'c:\\a;C:\\C', undefined]), ['C:\\A', 'C:\\B', 'C:\\C']);
});

test('findOnPath：按目录顺序找，同一个目录里按名字的顺序', () => {
  const have = new Set([path.join('D2', 'claude.cmd'), path.join('D2', 'claude.exe'), path.join('D3', 'claude.exe')]);
  const exists = (f) => have.has(f);
  assert.equal(findOnPath(['D1', 'D2', 'D3'], ['claude.exe', 'claude.cmd'], exists), path.join('D2', 'claude.exe'));
  assert.equal(findOnPath(['D1'], ['claude.exe'], exists), null);
});

test('findDesktopCli：取版本号最大、里面真有 claude.exe 的，几个目录一起比', async () => {
  const root = tmpDir();
  const a = path.join(root, 'roaming');
  const b = path.join(root, 'store');
  touch(path.join(a, '2.1.9', 'h1', 'claude.exe'));
  touch(path.join(a, '2.1.30', 'h2', 'claude.exe'));
  fs.mkdirSync(path.join(a, '2.1.40', 'h3'), { recursive: true }); // 下到一半，没有 claude.exe
  touch(path.join(a, 'notes.txt'));
  touch(path.join(b, '2.1.31', 'h4', 'claude.exe'));
  assert.equal(await findDesktopCli([a, b, path.join(root, 'none')]), path.join(b, '2.1.31', 'h4', 'claude.exe'));
  assert.equal(await findDesktopCli([path.join(root, 'none')]), null);
});

test('lastLine：最后一行有字的', () => {
  assert.equal(lastLine('Installing…\n✘ Failed: x\n\n'), '✘ Failed: x');
  assert.equal(lastLine(''), '');
});

test('marketplaceVersion：仓库里的插件市场读得出 plugin.json 的版本', async () => {
  const manifest = readJson(path.join(REPO_PLUGIN, 'remoteclaude', '.claude-plugin', 'plugin.json'));
  assert.equal(await marketplaceVersion(REPO_PLUGIN), manifest.version);
  assert.equal(await marketplaceVersion(path.join(tmpDir(), 'none')), null);
});

test('BUNDLE_PARTS 在仓库的插件市场里都有，钩子用到的脚本都在 scripts 里', () => {
  for (const part of BUNDLE_PARTS) assert.ok(fs.statSync(path.join(REPO_PLUGIN, part)).isDirectory(), part);
  const hooks = JSON.stringify(readJson(path.join(REPO_PLUGIN, 'remoteclaude', 'hooks', 'hooks.json')));
  for (const [, script] of hooks.matchAll(/\$\{CLAUDE_PLUGIN_ROOT\}\/(scripts\/[\w.-]+)/g)) {
    assert.ok(fs.existsSync(path.join(REPO_PLUGIN, 'remoteclaude', script)), script);
  }
});

test('defaultRun：收集输出和退出码；带上给的环境变量', async () => {
  const r = await defaultRun(process.execPath, ['-e', 'process.stdout.write("好" + process.env.RC_T); process.stderr.write("坏"); process.exit(3)'], {
    timeoutMs: 10000,
    env: { ...process.env, RC_T: '1' },
  });
  assert.deepEqual(r, { code: 3, stdout: '好1', stderr: '坏', timedOut: false });
  await assert.rejects(defaultRun(path.join(tmpDir(), 'none.exe'), [], { timeoutMs: 1000 }));
});

/** pid 对应的进程还在不在 */
function alive(pid) {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

test('defaultRun：超时连子进程一起结束，结束了才返回（经 cmd.exe 运行时里面的进程也不留下）', async () => {
  const dir = tmpDir();
  const pidFile = path.join(dir, 'pid');
  const script = path.join(dir, 'sleep.js');
  fs.writeFileSync(script, `require('fs').writeFileSync(${JSON.stringify(pidFile)}, String(process.pid)); setTimeout(() => {}, 30000);`);
  const cmd = `""${process.execPath}" "${script}""`;
  const started = Date.now();
  const r = await defaultRun(process.env.ComSpec || 'cmd.exe', ['/d', '/s', '/c', cmd], { timeoutMs: 1500, verbatim: true });
  assert.equal(r.timedOut, true);
  assert.equal(r.code, null);
  assert.ok(Date.now() - started < 1500 + 5000);
  const pid = Number(fs.readFileSync(pidFile, 'utf8'));
  // 返回时 taskkill 已经结束了；系统收尾留一点余量
  for (let i = 0; i < 3 && alive(pid); i++) await new Promise((res) => setTimeout(res, 100));
  assert.equal(alive(pid), false, '里面的 node 还活着');
});

// ---------------------------------------------------------------- 状态

test('默认位置：插件拷到 %LOCALAPPDATA%\\RemoteClaude\\claude-plugin，配置目录跟着 CLAUDE_CONFIG_DIR', () => {
  const inst = createPluginInstaller({ platform: 'win32', bundleDir: 'x', env: { LOCALAPPDATA: 'C:\\L', CLAUDE_CONFIG_DIR: 'D:\\cfg' } });
  assert.equal(inst.stableDir, path.join('C:\\L', 'RemoteClaude', 'claude-plugin'));
  assert.equal(inst.configDir, 'D:\\cfg');
  assert.equal(createPluginInstaller({ platform: 'win32', bundleDir: 'x', env: {} }).configDir, path.join(os.homedir(), '.claude'));
});

test('状态：没装是 missing，带上随包的版本和找到的命令行', async () => {
  const { inst, bin } = setup();
  const s = await inst.state();
  assert.equal(s.state, 'missing');
  assert.equal(s.bundled, '1.0.12');
  assert.equal(s.available, '1.0.12');
  assert.equal(s.installed, null);
  assert.equal(s.from, null);
  assert.equal(s.cli, path.join(bin, 'claude.exe'));
  assert.equal(s.installing, false);
});

test('状态：装的是随包的版本是 current，旧版是 outdated，停用了是 disabled', async () => {
  const t = setup();
  makeBundle(t.inst.stableDir, '1.0.12'); // 上次拷出来的
  writeRecords(t.configDir, { market: t.inst.stableDir, installed: '1.0.12' });
  assert.equal((await t.inst.state()).state, 'current');
  writeRecords(t.configDir, { market: t.inst.stableDir, installed: '1.0.10' });
  assert.equal((await t.inst.state()).state, 'outdated');
  writeRecords(t.configDir, { market: t.inst.stableDir, installed: '1.0.12', enabled: false });
  assert.equal((await t.inst.state()).state, 'disabled');
  // 装的比随包的还新（比如从别的分支装的）：不提示换旧
  writeRecords(t.configDir, { market: t.inst.stableDir, installed: '1.0.13' });
  assert.equal((await t.inst.state()).state, 'current');
});

test('状态：没有 Node.js 是 no-node，装没装都一样（钩子跑不起来）', async () => {
  const t = setup({ node: false });
  assert.equal((await t.inst.state()).state, 'no-node');
  writeRecords(t.configDir, { market: t.inst.stableDir, installed: '1.0.12' });
  const s = await t.inst.state();
  assert.equal(s.state, 'no-node');
  assert.equal(s.installed, '1.0.12');
});

test('状态：被控端启动以后才装的 Node.js，注册表的 PATH 里有也算', async () => {
  const root = tmpDir();
  touch(path.join(root, 'nodejs', 'node.exe'));
  const t = setup({ node: false, fake: { reg: { HKLM: `C:\\Windows;${path.join(root, 'nodejs')}` } } });
  assert.equal((await t.inst.state()).state, 'missing');
});

test('状态：要装、要更新但找不到命令行是 no-cli；已经装好了就不管有没有命令行', async () => {
  const t = setup({ cli: false });
  assert.equal((await t.inst.state()).state, 'no-cli');
  writeRecords(t.configDir, { market: t.inst.stableDir, installed: '1.0.10' });
  assert.equal((await t.inst.state()).state, 'no-cli');
  makeBundle(t.inst.stableDir, '1.0.12');
  writeRecords(t.configDir, { market: t.inst.stableDir, installed: '1.0.12' });
  assert.equal((await t.inst.state()).state, 'current');
});

test('状态：拷出来的那份没了（%LOCALAPPDATA% 被清过）或者和随包的不一样是 damaged', async () => {
  const t = setup();
  writeRecords(t.configDir, { market: t.inst.stableDir, installed: '1.0.12' });
  assert.equal((await t.inst.state()).state, 'damaged');
  makeBundle(t.inst.stableDir, '1.0.11');
  assert.equal((await t.inst.state()).state, 'damaged');
  makeBundle(t.inst.stableDir, '1.0.12');
  assert.equal((await t.inst.state()).state, 'current');
});

test('状态：PATH 上没有 claude 时用桌面端自带的', async () => {
  const t = setup({ cli: false });
  const exe = path.join(t.env.APPDATA, 'Claude', 'claude-code', '2.1.330', '9424831ad51c', 'claude.exe');
  touch(exe);
  const s = await t.inst.state();
  assert.equal(s.state, 'missing');
  assert.equal(s.cli, exe);
});

test('desktopCliRoots：安装包版、Claude-Data 下每个 claude_*（别的不算）、老的商店版', async () => {
  const root = tmpDir();
  const env = { LOCALAPPDATA: path.join(root, 'local'), APPDATA: path.join(root, 'roaming') };
  const data = path.join(env.LOCALAPPDATA, 'Claude-Data');
  fs.mkdirSync(path.join(data, 'claude_pzs8sxrjxfjjc'), { recursive: true });
  fs.mkdirSync(path.join(data, 'other'), { recursive: true });
  assert.deepEqual(await desktopCliRoots(env), [
    path.join(env.APPDATA, 'Claude', 'claude-code'),
    path.join(data, 'claude_pzs8sxrjxfjjc', 'claude-code'),
    path.join(env.LOCALAPPDATA, 'Packages', 'Claude_pzs8sxrjxfjjc', 'LocalCache', 'Roaming', 'Claude', 'claude-code'),
  ]);
  // 没有 Claude-Data 时只有另两个
  assert.equal((await desktopCliRoots({ ...env, LOCALAPPDATA: path.join(root, 'none') })).length, 2);
});

test('状态：商店版桌面端的命令行在 %LOCALAPPDATA%\\Claude-Data\\claude_<包名>\\claude-code 下也找得到', async () => {
  const t = setup({ cli: false });
  // 被控端开着时才出现的（刚装上或者升级成商店版的 Claude）也找得到
  assert.equal((await t.inst.state()).state, 'no-cli');
  const exe = path.join(t.env.LOCALAPPDATA, 'Claude-Data', 'claude_pzs8sxrjxfjjc', 'claude-code', '2.1.335', 'b4d854cb6e07', 'claude.exe');
  touch(exe);
  const s = await t.inst.state();
  assert.equal(s.state, 'missing');
  assert.equal(s.cli, exe);
});

test('状态：插件市场指向别的目录（开发机指向仓库）时，from 是那个目录，有没有新版本和那里的比', async () => {
  const t = setup({ bundled: '1.0.12' });
  const repo = makeBundle(path.join(t.root, 'repo'), '1.0.14');
  writeRecords(t.configDir, { market: repo, installed: '1.0.12' });
  const s = await t.inst.state();
  assert.equal(s.from, repo);
  assert.equal(s.available, '1.0.14');
  assert.equal(s.state, 'outdated');
  // 那里读不到（比如盘没接上）：当成和装着的一样
  fs.rmSync(repo, { recursive: true });
  const s2 = await t.inst.state();
  assert.equal(s2.available, '1.0.12');
  assert.equal(s2.state, 'current');
});

test('状态：被控端里没有自带的插件是 no-bundle；记录写坏了是 unknown', async () => {
  const t = setup();
  fs.mkdirSync(t.configDir, { recursive: true });
  fs.writeFileSync(path.join(t.configDir, 'settings.json'), '{ "enabledPlugins": ');
  assert.equal((await t.inst.state()).state, 'unknown');
  assert.match(t.logs.join('\n'), /看不出/);
  const none = createPluginInstaller({ platform: 'win32', bundleDir: path.join(t.root, 'none'), env: t.env, configDir: t.configDir, run: async () => ({ code: 1 }) });
  assert.equal((await none.state()).state, 'no-bundle');
});

// ---------------------------------------------------------------- 安装、更新

test('安装：拷到固定位置（不带 test、旧文件清掉），注册插件市场，装上插件', async () => {
  const t = setup();
  touch(path.join(t.inst.stableDir, 'remoteclaude', 'scripts', 'old.js'));
  const r = await t.inst.install();
  assert.equal(r.result, 'ok', r.message);
  assert.equal(r.version, '1.0.12');
  assert.match(r.message, /新开的会话/);
  assert.deepEqual(t.commands(), ['plugin marketplace add', 'plugin install']);
  assert.deepEqual(t.calls[0].args, ['plugin', 'marketplace', 'add', t.inst.stableDir]);
  assert.deepEqual(t.calls[1].args, ['plugin', 'install', PLUGIN_ID]);
  assert.equal(t.calls[0].file, path.join(t.bin, 'claude.exe'));
  // 命令行和这里用同一份环境变量（CLAUDE_CONFIG_DIR 一致）
  assert.equal(t.calls[0].o.env, t.env);
  assert.ok(fs.existsSync(path.join(t.inst.stableDir, '.claude-plugin', 'marketplace.json')));
  assert.ok(fs.existsSync(path.join(t.inst.stableDir, 'remoteclaude', 'scripts', 'approval.js')));
  assert.ok(fs.existsSync(path.join(t.inst.stableDir, 'remoteclaude', 'hooks', 'hooks.json')));
  assert.ok(!fs.existsSync(path.join(t.inst.stableDir, 'remoteclaude', 'test')));
  assert.ok(!fs.existsSync(path.join(t.inst.stableDir, 'remoteclaude', 'scripts', 'old.js')));
  assert.ok(!fs.existsSync(t.inst.stableDir + '.new'));
  assert.ok(!fs.existsSync(t.inst.stableDir + '.old'));
  assert.equal((await t.inst.state()).state, 'current');
});

test('修复：拷出来的那份没了，重新拷一份，不用运行命令', async () => {
  const t = setup();
  writeRecords(t.configDir, { market: t.inst.stableDir, installed: '1.0.12' });
  const r = await t.inst.install();
  assert.equal(r.result, 'ok', r.message);
  assert.deepEqual(t.commands(), []);
  assert.equal(await marketplaceVersion(t.inst.stableDir), '1.0.12');
  assert.equal((await t.inst.state()).state, 'current');
});

test('更新：插件市场已经注册过，不再 add；装的是旧版就 plugin update', async () => {
  const t = setup({ bundled: '1.0.12' });
  writeRecords(t.configDir, { market: t.inst.stableDir, installed: '1.0.10' });
  makeBundle(t.inst.stableDir, '1.0.10'); // 上次拷出来的旧版
  const r = await t.inst.install();
  assert.equal(r.result, 'ok', r.message);
  assert.deepEqual(t.commands(), ['plugin update']);
  assert.equal((await marketplaceVersion(t.inst.stableDir)), '1.0.12');
  assert.equal((await t.inst.state()).state, 'current');
});

test('停用了：plugin install 重新启用，版本对了就不 update', async () => {
  const t = setup();
  writeRecords(t.configDir, { market: t.inst.stableDir, installed: '1.0.12', enabled: false });
  const r = await t.inst.install();
  assert.equal(r.result, 'ok', r.message);
  assert.deepEqual(t.commands(), ['plugin install']);
  assert.equal(readJson(path.join(t.configDir, 'settings.json')).enabledPlugins[PLUGIN_ID], true);
});

test('停用了又是旧版：先重新启用，再更新', async () => {
  const t = setup();
  writeRecords(t.configDir, { market: t.inst.stableDir, installed: '1.0.10', enabled: false });
  assert.equal((await t.inst.install()).result, 'ok');
  assert.deepEqual(t.commands(), ['plugin install', 'plugin update']);
});

test('插件市场指向别处：不改指向、不拷文件，marketplace update 刷新后从那里更新', async () => {
  const t = setup({ bundled: '1.0.12' });
  const repo = makeBundle(path.join(t.root, 'repo'), '1.0.14');
  writeRecords(t.configDir, { market: repo, installed: '1.0.10' });
  const r = await t.inst.install();
  assert.equal(r.result, 'ok', r.message);
  assert.equal(r.version, '1.0.14');
  assert.deepEqual(t.commands(), ['plugin marketplace update', 'plugin update']);
  assert.deepEqual(t.calls[0].args, ['plugin', 'marketplace', 'update', MARKETPLACE]);
  assert.equal(readJson(path.join(t.configDir, 'plugins', 'known_marketplaces.json'))[MARKETPLACE].source.path, repo);
  assert.ok(!fs.existsSync(t.inst.stableDir));
});

test('命令失败：说清楚是哪一步、退出码、命令行给的原因，不往下走', async () => {
  const t = setup({ fake: { fail: { install: 'Installing…\n✘ Failed to install plugin "remoteclaude@remoteclaude-local": disk full\n' } } });
  const r = await t.inst.install();
  assert.equal(r.result, 'failed');
  assert.equal(r.message, '安装插件失败（退出码 1）：✘ Failed to install plugin "remoteclaude@remoteclaude-local": disk full');
  assert.deepEqual(t.commands(), ['plugin marketplace add', 'plugin install']);
  assert.match(t.logs.join('\n'), /disk full/);
});

test('命令超时、启动不了：给人看得懂的原因', async () => {
  const slow = setup({ fake: { timedOut: true } });
  const r = await slow.inst.install();
  assert.equal(r.result, 'failed');
  assert.match(r.message, /^注册插件市场超时：120 秒还没结束$/);
  const broken = setup({ fake: { spawnError: Object.assign(new Error('spawn UNKNOWN'), { code: 'UNKNOWN' }) } });
  const r2 = await broken.inst.install();
  assert.equal(r2.result, 'failed');
  assert.match(r2.message, /启动不了 Claude Code 命令行 .*claude\.exe（spawn UNKNOWN）/);
});

test('命令都回了 0 但记录里没装上：算失败，不说装好了', async () => {
  const t = setup({ fake: { noop: true } });
  const r = await t.inst.install();
  assert.equal(r.result, 'failed');
  assert.equal(r.message, '命令都运行成功了，但 Claude Code 的记录里插件没装上，详情见被控端日志 host.log');
});

test('没有 Node.js、找不到命令行、被控端里没带插件：不动手，直接说原因', async () => {
  const noNode = setup({ node: false });
  const r1 = await noNode.inst.install();
  assert.equal(r1.result, 'no-node');
  assert.match(r1.message, /Node\.js/);
  const noCli = setup({ cli: false });
  const r2 = await noCli.inst.install();
  assert.equal(r2.result, 'no-cli');
  assert.match(r2.message, /找不到 Claude Code 命令行/);
  assert.equal(noNode.calls.length + noCli.calls.length, 0);
  assert.ok(!fs.existsSync(noCli.inst.stableDir));
});

test('拷文件失败：说清楚拷到哪失败了', async () => {
  const t = setup();
  fs.rmSync(path.join(t.bundleDir, 'remoteclaude', 'hooks'), { recursive: true });
  const r = await t.inst.install();
  assert.equal(r.result, 'failed');
  assert.match(r.message, /把插件拷到 .* 失败/);
  assert.equal(t.calls.length, 0);
});

/** 让 fs.promises.rename 在 fail(from, to) 为真时报错（比如杀毒软件占着文件），测完还原 */
function failRename(fail) {
  const real = fs.promises.rename;
  return mock.method(fs.promises, 'rename', (from, to) =>
    fail(from, to) ? Promise.reject(Object.assign(new Error(`EPERM rename ${path.basename(from)}`), { code: 'EPERM' })) : real(from, to),
  );
}

test('换新的那一步失败：把旧的挪回来，插件市场指着的目录还在', async () => {
  const t = setup({ bundled: '1.0.12' });
  writeRecords(t.configDir, { market: t.inst.stableDir, installed: '1.0.10' });
  makeBundle(t.inst.stableDir, '1.0.10');
  const m = failRename((from) => from.endsWith('.new'));
  try {
    const r = await t.inst.install();
    assert.equal(r.result, 'failed');
    assert.match(r.message, /把插件拷到 .* 失败：EPERM rename claude-plugin\.new$/);
  } finally {
    m.mock.restore();
  }
  assert.equal(await marketplaceVersion(t.inst.stableDir), '1.0.10');
  assert.ok(!fs.existsSync(t.inst.stableDir + '.old'));
  assert.deepEqual(t.commands(), []);
});

test('换新的失败、挪回旧的也失败：两个原因都说出来', async () => {
  const t = setup();
  writeRecords(t.configDir, { market: t.inst.stableDir, installed: '1.0.10' });
  makeBundle(t.inst.stableDir, '1.0.10');
  const m = failRename((from) => from.endsWith('.new') || from.endsWith('.old'));
  try {
    const r = await t.inst.install();
    assert.equal(r.result, 'failed');
    assert.match(r.message, /失败：EPERM rename claude-plugin\.new；把旧的从 .*claude-plugin\.old 挪回去也失败了：EPERM rename claude-plugin\.old$/);
  } finally {
    m.mock.restore();
  }
});

test('新的换上以后删不掉旧的：只记日志，照样装好', async () => {
  const t = setup({ bundled: '1.0.12' });
  writeRecords(t.configDir, { market: t.inst.stableDir, installed: '1.0.10' });
  makeBundle(t.inst.stableDir, '1.0.10');
  const old = t.inst.stableDir + '.old';
  const realRm = fs.promises.rm;
  const m = mock.method(fs.promises, 'rm', (dir, o) =>
    dir === old && fs.existsSync(old) ? Promise.reject(new Error('EBUSY 正在用')) : realRm(dir, o),
  );
  try {
    const r = await t.inst.install();
    assert.equal(r.result, 'ok', r.message);
  } finally {
    m.mock.restore();
  }
  assert.equal(await marketplaceVersion(t.inst.stableDir), '1.0.12');
  assert.match(t.logs.join('\n'), /删不掉换下来的旧插件 .*EBUSY 正在用/);
  // 下次安装开头会删掉
  assert.ok(fs.existsSync(old));
  assert.equal((await t.inst.install()).result, 'ok');
  assert.ok(!fs.existsSync(old));
});

test('npm 装的 claude.cmd：经 cmd.exe 运行，路径和参数都加引号', async () => {
  const t = setup({ cli: 'claude.cmd' });
  assert.equal((await t.inst.install()).result, 'failed'); // 假命令行不认 cmd.exe 的参数，这里只看怎么调的
  const c = t.calls[0];
  assert.equal(c.file, t.env.ComSpec);
  assert.deepEqual(c.args.slice(0, 3), ['/d', '/s', '/c']);
  assert.equal(c.args[3], `""${path.join(t.bin, 'claude.cmd')}" "plugin" "marketplace" "add" "${t.inst.stableDir}""`);
  assert.equal(c.o.verbatim, true);
});

test('正在装时再点：回 busy；状态只说正在装', async () => {
  const t = setup();
  const first = t.inst.install();
  assert.deepEqual(await t.inst.state(), { installing: true });
  assert.equal((await t.inst.install()).result, 'busy');
  assert.equal((await first).result, 'ok');
  assert.equal((await t.inst.state()).installing, false);
});

// ---------------------------------------------------------------- macOS（docs/12 第 5 节）

/** macOS 的一套临时环境：命令行、node 只放在登录 shell 的 PATH 里（从 Finder 打开的被控端自己的 PATH 里没有） */
function setupMac({ cliOnPath = true } = {}) {
  const root = tmpDir();
  const bundleDir = makeBundle(path.join(root, 'bundle'), '1.0.12');
  const bin = path.join(root, 'nvm', 'bin');
  fs.mkdirSync(bin, { recursive: true });
  touch(path.join(bin, 'node'));
  if (cliOnPath) touch(path.join(bin, 'claude'));
  const configDir = path.join(root, 'config');
  const claude = fakeClaude(configDir);
  const shells = [];
  const run = async (file, args, o) => {
    if (args[0] === '-ilc') {
      shells.push(file);
      return { code: 0, stdout: `Last login: today\n__RC_PATH__${bin}:/usr/bin\n`, stderr: '', timedOut: false };
    }
    return claude.run(file, args, o);
  };
  const desktopRoot = path.join(root, 'Claude', 'claude-code');
  const inst = createPluginInstaller({
    platform: 'darwin',
    bundleDir,
    env: { PATH: '/usr/bin:/bin:/usr/sbin:/sbin', SHELL: '/bin/zsh' },
    configDir,
    run,
    stableDir: path.join(root, 'stable'),
    desktopRoots: [desktopRoot],
    // 只认这套临时目录里的文件：开发机上 /usr/local/bin 这些常见目录里可能真装着 node、claude
    exists: (f) => f.startsWith(root) && fs.existsSync(f),
  });
  return { root, bin, desktopRoot, inst, shells, calls: claude.calls };
}

test('macOS：插件默认拷到 ~/Library/Application Support/RemoteClaude/claude-plugin', () => {
  const inst = createPluginInstaller({ platform: 'darwin', bundleDir: 'x', env: {} });
  assert.equal(inst.stableDir, path.join(os.homedir(), 'Library', 'Application Support', 'RemoteClaude', 'claude-plugin'));
});

// 假 shell 吐出的 PATH 是 `<临时目录>:/usr/bin`，按 macOS 的冒号拆开：Windows 上临时目录带盘符（C:\…）会被拆断，只在类 Unix 上跑
const NO_DRIVE_LETTER = process.platform === 'win32' && 'Windows 的临时目录带盘符，按冒号拆 PATH 会拆断';

test('macOS：node、claude 从登录 shell 的 PATH 里找到（只问一次 shell），装好插件', { skip: NO_DRIVE_LETTER }, async () => {
  const t = setupMac();
  const s = await t.inst.state();
  assert.equal(s.state, 'missing');
  assert.equal(s.node, path.join(t.bin, 'node'));
  assert.equal(s.cli, path.join(t.bin, 'claude'));
  const r = await t.inst.install();
  assert.equal(r.result, 'ok', r.message);
  assert.equal(t.shells.length, 1);
  assert.equal(t.shells[0], '/bin/zsh');
  assert.ok(t.calls.every((c) => c.file === path.join(t.bin, 'claude')));
});

test('macOS：PATH 上没有 claude 时用桌面端自带的（claude.app/Contents/MacOS/claude，取版本最大的）', async () => {
  const t = setupMac({ cliOnPath: false });
  const old = path.join(t.desktopRoot, '2.1.300', 'aaa', 'claude.app', 'Contents', 'MacOS', 'claude');
  const exe = path.join(t.desktopRoot, '2.1.331', '5864df22ce05', 'claude.app', 'Contents', 'MacOS', 'claude');
  touch(old);
  touch(exe);
  const s = await t.inst.state();
  assert.equal(s.cli, exe);
});

test('pathDirs：macOS 的 PATH 用冒号分', () => {
  assert.deepEqual(pathDirs(['/a:/b', '/b::/c'], ':'), ['/a', '/b', '/c']);
});
