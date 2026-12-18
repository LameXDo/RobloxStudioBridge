'use strict';
// Runs every offline test (no Roblox Studio, Blender or Figma needed): node tests/run-all.js
// tests/live-*.js need a running Studio (with tests/BridgeTest.rbxlx) and are run by hand.
const path = require('path');
const { spawnSync } = require('child_process');

const SUITES = ['test-setup.js', 'test-bridge.js', 'test-cli.js', 'test-figma-rest.js', 'test-figma.js', 'test-figma-launcher.js', 'test-headless.js', 'test-play-tools.js', 'test-features.js'];
let failed = 0;
for (const s of SUITES) {
  const t = Date.now();
  const r = spawnSync(process.execPath, [path.join(__dirname, s)], { encoding: 'utf8', timeout: 10 * 60000 });
  const ok = r.status === 0;
  if (!ok) failed++;
  console.log(`${ok ? 'PASS' : 'FAIL'}  ${s}  (${((Date.now() - t) / 1000).toFixed(1)} s)`);
  if (!ok) console.log(`${r.stdout || ''}${r.stderr || ''}`.trim().split(/\r?\n/).slice(-30).join('\n'));
}
console.log(failed ? `${failed} of ${SUITES.length} suites FAILED` : `all ${SUITES.length} suites passed`);
process.exit(failed ? 1 : 0);
