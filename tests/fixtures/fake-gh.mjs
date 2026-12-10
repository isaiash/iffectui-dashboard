#!/usr/bin/env node
// Stands in for the GitHub CLI in tests. Pull requests live in a JSON file next to FAKE_GH_STATE.
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
const args = process.argv.slice(2);
const file = process.env.FAKE_GH_STATE;
const load = () => (file && existsSync(file) ? JSON.parse(readFileSync(file, 'utf8')) : { prs: [], calls: [] });
const save = (s) => file && writeFileSync(file, JSON.stringify(s, null, 2));
const state = load();
state.calls.push(args);
save(state);
const flag = (name) => { const i = args.indexOf(name); return i >= 0 ? args[i + 1] : undefined; };

if (args[0] === '--version') { console.log('gh version 9.9.9 (2026-01-01)'); process.exit(0); }
if (args[0] === 'auth' && args[1] === 'status') {
  if (process.env.FAKE_GH_LOGGED_OUT) { console.error('You are not logged into any GitHub hosts.'); process.exit(1); }
  console.error('github.com\n  ✓ Logged in to github.com account octo'); process.exit(0);
}
if (args[0] === 'auth' && args[1] === 'git-credential') process.exit(0);
if (args[0] === 'api' && args[1] === 'user') { console.log('octo'); process.exit(0); }
if (args[0] === 'pr' && args[1] === 'create') {
  const repo = flag('--repo');
  const number = state.prs.length + 1;
  state.prs.push({ number, repo, head: flag('--head'), base: flag('--base'), title: flag('--title'), body: flag('--body'), state: 'OPEN' });
  save(state);
  console.log(`https://github.com/${repo}/pull/${number}`);
  process.exit(0);
}
if (args[0] === 'pr' && (args[1] === 'merge' || args[1] === 'view')) {
  const pr = state.prs.find((p) => p.number === Number(args[2]) && p.repo === flag('--repo'));
  if (!pr) { console.error('no pull requests found'); process.exit(1); }
  if (args[1] === 'merge') { pr.state = 'MERGED'; pr.method = args.find((a) => /^--(squash|merge|rebase)$/.test(a)); save(state); process.exit(0); }
  console.log(JSON.stringify({ state: pr.state, reviewDecision: '', statusCheckRollup: [{ conclusion: 'SUCCESS' }] }));
  process.exit(0);
}
console.error(`fake gh: unsupported ${args.join(' ')}`);
process.exit(1);
