import { promises as fs } from 'node:fs';
import path from 'node:path';
import { run } from './system.js';

export async function writeCompose(workspace) {
  const text = `# Managed by aw. Contains local development credentials; do not commit.\nservices:\n  db:\n    image: postgres:17-alpine\n    environment:\n      POSTGRES_USER: aw\n      POSTGRES_PASSWORD: ${JSON.stringify(workspace.password)}\n      POSTGRES_DB: app\n    ports:\n      - ${JSON.stringify(`127.0.0.1:${workspace.databasePort}:5432`)}\n    volumes:\n      - pgdata:/var/lib/postgresql/data\n    healthcheck:\n      test: ["CMD-SHELL", "pg_isready -U aw -d app"]\n      interval: 1s\n      timeout: 3s\n      retries: 60\nvolumes:\n  pgdata: {}\n`;
  await fs.writeFile(path.join(workspace.runtime, 'compose.yaml'), text, { mode: 0o600, flag: 'wx' });
}

export async function compose(workspace, args, timeout = 90_000) {
  return run('docker', ['compose', '--project-name', workspace.project, '--file', path.join(workspace.runtime, 'compose.yaml'), ...args], { timeout, cwd: workspace.runtime });
}

export async function databaseStatus(workspace) {
  if (!workspace.database) return 'disabled';
  try {
    const output = await compose(workspace, ['ps', '--all', '--format', 'json'], 5_000);
    if (!output) return 'stopped';
    const parsed = output.startsWith('[') ? JSON.parse(output) : output.split('\n').filter(Boolean).map(line => JSON.parse(line));
    const db = parsed.find(container => container.Service === 'db');
    return db ? `${db.State}${db.Health ? ` (${db.Health})` : ''}` : 'stopped';
  } catch { return 'unavailable'; }
}
