import { createServer } from 'vite';
import { spawn } from 'node:child_process';

const server = await createServer({ configFile: 'vite.config.js' });
await server.listen();
const url = server.resolvedUrls.local[0];
const electron = spawn('electron', ['.'], {
  stdio: 'inherit',
  env: { ...process.env, ATELIER_UI_URL: url },
});

const stop = async signal => {
  electron.kill(signal);
  await server.close();
};

process.on('SIGINT', () => void stop('SIGINT'));
process.on('SIGTERM', () => void stop('SIGTERM'));
electron.on('exit', async code => {
  await server.close();
  process.exitCode = code ?? 0;
});
