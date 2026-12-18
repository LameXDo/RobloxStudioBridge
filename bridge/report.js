'use strict';
// Problem reports. When something goes wrong (setup, a tool, the hub), the details are logged with personal data removed
// (user name, home folder, e-mail addresses, tokens), and a report can be made that the user sends to the developer:
// pasted into a GitHub issue, or into their AI (Claude Code, Codex, ...) to get the bridge fixed.
const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawnSync } = require('child_process');
const { HOME_DIR } = require('./config');

const REPORTS_DIR = path.join(HOME_DIR, 'reports');
const ERRORS_LOG = path.join(REPORTS_DIR, 'errors.jsonl');
const DEFAULT_REPO = 'https://github.com/LameXDo/RobloxStudioBridge';

function packageInfo() {
  try {
    return JSON.parse(fs.readFileSync(path.join(__dirname, '..', 'package.json'), 'utf8'));
  } catch {
    return {};
  }
}

function repoUrl() {
  const p = packageInfo();
  const url = (p.bugs && p.bugs.url) || (p.repository && (p.repository.url || p.repository)) || DEFAULT_REPO;
  return String(url)
    .replace(/^git\+/, '')
    .replace(/\.git$/, '')
    .replace(/\/issues\/?$/, '');
}

function version() {
  try {
    return require('./bridge').VERSION;
  } catch {
    return packageInfo().version || '?';
  }
}

const escapeRe = (s) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

