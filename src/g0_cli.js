'use strict';
const { g0Probe } = require('./g0');
const repo = process.argv[2] || process.cwd(); const asJson = process.argv.includes('--json');
const r = g0Probe(repo, { trustRepo: process.argv.includes('--trust-repo') });
if (asJson) console.log(JSON.stringify(r, null, 2));
else { (r.detail && r.detail.checks || []).forEach(c => console.log('  · ' + c)); console.log('=> exit ' + r.code + ' ' + (r.failureClass || 'OK')); }
process.exit(r.code === 27 ? 0 : r.code);
