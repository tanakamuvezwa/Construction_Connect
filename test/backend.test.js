const assert = require('node:assert/strict');
const { test } = require('node:test');
const createServer = require('../server');

test('local app serves the storefront and keeps private files unavailable', async (t) => {
  const previousUri = process.env.MONGODB_URI;
  delete process.env.MONGODB_URI;

  const server = createServer();
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  t.after(() => {
    server.close();
    if (previousUri === undefined) delete process.env.MONGODB_URI;
    else process.env.MONGODB_URI = previousUri;
  });
  const baseUrl = `http://127.0.0.1:${server.address().port}`;

  const page = await fetch(baseUrl);
  assert.equal(page.status, 200);
  assert.match(await page.text(), /Construction Connect/);

  const frontend = await fetch(`${baseUrl}/js/api.js`);
  assert.equal(frontend.status, 200);
  assert.match(frontend.headers.get('content-type'), /javascript/);

  const privateFile = await fetch(`${baseUrl}/.env`);
  assert.equal(privateFile.status, 404);

  const health = await fetch(`${baseUrl}/api/health`);
  assert.equal(health.status, 503);
  assert.match((await health.json()).error, /MONGODB_URI/);

  const crossOrigin = await fetch(`${baseUrl}/api/auth/signup`, {
    method: 'POST',
    headers: {
      Origin: 'https://untrusted.example',
      'Content-Type': 'application/json'
    },
    body: '{}'
  });
  assert.equal(crossOrigin.status, 403);
});
