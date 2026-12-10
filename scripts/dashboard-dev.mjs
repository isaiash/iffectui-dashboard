// Starts the agents-dashboard API (CQRS server) and the Vite dev server together.
import { spawn } from 'node:child_process';

const children = [
  spawn('npx', ['tsx', 'watch', 'server/index.ts'], { stdio: 'inherit', env: process.env }),
  spawn('npx', ['vite', '--host', '127.0.0.1', '--port', '4173', '--strictPort'], { stdio: 'inherit', env: process.env }),
];
console.log('agents-dashboard: http://127.0.0.1:4173/agents-dashboard');
const stop = () => { for (const c of children) c.kill('SIGTERM'); process.exit(0); };
process.on('SIGINT', stop);
process.on('SIGTERM', stop);
for (const c of children) c.on('exit', (code) => { if (code) { console.error(`A dashboard process exited with ${code}`); stop(); } });
