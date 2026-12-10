#!/usr/bin/env node
// Stands in for the Claude Code CLI in tests: same flags, canned stream-json output.
const args = process.argv.slice(2);
const out = (o) => process.stdout.write(JSON.stringify(o) + '\n');
if (args[0] === '--version') { console.log('9.9.9 (Claude Code)'); process.exit(0); }
if (args[0] === 'auth') { out({ loggedIn: true, authMethod: 'claude.ai', subscriptionType: 'max', apiKeyEnvSeen: Boolean(process.env.ANTHROPIC_API_KEY) }); process.exit(0); }
let input = '';
process.stdin.on('data', (d) => { input += d; });
process.stdin.on('end', () => {
  if (process.env.ANTHROPIC_API_KEY) { console.error('API key leaked to the CLI'); process.exit(3); }
  out({ type: 'system', subtype: 'init' });
  if (args.includes('--json-schema')) {
    const plan = { summary: 'Two agents.', lead: { name: 'Lead', task: 'Merge', provider: 'claude', model: 'opus' }, agents: [
      { id: 'a', name: 'Alpha', role: 'Researcher', task: 'Research', provider: 'claude', model: 'sonnet', dependsOn: [], tools: [] },
      { id: 'b', name: 'Beta', role: 'Writer', task: 'Write', provider: 'claude', model: 'haiku', dependsOn: ['a'], tools: [] }] };
    out({ type: 'result', subtype: 'success', is_error: false, result: '', structured_output: plan, usage: { input_tokens: 10, output_tokens: 20 } });
    return;
  }
  out({ type: 'assistant', message: { content: [{ type: 'tool_use', name: 'Read', input: { file_path: 'README.md' } }] } });
  for (const t of ['Hello ', 'from ', 'Claude Code.']) out({ type: 'stream_event', event: { type: 'content_block_delta', delta: { type: 'text_delta', text: t } } });
  out({ type: 'assistant', message: { content: [{ type: 'text', text: 'Hello from Claude Code.' }] } });
  out({ type: 'result', subtype: 'success', is_error: false, result: 'Hello from Claude Code.', usage: { input_tokens: 100, output_tokens: 7 } });
});
