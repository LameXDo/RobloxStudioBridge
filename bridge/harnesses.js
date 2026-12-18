'use strict';
// Finds the AI tools ("harnesses") on this computer and adds the RobloxStudioBridge MCP server to each one's own
// settings file, the way the tool itself would. Only our entry is touched; a backup is kept of every file changed.
// Supported: Claude Code, Claude Desktop, Codex, Cursor, Windsurf, VS Code (Copilot), Cline / Roo Code / Kilo Code
// (in any VS Code-style editor), Gemini CLI, Qwen Code, Antigravity, GitHub Copilot CLI, opencode, LM Studio, Kiro,
// Amazon Q, JetBrains Junie, Continue and Zed. Files with comments (JSONC) are never rewritten: the setup shows what to paste.
const fs = require('fs');
const os = require('os');
const path = require('path');

const NAME = 'RobloxStudioBridge';
const OLD_NAMES = ['claude-bridge'];
const OURS = [NAME, ...OLD_NAMES];

// Where things are. Everything can be overridden (tests use a temporary home).
function locations(env = {}) {
  const home = env.home || os.homedir();
  const appData = env.appData || (env.home ? path.join(home, 'AppData', 'Roaming') : process.env.APPDATA || path.join(home, 'AppData', 'Roaming'));
  const localAppData = env.localAppData || (env.home ? path.join(home, 'AppData', 'Local') : process.env.LOCALAPPDATA || path.join(home, 'AppData', 'Local'));
  return {
    home,
    appData,
    localAppData,
    claudeConfigDir: 'claudeConfigDir' in env ? env.claudeConfigDir : process.env.CLAUDE_CONFIG_DIR,
    codexHome: 'codexHome' in env ? env.codexHome : process.env.CODEX_HOME,
    xdgConfig: env.xdgConfig || (env.home ? path.join(home, '.config') : process.env.XDG_CONFIG_HOME || path.join(home, '.config')),
    pathDirs: env.pathDirs || String(process.env.PATH || '').split(path.delimiter).filter(Boolean),
  };
}

const exists = (p) => {
  try {
    return !!p && fs.existsSync(p);
  } catch {
    return false;
  }
};
const dirs = (p) => {
  try {
    return fs.readdirSync(p, { withFileTypes: true }).filter((d) => d.isDirectory()).map((d) => d.name);
  } catch {
    return [];
  }
};

function onPath(loc, name) {
  const exts = process.platform === 'win32' ? ['.exe', '.cmd', '.bat', '.ps1', ''] : [''];
  return loc.pathDirs.some((d) => exts.some((e) => exists(path.join(d, name + e))));
}

// VS Code-style editors that keep extension settings in <appData>/<editor>/User/globalStorage
const EDITORS = ['Code', 'Code - Insiders', 'Cursor', 'Windsurf', 'VSCodium', 'Trae', 'Kiro', 'Antigravity', 'Void'];
const EXTENSIONS = [
  { id: 'cline', name: 'Cline', ext: 'saoudrizwan.claude-dev', file: 'cline_mcp_settings.json', extra: { disabled: false } },
  { id: 'roo', name: 'Roo Code', ext: 'rooveterinaryinc.roo-cline', file: 'mcp_settings.json', extra: { disabled: false } },
  { id: 'kilo', name: 'Kilo Code', ext: 'kilocode.kilo-code', file: 'mcp_settings.json', extra: { disabled: false } },
];

// Claude Desktop keeps its settings in different places depending on how it was installed and how new it is.
function claudeDesktopFiles(loc) {
  const out = [];
  const dataRoot = path.join(loc.localAppData, 'Claude-Data'); // newer Windows app
  for (const d of dirs(dataRoot)) if (/^claude/i.test(d)) out.push(path.join(dataRoot, d, 'claude_desktop_config.json'));
  if (out.length) return out;
  const packages = path.join(loc.localAppData, 'Packages'); // Microsoft Store / MSIX app
  for (const d of dirs(packages)) {
    if (!/^Claude_/i.test(d)) continue;
    const roaming = path.join(packages, d, 'LocalCache', 'Roaming', 'Claude');
    if (exists(roaming)) out.push(path.join(roaming, 'claude_desktop_config.json'));
  }
  if (out.length) return out;
  const classic = path.join(loc.appData, 'Claude');
  let moved = false; // the app left a marker here when it moved its data to Claude-Data
  try {
    moved = fs.readdirSync(classic).some((f) => f.startsWith('.user-data-left'));
  } catch {}
  if (!moved && (exists(classic) || exists(path.join(loc.localAppData, 'AnthropicClaude')))) out.push(path.join(classic, 'claude_desktop_config.json'));
  return out;
}

