'use strict';
// Downloads for the setup: follows redirects, retries, gives up on a stalled connection, checks the published SHA-256
// checksum, and checks the Windows code signature of installers before anything is run.
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { spawnSync } = require('child_process');

const UA = 'RobloxStudioBridge-setup';
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function fetchText(url, { timeoutMs = 30000 } = {}) {
  let res;
  try {
    res = await fetch(url, { headers: { 'User-Agent': UA }, signal: AbortSignal.timeout(timeoutMs) });
  } catch (e) {
    throw new Error(`could not reach ${new URL(url).host} (${(e.cause && e.cause.code) || e.message}). Check your internet connection.`);
  }
  if (!res.ok) throw new Error(`${new URL(url).host} answered HTTP ${res.status} for ${url}`);
  return res.text();
}

async function fetchJson(url, opts) {
  return JSON.parse(await fetchText(url, opts));
}

async function downloadOnce(url, dest, { sha256, onProgress, stallMs }) {
  const ac = new AbortController();
  let timer;
  const bump = () => {
    clearTimeout(timer);
    timer = setTimeout(() => ac.abort(new Error(`the download stalled (no data for ${Math.round(stallMs / 1000)} s)`)), stallMs);
  };
  bump();
  let res;
  try {
    res = await fetch(url, { headers: { 'User-Agent': UA }, signal: ac.signal, redirect: 'follow' });
  } catch (e) {
    clearTimeout(timer);
    throw new Error(`could not reach ${new URL(url).host} (${(e.cause && e.cause.code) || e.message})`);
  }
  if (!res.ok || !res.body) {
    clearTimeout(timer);
    const err = new Error(`${new URL(url).host} answered HTTP ${res.status} for ${url}`);
    if (res.status === 404 || res.status === 403) err.fatal = true;
    throw err;
  }
  const total = Number(res.headers.get('content-length')) || 0;
  const part = dest + '.part';
  fs.mkdirSync(path.dirname(dest), { recursive: true });
  const hash = crypto.createHash('sha256');
  const out = fs.createWriteStream(part);
  let got = 0;
  try {
    for await (const chunk of res.body) {
      bump();
      hash.update(chunk);
      got += chunk.length;
      if (!out.write(chunk)) await new Promise((r) => out.once('drain', r));
      if (onProgress) onProgress(got, total);
    }
    await new Promise((resolve, reject) => out.end((e) => (e ? reject(e) : resolve())));
  } catch (e) {
    out.destroy();
    try {
      fs.unlinkSync(part);
    } catch {}
    throw ac.signal.aborted && ac.signal.reason instanceof Error ? ac.signal.reason : e;
  } finally {
    clearTimeout(timer);
  }
  if (total && got !== total) {
    fs.unlinkSync(part);
    throw new Error(`the download was cut off (${got} of ${total} bytes)`);
  }
  const digest = hash.digest('hex');
  if (sha256 && digest.toLowerCase() !== String(sha256).toLowerCase()) {
    fs.unlinkSync(part);
    const err = new Error(`the downloaded file does not match its published checksum (expected ${String(sha256).slice(0, 16)}..., got ${digest.slice(0, 16)}...), so it was deleted and not used`);
    err.fatal = true;
    throw err;
  }
  try {
    fs.unlinkSync(dest);
  } catch {}
  fs.renameSync(part, dest);
  return { file: dest, bytes: got, sha256: digest };
}

// download(url, dest, { sha256, onProgress(got, total), retries, stallMs })
async function download(url, dest, { sha256, onProgress, retries = 2, stallMs = 60000 } = {}) {
  for (let attempt = 0; ; attempt++) {
    try {
      return await downloadOnce(url, dest, { sha256, onProgress, stallMs });
    } catch (e) {
      if (e.fatal || attempt >= retries) throw e;
      await sleep(1500 * (attempt + 1));
    }
  }
}

// Windows Authenticode check. Returns { ok, status, subject }; ok only for a valid signature whose subject matches.
function checkSignature(file, subjectPattern) {
  if (process.platform !== 'win32') return { ok: false, status: 'not on Windows', subject: '' };
  const r = spawnSync(
    'powershell.exe',
    ['-NoProfile', '-NonInteractive', '-Command', '$s = Get-AuthenticodeSignature -LiteralPath $env:RSB_FILE; "$($s.Status)|$($s.SignerCertificate.Subject)"'],
    { encoding: 'utf8', windowsHide: true, timeout: 60000, env: { ...process.env, RSB_FILE: file } }
  );
  const [status = '', subject = ''] = String(r.stdout || '').trim().split('|');
  return { ok: status === 'Valid' && subjectPattern.test(subject), status: status || `could not check (${(r.stderr || '').trim().slice(0, 200)})`, subject };
}

function requireSignature(file, subjectPattern, who) {
  const s = checkSignature(file, subjectPattern);
  if (!s.ok) {
    try {
      fs.unlinkSync(file);
    } catch {}
    const err = new Error(`the downloaded installer is not signed by ${who} (signature: ${s.status}${s.subject ? `, ${s.subject}` : ''}), so it was deleted and not run`);
    err.fatal = true;
    throw err;
  }
  return s;
}

// "12.3 MB" style sizes for progress lines
function mb(bytes) {
  return `${(bytes / 1048576).toFixed(bytes < 10485760 ? 1 : 0)} MB`;
}

module.exports = { fetchText, fetchJson, download, checkSignature, requireSignature, mb, UA };
