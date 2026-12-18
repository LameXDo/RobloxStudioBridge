#!/usr/bin/env node
'use strict';
// Adds the RobloxStudioBridge MCP server to every AI tool found on this computer (see harnesses.js for the list).
//   node register-mcp.js             add it (or update it)
//   node register-mcp.js --remove    take it out again
//   node register-mcp.js --dry-run   only show what would change
// CLAUDE_CONFIG_DIR / CODEX_HOME are honoured (as the tools do).
const { register } = require('./harnesses');

const remove = process.argv.includes('--remove');
const dryRun = process.argv.includes('--dry-run');
const results = register({ remove, dryRun });
const changed = { added: 'added', updated: 'updated', removed: 'removed', already: 'already set up', absent: 'not there', manual: 'needs a manual step', error: 'FAILED' };
let bad = 0;
for (const r of results.filter((x) => x.found)) {
  console.log(`${r.name}: ${dryRun && ['added', 'updated', 'removed'].includes(r.status) ? `would be ${r.status}` : changed[r.status] || r.status}${r.file ? `  (${r.file})` : ''}${r.detail ? ` - ${r.detail}` : ''}`);
  if (r.snippet) console.log(`  Add this to that file yourself:\n${r.snippet.replace(/^/gm, '    ')}`);
  if (r.status === 'error') bad++;
}
if (!results.some((x) => x.found)) console.log('No AI tools found on this computer.');
process.exit(bad ? 1 : 0);