// Each harness: how to find it, which file(s) to change and in which shape.
function harnesses(loc) {
  const h = loc.home;
  const list = [
    {
      id: 'claude-code',
      name: 'Claude Code',
      found: exists(loc.claudeConfigDir ? path.join(loc.claudeConfigDir, '.claude.json') : path.join(h, '.claude.json')) || exists(path.join(h, '.claude')) || onPath(loc, 'claude'),
      files: [loc.claudeConfigDir ? path.join(loc.claudeConfigDir, '.claude.json') : path.join(h, '.claude.json')],
      format: 'claude-code',
      after: 'start a new Claude Code session',
    },
    {
      id: 'claude-desktop',
      name: 'Claude Desktop',
      files: claudeDesktopFiles(loc),
      format: 'mcpServers',
      after: 'quit Claude completely (tray icon > Quit) and open it again',
    },
    {
      id: 'codex',
      name: 'Codex',
      found: exists(loc.codexHome || path.join(h, '.codex')) || onPath(loc, 'codex'),
      files: [path.join(loc.codexHome || path.join(h, '.codex'), 'config.toml')],
      format: 'codex',
      after: 'start a new Codex chat',
    },
    {
      id: 'cursor',
      name: 'Cursor',
      found: exists(path.join(h, '.cursor')) || exists(path.join(loc.appData, 'Cursor')) || exists(path.join(loc.localAppData, 'Programs', 'cursor')),
      files: [path.join(h, '.cursor', 'mcp.json')],
      format: 'mcpServers',
      after: 'restart Cursor',
    },
    {
      id: 'windsurf',
      name: 'Windsurf',
      found: exists(path.join(h, '.codeium', 'windsurf')) || exists(path.join(loc.appData, 'Windsurf')),
      files: [path.join(h, '.codeium', 'windsurf', 'mcp_config.json')],
      format: 'mcpServers',
      after: 'restart Windsurf (or press refresh in its MCP panel)',
    },
    {
      id: 'vscode',
      name: 'VS Code (GitHub Copilot)',
      found: exists(path.join(loc.appData, 'Code', 'User')),
      files: [path.join(loc.appData, 'Code', 'User', 'mcp.json')],
      format: 'vscode',
      after: 'reload VS Code (Developer: Reload Window)',
    },
    {
      id: 'vscode-insiders',
      name: 'VS Code Insiders',
      found: exists(path.join(loc.appData, 'Code - Insiders', 'User')),
      files: [path.join(loc.appData, 'Code - Insiders', 'User', 'mcp.json')],
      format: 'vscode',
      after: 'reload VS Code Insiders',
    },
    {
      id: 'gemini',
      name: 'Gemini CLI',
      found: exists(path.join(h, '.gemini', 'settings.json')) || onPath(loc, 'gemini'),
      files: [path.join(h, '.gemini', 'settings.json')],
      format: 'mcpServers',
      extra: { timeout: 300000 },
      after: 'start Gemini CLI again',
    },
    {
      id: 'qwen',
      name: 'Qwen Code',
      found: exists(path.join(h, '.qwen')) || onPath(loc, 'qwen'),
      files: [path.join(h, '.qwen', 'settings.json')],
      format: 'mcpServers',
      extra: { timeout: 300000 },
      after: 'start Qwen Code again',
    },
    {
      id: 'antigravity',
      name: 'Antigravity',
      found:
        exists(path.join(h, '.gemini', 'antigravity')) ||
        exists(path.join(h, '.gemini', 'config', 'mcp_config.json')) ||
        exists(path.join(loc.localAppData, 'Programs', 'Antigravity')) ||
        exists(path.join(loc.appData, 'Antigravity')) ||
        onPath(loc, 'agy'),
      files: [path.join(h, '.gemini', 'config', 'mcp_config.json'), ...(exists(path.join(h, '.gemini', 'antigravity', 'mcp_config.json')) ? [path.join(h, '.gemini', 'antigravity', 'mcp_config.json')] : [])],
      format: 'mcpServers',
      after: 'refresh Manage MCP Servers in Antigravity, or restart it',
    },
    {
      id: 'copilot-cli',
      name: 'GitHub Copilot CLI',
      found: exists(path.join(h, '.copilot')) || onPath(loc, 'copilot'),
      files: [path.join(h, '.copilot', 'mcp-config.json')],
      format: 'mcpServers',
      extra: { type: 'local', tools: ['*'] },
      after: 'start Copilot CLI again',
    },
    {
      id: 'opencode',
      name: 'opencode',
      found: exists(path.join(loc.xdgConfig, 'opencode')) || onPath(loc, 'opencode') || exists(path.join(loc.localAppData, 'Programs', 'ai.opencode.desktop')),
      files: [exists(path.join(loc.xdgConfig, 'opencode', 'opencode.jsonc')) && !exists(path.join(loc.xdgConfig, 'opencode', 'opencode.json')) ? path.join(loc.xdgConfig, 'opencode', 'opencode.jsonc') : path.join(loc.xdgConfig, 'opencode', 'opencode.json')],
      format: 'opencode',
      after: 'restart opencode',
    },
    {
      id: 'lmstudio',
      name: 'LM Studio',
      found: exists(path.join(h, '.lmstudio')),
      files: [path.join(h, '.lmstudio', 'mcp.json')],
      format: 'mcpServers',
      after: 'restart LM Studio',
    },
    {
      id: 'kiro',
      name: 'Kiro',
      found: exists(path.join(h, '.kiro')),
      files: [path.join(h, '.kiro', 'settings', 'mcp.json')],
      format: 'mcpServers',
      extra: { disabled: false },
      after: 'Kiro reloads it by itself (or restart Kiro)',
    },
    {
      id: 'amazonq',
      name: 'Amazon Q Developer',
      found: exists(path.join(h, '.aws', 'amazonq')),
      files: [path.join(h, '.aws', 'amazonq', 'mcp.json')],
      format: 'mcpServers',
      after: 'restart Amazon Q',
    },
    {
      id: 'junie',
      name: 'JetBrains Junie',
      found: exists(path.join(h, '.junie')),
      files: [path.join(h, '.junie', 'mcp', 'mcp.json')],
      format: 'mcpServers',
      after: 'restart your JetBrains IDE',
    },
    {
      id: 'continue',
      name: 'Continue',
      found: exists(path.join(h, '.continue')),
      files: [path.join(h, '.continue', 'mcpServers', `${NAME}.yaml`)],
      format: 'continue',
      after: 'reload Continue',
    },
    {
      id: 'zed',
      name: 'Zed',
      found: exists(path.join(loc.appData, 'Zed')) || exists(path.join(loc.xdgConfig, 'zed')),
      files: [exists(path.join(loc.appData, 'Zed')) ? path.join(loc.appData, 'Zed', 'settings.json') : path.join(loc.xdgConfig, 'zed', 'settings.json')],
      format: 'zed',
      after: 'Zed reloads its settings by itself',
    },
  ];
  for (const editor of EDITORS) {
    const storage = path.join(loc.appData, editor, 'User', 'globalStorage');
    for (const x of EXTENSIONS) {
      const dir = path.join(storage, x.ext);
      if (!exists(dir)) continue;
      list.push({
        id: `${x.id}${editor === 'Code' ? '' : `-${editor.toLowerCase().replace(/\W+/g, '-')}`}`,
        name: editor === 'Code' ? x.name : `${x.name} (in ${editor})`,
        found: true,
        files: [path.join(dir, 'settings', x.file)],
        format: 'mcpServers',
        extra: x.extra,
        after: `reload ${editor === 'Code' ? 'VS Code' : editor}`,
      });
    }
  }
  for (const x of list) if (x.found === undefined) x.found = x.files.length > 0;
  return list;
}

