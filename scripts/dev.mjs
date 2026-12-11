// 开发入口：同时启动 API、Worker 与前端开发服务器。
import { spawn } from 'node:child_process';

const procs = [
  ['api', 'pnpm', ['--filter', '@aiw/server', 'dev']],
  ['worker', 'pnpm', ['--filter', '@aiw/worker', 'dev']],
  ['web', 'pnpm', ['--filter', '@aiw/web', 'dev']]
];

for (const [name, cmd, args] of procs) {
  const child = spawn(cmd, args, { stdio: 'inherit', shell: process.platform === 'win32' });
  child.on('exit', (code) => {
    console.log(`[${name}] exited with ${code}`);
  });
}