// Removes what could identify the user or unlock their accounts. Used on everything that goes into a report.
function scrub(text) {
  let s = String(text == null ? '' : text);
  const home = os.homedir();
  if (home && home.length > 3) {
    for (const v of new Set([home, home.replace(/\\/g, '/'), home.replace(/\\/g, '\\\\')])) s = s.replace(new RegExp(escapeRe(v), 'gi'), '~');
  }
  s = s
    .replace(/_\|WARNING:-DO-NOT-SHARE-THIS[^\s"']*/g, '[roblox cookie hidden]')
    .replace(/\bfigd_[A-Za-z0-9_-]{10,}/g, '[figma token hidden]')
    .replace(/\b(?:gh[pousr]_[A-Za-z0-9]{20,}|github_pat_[A-Za-z0-9_]{20,})/g, '[github token hidden]')
    .replace(/\bsk-[A-Za-z0-9_-]{16,}/g, '[key hidden]')
    .replace(/\b(Bearer|Basic)\s+[A-Za-z0-9._~+/=-]{12,}/g, '$1 [hidden]')
    .replace(/X-Figma-Token:\s*\S+/gi, 'X-Figma-Token: [hidden]')
    .replace(/("?\b(?:token|password|passwd|secret|api[_-]?key|access[_-]?token|authorization|cookie)\b"?\s*[:=]\s*)("[^"]*"|'[^']*'|[^\s,;}]+)/gi, '$1"[hidden]"')
    .replace(/[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}/g, '[email hidden]')
    .replace(/\broblox-client-[^\s:,;)\]"']+/g, 'roblox-client-<player>'); // playtest agents are named after the Roblox account
  let user = '';
  try {
    user = os.userInfo().username;
  } catch {}
  if (user && user.length >= 3) s = s.replace(new RegExp(`(^|[^A-Za-z0-9])${escapeRe(user)}(?![A-Za-z0-9])`, 'gi'), '$1<user>');
  return s;
}

// ---- the error log (one JSON object per line) ----
function recordError({ source, where, message, stack, detail } = {}) {
  const entry = {
    at: new Date().toISOString(),
    version: version(),
    source: source || 'bridge',
    where: where || undefined,
    message: scrub(message).slice(0, 2000),
    stack: stack ? scrub(stack).split('\n').slice(0, 15).join('\n') : undefined,
    detail: detail ? scrub(typeof detail === 'string' ? detail : JSON.stringify(detail)).slice(0, 2000) : undefined,
  };
  try {
    fs.mkdirSync(REPORTS_DIR, { recursive: true });
    try {
      if (fs.statSync(ERRORS_LOG).size > 1024 * 1024) fs.renameSync(ERRORS_LOG, ERRORS_LOG + '.old');
    } catch {}
    fs.appendFileSync(ERRORS_LOG, JSON.stringify(entry) + '\n');
  } catch {}
  return entry;
}

function recentErrors({ limit = 20, sinceMs = 0 } = {}) {
  let text = '';
  try {
    text = fs.readFileSync(ERRORS_LOG, 'utf8');
  } catch {
    return [];
  }
  const since = sinceMs ? Date.now() - sinceMs : 0;
  const out = [];
  for (const line of text.split(/\r?\n/)) {
    if (!line.trim()) continue;
    try {
      const e = JSON.parse(line);
      if (!since || Date.parse(e.at) >= since) out.push(e);
    } catch {}
  }
  return out.slice(-limit);
}

// ---- logs ----
function tail(file, lines) {
  try {
    const fd = fs.openSync(file, 'r');
    try {
      const size = fs.fstatSync(fd).size;
      const len = Math.min(size, 256 * 1024);
      const buf = Buffer.alloc(len);
      fs.readSync(fd, buf, 0, len, size - len);
      return buf.toString('utf8').trimEnd().split(/\r?\n/).slice(-lines);
    } finally {
      fs.closeSync(fd);
    }
  } catch {
    return null;
  }
}

// What the Roblox Studio plugin printed in the latest Studio session (Studio writes plugin output to its log files).
function studioPluginLines(lines = 30) {
  const dir = path.join(process.env.LOCALAPPDATA || path.join(os.homedir(), 'AppData', 'Local'), 'Roblox', 'logs');
  let files = [];
  try {
    files = fs
      .readdirSync(dir)
      .filter((f) => /Studio/i.test(f) && f.endsWith('.log'))
      .map((f) => ({ f: path.join(dir, f), t: fs.statSync(path.join(dir, f)).mtimeMs }))
      .sort((a, b) => b.t - a.t);
  } catch {
    return null;
  }
  for (const { f } of files.slice(0, 3)) {
    const all = tail(f, 20000) || [];
    const ours = all.filter((l) => /Roblox Studio Bridge|RobloxStudioBridge/i.test(l));
    if (ours.length) return ours.slice(-lines).map((l) => l.replace(/^[\d\-T:.Z,]+\s*/, ''));
  }
  return null;
}

function environment() {
  let win = `${os.type()} ${os.release()}`;
  try {
    win = `${os.version()} (${os.release()})`;
  } catch {}
  return [
    `- Roblox Studio Bridge: ${version()}`,
    `- When: ${new Date().toISOString()}`,
    `- System: ${win}, ${process.env.PROCESSOR_ARCHITEW6432 || process.env.PROCESSOR_ARCHITECTURE || os.arch()}`,
    `- Node.js: ${process.version} (${scrub(process.execPath)})`,
    `- Install folder: ${scrub(HOME_DIR)}`,
  ].join('\n');
}

const fence = (lines) => '```\n' + lines.join('\n').replace(/```/g, "'''") + '\n```';

// title: one line. problem: what went wrong (text or Error). checks: [{ title, status, detail }] (setup or doctor).
function buildReport({ title = 'Roblox Studio Bridge problem', problem, checks, sections = [] } = {}) {
  const parts = [`# ${scrub(title)}`, '', environment(), ''];
  if (problem) {
    const err = problem instanceof Error ? problem : null;
    parts.push('## What went wrong', '', scrub(err ? err.message : problem), '');
    if (err && err.stack) parts.push(fence(scrub(err.stack).split('\n').slice(0, 15)), '');
  }
  if (checks && checks.length) {
    parts.push('## Checks', '', '| | Part | Result |', '|-|-|-|');
    for (const c of checks) parts.push(`| ${MARK[c.status] || c.status} | ${scrub(c.title)} | ${scrub(c.detail || '').replace(/\|/g, '/').replace(/\r?\n/g, ' ')} |`);
    parts.push('');
  }
  for (const s of sections) parts.push(`## ${s.heading}`, '', scrub(s.body), '');
  const errs = recentErrors({ limit: 15, sinceMs: 7 * 24 * 3600 * 1000 });
  if (errs.length) {
    parts.push('## Recent errors (last 7 days)', '');
    for (const e of errs) parts.push(`- ${e.at} [${e.source}${e.where ? ` ${e.where}` : ''}] ${e.message.replace(/\r?\n/g, ' ').slice(0, 400)}`);
    const withStack = errs.filter((e) => e.stack).slice(-2);
    for (const e of withStack) parts.push('', fence(e.stack.split('\n')));
    parts.push('');
  }
  const logs = [
    ['Bridge log', tail(path.join(HOME_DIR, 'bridge.log'), 60)],
    ['Background Blender log', tail(path.join(HOME_DIR, 'blender-background.log'), 25)],
    ['Roblox Studio plugin output', studioPluginLines(25)],
  ];
  for (const [label, lines] of logs) if (lines && lines.length) parts.push(`## ${label} (latest lines)`, '', fence(lines.map(scrub)), '');
  return parts.join('\n');
}

const MARK = { ok: 'ok', done: 'ok (changed)', warn: 'warning', fail: 'FAILED', skip: 'skipped', todo: 'needs the user', info: 'info' };

function saveReport(text, prefix = 'report') {
  fs.mkdirSync(REPORTS_DIR, { recursive: true });
  const stamp = new Date().toISOString().replace(/[-:]/g, '').replace('T', '-').slice(0, 15);
  const file = path.join(REPORTS_DIR, `${prefix}-${stamp}.md`);
  fs.writeFileSync(file, text);
  try {
    const old = fs
      .readdirSync(REPORTS_DIR)
      .filter((f) => f.endsWith('.md'))
      .map((f) => ({ f, t: fs.statSync(path.join(REPORTS_DIR, f)).mtimeMs }))
      .sort((a, b) => b.t - a.t)
      .slice(30);
    for (const o of old) fs.unlinkSync(path.join(REPORTS_DIR, o.f));
  } catch {}
  return file;
}

function copyToClipboard(text) {
  if (process.platform !== 'win32') return false;
  const tmp = path.join(os.tmpdir(), `rsb-clip-${process.pid}-${Date.now()}.txt`);
  try {
    fs.writeFileSync(tmp, text, 'utf8');
    const r = spawnSync('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', 'Set-Clipboard -Value (Get-Content -Raw -Encoding UTF8 -LiteralPath $env:RSB_CLIP)'], {
      env: { ...process.env, RSB_CLIP: tmp },
      windowsHide: true,
      timeout: 20000,
    });
    return r.status === 0;
  } catch {
    return false;
  } finally {
    try {
      fs.unlinkSync(tmp);
    } catch {}
  }
}

// The issue page with only a short title filled in (the report itself is pasted from the clipboard, never put in the link).
function issueLink(title) {
  const t = scrub(title || 'Problem report').replace(/\s+/g, ' ').slice(0, 100);
  return `${repoUrl()}/issues/new?labels=bug&title=${encodeURIComponent(t)}`;
}

function howToReport(file, copied) {
  return [
    `A problem report was saved to ${file}`,
    '(your user name, Roblox player name, e-mail addresses and tokens are taken out; look it over before you send it).' + (copied ? ' It is also copied to your clipboard.' : ''),
    'To get it fixed, send it to the developer:',
    `  - open ${repoUrl()}/issues/new and paste it, or`,
    '  - paste it into your AI (Claude Code, Codex, ...) and ask it to fix the Roblox Studio Bridge.',
  ].join('\n');
}

module.exports = { REPORTS_DIR, ERRORS_LOG, scrub, recordError, recentErrors, buildReport, saveReport, copyToClipboard, issueLink, howToReport, repoUrl, tail, studioPluginLines };