// ---- reading and writing ----
// Strips // and /* */ comments and trailing commas outside strings. Used only to tell JSONC apart from broken JSON.
function stripJsonc(text) {
  let out = '';
  for (let i = 0; i < text.length; i++) {
    const c = text[i];
    if (c === '"') {
      let j = i + 1;
      while (j < text.length && text[j] !== '"') j += text[j] === '\\' ? 2 : 1;
      out += text.slice(i, j + 1);
      i = j;
    } else if (c === '/' && text[i + 1] === '/') {
      while (i < text.length && text[i] !== '\n') i++;
      out += '\n';
    } else if (c === '/' && text[i + 1] === '*') {
      i += 2;
      while (i < text.length && !(text[i] === '*' && text[i + 1] === '/')) i++;
      i++;
    } else out += c;
  }
  return out.replace(/,(\s*[}\]])/g, '$1');
}

function readText(file) {
  try {
    return fs.readFileSync(file, 'utf8').replace(/^\uFEFF/, '');
  } catch (e) {
    if (e.code === 'ENOENT') return null;
    throw e;
  }
}

function writeSafely(file, text) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  if (fs.existsSync(file)) fs.copyFileSync(file, file + '.bak-robloxstudio-bridge');
  const tmp = file + '.tmp-robloxstudio-bridge';
  fs.writeFileSync(tmp, text);
  fs.renameSync(tmp, file);
}

