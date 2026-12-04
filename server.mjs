import { execFile } from 'node:child_process';
import { createServer } from 'node:http';
import { promisify } from 'node:util';

const run = promisify(execFile);
const headers = { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' };

function respond(response, status, body) {
  response.writeHead(status, headers).end(JSON.stringify(body));
}

const server = createServer(async (request, response) => {
  if (request.url !== '/healthz') {
    respond(response, 404, { status: 'not_found' });
    return;
  }
  if (request.method !== 'GET') {
    response.setHeader('Allow', 'GET');
    respond(response, 405, { status: 'method_not_allowed' });
    return;
  }

  try {
    await run('/usr/bin/psql', [
      '-X', '-w', '-A', '-t', '-h', '/var/run/postgresql',
      '-U', 'vidyanidhi', '-d', 'vidyanidhi', '-c', 'SELECT 1',
    ], { timeout: 2000 });
    respond(response, 200, { status: 'ok', database: 'ok' });
  } catch {
    respond(response, 503, { status: 'unavailable', database: 'unavailable' });
  }
});

server.listen(3100, '127.0.0.1');
