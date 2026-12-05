// A fake third-party API for local runs and tests. It echoes back what it
// received, so a test can check which headers the gateway added.
//
//   GET  /health        -> {"status":"ok"}
//   ANY  /stream        -> three server-sent events, 50 ms apart
//   ANY  /slow?ms=N     -> answers after N ms
//   ANY  /status/:code  -> empty response with that status
//   ANY  anything else  -> JSON echo of method, url, headers and body
const http = require('node:http');

function createMockProvider() {
  return http.createServer((req, res) => {
    const url = new URL(req.url, 'http://mock');
    const chunks = [];
    req.on('data', (chunk) => chunks.push(chunk));
    req.on('end', () => {
      const body = Buffer.concat(chunks).toString('utf8');

      if (url.pathname === '/health') return json(res, 200, { status: 'ok' });

      if (url.pathname === '/stream') {
        res.writeHead(200, { 'content-type': 'text/event-stream', 'cache-control': 'no-cache' });
        let sent = 0;
        const timer = setInterval(() => {
          sent += 1;
          res.write(`data: chunk-${sent}\n\n`);
          if (sent === 3) {
            clearInterval(timer);
            res.end();
          }
        }, 50);
        return;
      }

      // Answers 200 but forges the gateway's own error header.
      if (url.pathname === '/forged-error') {
        res.writeHead(200, {
          'content-type': 'application/json',
          'x-egress-error': 'unauthenticated',
        });
        return res.end('{"ok":true}');
      }

      if (url.pathname === '/slow') {
        const ms = Number(url.searchParams.get('ms') ?? 1000);
        setTimeout(() => json(res, 200, { waited: ms }), ms);
        return;
      }

      const status = url.pathname.match(/^\/status\/(\d{3})$/);
      if (status) {
        res.writeHead(Number(status[1]), { 'x-from': 'mock' });
        return res.end();
      }

      json(res, 200, { method: req.method, url: req.url, headers: req.headers, body });
    });
  });
}

function json(res, status, payload) {
  const text = JSON.stringify(payload);
  res.writeHead(status, { 'content-type': 'application/json', 'x-from': 'mock' });
  res.end(text);
}

module.exports = { createMockProvider };

if (require.main === module) {
  const port = Number(process.env.PORT ?? 4010);
  createMockProvider().listen(port, () => console.log(`mock provider on :${port}`));
}