const same = (a, b) => JSON.stringify(a) === JSON.stringify(b);

// Our entry in the shape each tool expects. User additions to an existing entry (env, auto-approve, disabled, ...) are kept.
function entryFor(format, server, existing, extra) {
  const base = existing && typeof existing === 'object' && !Array.isArray(existing) ? existing : {};
  switch (format) {
    case 'claude-code':
      return { ...base, type: 'stdio', command: server.command, args: server.args, env: base.env || {} };
    case 'vscode':
      return { ...base, type: 'stdio', command: server.command, args: server.args };
    case 'opencode':
      return { ...base, type: 'local', command: [server.command, ...server.args], enabled: base.enabled === false ? false : true };
    case 'zed':
      return { ...base, source: 'custom', command: server.command, args: server.args, env: base.env || {} };
    default: {
      const e = { ...base, ...(extra || {}), command: server.command, args: server.args };
      for (const k of Object.keys(extra || {})) if (k in base && k !== 'type') e[k] = base[k]; // the user's own choice wins
      return e;
    }
  }
}

const SECTION = { 'claude-code': 'mcpServers', mcpServers: 'mcpServers', vscode: 'servers', opencode: 'mcp', zed: 'context_servers' };

function snippet(format, server, extra) {
  const section = SECTION[format] || 'mcpServers';
  return JSON.stringify({ [section]: { [NAME]: entryFor(format, server, null, extra) } }, null, 2);
}

function applyJson(file, format, server, { remove, dryRun, extra }) {
  const text = readText(file);
  let cfg = {};
  if (text && text.trim()) {
    try {
      cfg = JSON.parse(text);
    } catch {
      let jsonc = false;
      try {
        JSON.parse(stripJsonc(text));
        jsonc = true;
      } catch {}
      return { status: 'manual', detail: jsonc ? 'this file has comments, so it was not rewritten' : 'this file is not valid JSON, so it was not changed', snippet: remove ? null : snippet(format, server, extra) };
    }
  }
  if (!cfg || typeof cfg !== 'object' || Array.isArray(cfg)) return { status: 'manual', detail: 'unexpected file layout', snippet: remove ? null : snippet(format, server, extra) };
  const section = SECTION[format] || 'mcpServers';
  const before = JSON.stringify(cfg);
  const had = cfg[section] && typeof cfg[section] === 'object' ? cfg[section][NAME] : undefined;
  const strip = (servers) => {
    if (servers && typeof servers === 'object') for (const n of OURS) delete servers[n];
  };
  if (remove) {
    strip(cfg[section]);
    if (format === 'claude-code') for (const p of Object.values(cfg.projects || {})) strip(p && p.mcpServers);
  } else {
    if (!cfg[section] || typeof cfg[section] !== 'object' || Array.isArray(cfg[section])) cfg[section] = {};
    const entry = entryFor(format, server, had, extra);
    for (const n of OLD_NAMES) delete cfg[section][n];
    if (format === 'claude-code') for (const p of Object.values(cfg.projects || {})) strip(p && p.mcpServers); // old per-folder entries
    cfg[section][NAME] = entry;
  }
  if (JSON.stringify(cfg) === before) return { status: remove ? 'absent' : 'already' };
  if (!dryRun) writeSafely(file, JSON.stringify(cfg, null, 2) + '\n');
  if (remove) return { status: 'removed' };
  return { status: had ? 'updated' : 'added' };
}

