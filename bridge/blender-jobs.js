'use strict';
// One-off jobs in a separate hidden Blender (blender/job.py): importing model files for blender_to_roblox and
// rendering icons and thumbnails. It starts with Blender's factory settings, so it never loads your add-ons,
// never connects to the bridge, and never touches your own Blender scenes; it quits when the job is done.

const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawn } = require('child_process');
const { findBlender } = require('./blender-launcher');
const { loadConfig } = require('./config');

const JOB_PY = path.join(__dirname, '..', 'blender', 'job.py');
const MODEL_EXTS = ['.fbx', '.glb', '.gltf', '.obj', '.stl', '.ply', '.blend'];

function blenderExe() {
  let configured = '';
  try {
    configured = (loadConfig().blender || {}).path || '';
  } catch {}
  const exe = findBlender(configured);
  if (!exe) throw new Error('Blender is not installed. Run setup.cmd (or: RobloxStudioBridge setup) to install it.');
  return exe;
}

// Runs one job; resolves with its result, rejects with the job's error (and the end of Blender's output).
function runJob(job, { timeoutMs = 20 * 60 * 1000, exe } = {}) {
  return new Promise((resolve, reject) => {
    let bin;
    try {
      bin = exe || blenderExe();
    } catch (e) {
      return reject(e);
    }
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'rsb-job-'));
    const jobFile = path.join(dir, 'job.json');
    const outFile = path.join(dir, 'result.json');
    fs.writeFileSync(jobFile, JSON.stringify(job));
    const child = spawn(bin, ['-b', '--factory-startup', '--python', JOB_PY, '--', jobFile, outFile], { windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'] });
    try {
      os.setPriority(child.pid, os.constants.priority.PRIORITY_BELOW_NORMAL);
    } catch {}
    let tail = '';
    const keep = (b) => {
      tail = (tail + b.toString()).slice(-4000);
    };
    child.stdout.on('data', keep);
    child.stderr.on('data', keep);
    const timer = setTimeout(() => {
      child.kill();
      reject(new Error(`Blender took longer than ${Math.round(timeoutMs / 60000)} min for this job and was stopped.`));
    }, timeoutMs);
    child.on('error', (e) => {
      clearTimeout(timer);
      reject(new Error(`Could not start Blender (${bin}): ${e.message}`));
    });
    child.on('exit', (code) => {
      clearTimeout(timer);
      let res = null;
      try {
        res = JSON.parse(fs.readFileSync(outFile, 'utf8'));
      } catch {}
      try {
        fs.rmSync(dir, { recursive: true, force: true });
      } catch {}
      if (res && res.ok) return resolve(res.result);
      const err = new Error(res ? `Blender: ${res.error}` : `Blender stopped (exit code ${code}) without a result.`);
      err.detail = (res && res.trace) || tail.split(/\r?\n/).slice(-12).join('\n');
      reject(err);
    });
  });
}

function modelFiles(folder) {
  return fs
    .readdirSync(folder)
    .filter((f) => MODEL_EXTS.includes(path.extname(f).toLowerCase()) && !/\.blend\d+$/i.test(f))
    .sort((a, b) => a.localeCompare(b, undefined, { numeric: true }))
    .map((f) => path.join(folder, f));
}

module.exports = { runJob, blenderExe, modelFiles, MODEL_EXTS, JOB_PY };
