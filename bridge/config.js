'use strict';
// Settings shared by the hub, the MCP server and the control script: %USERPROFILE%\RobloxStudioBridge\config.json
const fs = require('fs');
const os = require('os');
const path = require('path');

const HOME_DIR = process.env.ROBLOXSTUDIO_BRIDGE_HOME || process.env.CLAUDE_BRIDGE_HOME || path.join(os.homedir(), 'RobloxStudioBridge');
const CONFIG_PATH = path.join(HOME_DIR, 'config.json');

const DEFAULTS = {
  blender: {
    // "on_demand": start a hidden Blender when the AI or Roblox needs it and no Blender window is open (default)
    // "always":    keep a hidden Blender running whenever no Blender window is open
    // "off":       only talk to a Blender window you opened yourself
    background: 'on_demand',
    idle_minutes: 10, // hidden Blender quits after this long without work, freeing its memory (0 = never)
    path: '', // blender.exe; empty = find it automatically
    workspace: '', // .blend file the hidden Blender keeps its scene in; empty = RobloxStudioBridge\blender-workspace.blend
  },
  figma: {
    token: '', // Figma personal access token for working from Figma links without the Figma app
    // "on_demand": when a tool needs the Figma app (creating layers, the selection), open Figma hidden in the background (not on the taskbar) and start
    //              the Roblox Studio Bridge plugin by itself (default). "off": only use a plugin you started yourself.
    app: 'on_demand',
    idle_minutes: 10, // close a Figma window the bridge opened (if you never opened it up) after this long without work; 0 = never
    plugin: 'Roblox Studio Bridge', // name of the development plugin to start
  },
};

// The Figma file the bridge used last (from the plugin, or from a link given to a tool), so tools work without a link.
const LAST_FIGMA_FILE = path.join(HOME_DIR, 'figma-last-file.json');

function readLastFigmaFile() {
  try {
    const f = JSON.parse(fs.readFileSync(LAST_FIGMA_FILE, 'utf8'));
    return f && typeof f.key === 'string' && /^[A-Za-z0-9]{10,}$/.test(f.key) ? f : null;
  } catch {
    return null;
  }
}

function writeLastFigmaFile({ key, name }) {
  if (!key || !/^[A-Za-z0-9]{10,}$/.test(key)) return;
  const prev = readLastFigmaFile();
  if (prev && prev.key === key && (!name || prev.name === name)) return;
  const entry = { key, name: name || (prev && prev.key === key ? prev.name : '') || '', link: `https://www.figma.com/design/${key}/`, at: new Date().toISOString() };
  try {
    fs.mkdirSync(HOME_DIR, { recursive: true });
    fs.writeFileSync(LAST_FIGMA_FILE + '.tmp', JSON.stringify(entry, null, 2) + '\n');
    fs.renameSync(LAST_FIGMA_FILE + '.tmp', LAST_FIGMA_FILE);
  } catch {}
}

function merge(base, extra) {
  const out = { ...base };
  for (const [k, v] of Object.entries(extra || {})) {
    out[k] = v && typeof v === 'object' && !Array.isArray(v) && base[k] && typeof base[k] === 'object' ? merge(base[k], v) : v;
  }
  return out;
}

function loadConfig() {
  let raw = {};
  try {
    raw = JSON.parse(fs.readFileSync(CONFIG_PATH, 'utf8').replace(/^﻿/, ''));
  } catch {}
  return merge(DEFAULTS, raw);
}

function saveConfig(cfg) {
  fs.mkdirSync(HOME_DIR, { recursive: true });
  const tmp = CONFIG_PATH + '.tmp';
  fs.writeFileSync(tmp, JSON.stringify(cfg, null, 2) + '\n');
  fs.renameSync(tmp, CONFIG_PATH);
}

function updateConfig(fn) {
  const cfg = loadConfig();
  fn(cfg);
  saveConfig(cfg);
  return cfg;
}

module.exports = { HOME_DIR, CONFIG_PATH, DEFAULTS, loadConfig, saveConfig, updateConfig, LAST_FIGMA_FILE, readLastFigmaFile, writeLastFigmaFile };