// ---- Codex (TOML) ----
// Rewrites only the keys we own in [mcp_servers.RobloxStudioBridge]; other keys there and sub-tables such as
// [mcp_servers.RobloxStudioBridge.env] stay as the user left them. Tables under old names are removed.
const HEADER = /^\s*\[\[?\s*([A-Za-z0-9_.\-"' ]+?)\s*\]\]?\s*(#.*)?$/;
const tableKey = (line) => {
  const m = HEADER.exec(line);
  return m ? m[1].replace(/["']/g, '').split('.').map((s) => s.trim()) : null;
};
const tomlString = (s) => (/['\r\n]/.test(s) ? JSON.stringify(s) : `'${s}'`);
const CODEX_KEYS = ['command', 'args', 'startup_timeout_sec', 'tool_timeout_sec'];

function codexLines(server) {
  return [
    `command = ${tomlString(server.command)}`,
    `args = [${server.args.map(tomlString).join(', ')}]`,
    'startup_timeout_sec = 30',
    // Codex stops waiting for a tool after 60 s by default; opening Figma (or Blender, or a big Roblox export) the first
    // time can take about a minute
    'tool_timeout_sec = 300',
  ];
}

function applyCodex(file, server, { remove, dryRun }) {
  const text = readText(file) || '';
  const eol = text.includes('\r\n') ? '\r\n' : '\n';
  const lines = text ? text.split(/\r?\n/) : [];
  const out = [];
  let mode = 'keep'; // keep | drop | ours
  let oursAt = -1;
  let found = false;
  let skippingArray = false;
  for (const line of lines) {
    const key = tableKey(line);
    if (key) {
      skippingArray = false;
      if (key[0] === 'mcp_servers' && OLD_NAMES.includes(key[1])) mode = 'drop';
      else if (key[0] === 'mcp_servers' && key[1] === NAME && key.length === 2) {
        mode = remove ? 'drop' : 'ours';
        found = true;
        if (!remove) {
          out.push(line);
          oursAt = out.length;
        }
        continue;
      } else if (key[0] === 'mcp_servers' && key[1] === NAME && remove) mode = 'drop';
      else mode = 'keep';
    }
    if (mode === 'drop') continue;
    if (mode === 'ours') {
      if (skippingArray) {
        if (line.includes(']')) skippingArray = false;
        continue;
      }
      const k = /^\s*([A-Za-z0-9_\-]+)\s*=/.exec(line);
      if (k && CODEX_KEYS.includes(k[1])) {
        if (/=\s*\[/.test(line) && !line.includes(']')) skippingArray = true;
        continue;
      }
    }
    out.push(line);
  }
  if (!remove) {
    if (found) out.splice(oursAt, 0, ...codexLines(server));
    else {
      while (out.length && out[out.length - 1].trim() === '') out.pop();
      out.push('', `[mcp_servers.${NAME}]`, ...codexLines(server));
    }
  }
  while (out.length && out[out.length - 1].trim() === '') out.pop();
  while (out.length && out[0].trim() === '') out.shift();
  const next = out.length ? out.join(eol) + eol : '';
  if (next === text) return { status: remove ? 'absent' : 'already' };
  if (remove && !found && next.replace(/\s/g, '') === text.replace(/\s/g, '')) return { status: 'absent' };
  if (!dryRun) writeSafely(file, next);
  return { status: remove ? 'removed' : found ? 'updated' : 'added' };
}

// ---- Continue: a YAML file of its own in ~/.continue/mcpServers ----
function applyContinue(file, server, { remove, dryRun }) {
  const text = readText(file);
  if (remove) {
    if (text === null) return { status: 'absent' };
    if (!dryRun) fs.unlinkSync(file);
    return { status: 'removed' };
  }
  const q = (s) => JSON.stringify(s); // a YAML double-quoted string
  const next = [
    `name: ${NAME}`,
    'version: 1.0.0',
    'schema: v1',
    'mcpServers:',
    `  - name: ${NAME}`,
    '    type: stdio',
    `    command: ${q(server.command)}`,
    '    args:',
    ...server.args.map((a) => `      - ${q(a)}`),
    '',
  ].join('\n');
  if (text === next) return { status: 'already' };
  if (!dryRun) writeSafely(file, next);
  return { status: text === null ? 'added' : 'updated' };
}

// The server every tool starts: this Node.js and this install's mcp-server.js (absolute paths, so it works from any app).
function defaultServer() {
  return { command: process.execPath, args: [path.join(__dirname, 'mcp-server.js')] };
}

// Adds (or with remove: takes out) the MCP server in every AI tool found. Returns one result per tool and file.
// options: server { command, args }, remove, dryRun, env (see locations), only (array of ids)
function register({ server = defaultServer(), remove = false, dryRun = false, env, only } = {}) {
  const loc = locations(env);
  const results = [];
  for (const h of harnesses(loc)) {
    if (only && !only.includes(h.id)) continue;
    if (!h.found) {
      results.push({ id: h.id, name: h.name, found: false, status: 'not-found' });
      continue;
    }
    for (const file of h.files) {
      let r;
      try {
        if (h.format === 'codex') r = applyCodex(file, server, { remove, dryRun });
        else if (h.format === 'continue') r = applyContinue(file, server, { remove, dryRun });
        else r = applyJson(file, h.format, server, { remove, dryRun, extra: h.extra });
      } catch (e) {
        r = { status: 'error', detail: e.message, code: e.code };
      }
      results.push({ id: h.id, name: h.name, found: true, file, after: h.after, ...r });
    }
  }
  return results;
}

module.exports = { NAME, OLD_NAMES, register, harnesses, locations, defaultServer, stripJsonc, snippet };
