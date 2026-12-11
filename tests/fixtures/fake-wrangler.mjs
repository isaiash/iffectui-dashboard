#!/usr/bin/env node
// Stands in for the wrangler CLI in tests. Calls are recorded in FAKE_WRANGLER_STATE.
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
const args = process.argv.slice(2);
const file = process.env.FAKE_WRANGLER_STATE;
const state = file && existsSync(file) ? JSON.parse(readFileSync(file, 'utf8')) : { calls: [], projects: [] };
state.calls.push({ args, token: process.env.CLOUDFLARE_API_TOKEN ?? null, account: process.env.CLOUDFLARE_ACCOUNT_ID ?? null });
const save = () => file && writeFileSync(file, JSON.stringify(state, null, 2));
const flag = (name) => { const i = args.indexOf(name); return i >= 0 ? args[i + 1] : undefined; };

if (args[0] === '--version') { save(); console.log(' ⛅️ wrangler 4.99.0'); process.exit(0); }
if (args[0] === 'whoami') {
  save();
  if (process.env.FAKE_WRANGLER_LOGGED_OUT) { console.log('You are not authenticated. Please run `wrangler login`.'); process.exit(0); }
  console.log('You are logged in with an OAuth Token, associated with the email octo@example.com.'); process.exit(0);
}
if (args[0] === 'pages' && args[1] === 'project' && args[2] === 'create') {
  const name = args[3];
  if (state.projects.includes(name)) { save(); console.error(`✘ [ERROR] A project with this name already exists. [code: 8000002]`); process.exit(1); }
  state.projects.push(name); save(); console.log(`✨ Successfully created the '${name}' project.`); process.exit(0);
}
if (args[0] === 'pages' && args[1] === 'deploy') {
  save();
  if (process.env.FAKE_WRANGLER_FAIL) { console.error('✘ [ERROR] Upload failed'); process.exit(1); }
  const project = flag('--project-name'); const branch = flag('--branch');
  console.log(`✨ Success! Uploaded 1 files\n✨ Deployment complete! Take a peek over at https://abc123.${project}.pages.dev`);
  if (branch && branch !== 'main') console.log(`✨ Deployment alias URL: https://${branch}.${project}.pages.dev`);
  process.exit(0);
}
save(); console.error(`unknown: ${args.join(' ')}`); process.exit(1);
