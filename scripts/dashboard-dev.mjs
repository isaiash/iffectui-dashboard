// Starts the dashboard API (CQRS server) and the Vite dev server together.
import { spawn } from 'node:child_process';

const port = process.env.UI_PORT ?? '4173';
const host = process.env.UI_HOST ?? '127.0.0.1';
const children = [
  spawn('npx', ['tsx', 'watch', 'server/index.ts'], { stdio: 'inherit', env: process.env }),
  spawn('npx', ['vite', '--host', host, '--port', port, '--strictPort'], { stdio: 'inherit', env: process.env }),
];
console.log(`iffectui-dashboard: http://${host}:${port}/`);
const stop = () => { for (const c of children) c.kill('SIGTERM'); process.exit(0); };
process.on('SIGINT', stop);
process.on('SIGTERM', stop);
for (const c of children) c.on('exit', (code) => { if (code) { console.error(`A dashboard process exited with ${code}`); stop(); } });
