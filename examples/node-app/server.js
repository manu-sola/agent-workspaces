import http from 'node:http';

const port = Number(process.env.PORT || 3000);
const identity = {
  workspace: process.env.AW_WORKSPACE || 'main',
  port,
  databaseConfigured: Boolean(process.env.DATABASE_URL),
  databasePort: process.env.PGPORT || null,
  startedAt: new Date().toISOString(),
};
const server = http.createServer((request, response) => {
  response.setHeader('content-type', 'application/json');
  response.end(JSON.stringify(identity, null, 2));
});
server.listen(port, process.env.HOST || '127.0.0.1', () => console.log(`Demo listening on http://127.0.0.1:${port} for ${identity.workspace}`));
process.on('SIGTERM', () => server.close(() => process.exit(0)));
