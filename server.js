require('dotenv').config();

const fs = require('node:fs');
const http = require('node:http');
const path = require('node:path');
const apiHandler = require('./api/[...path].js');

const root = __dirname;
const contentTypes = {
  '.html': 'text/html; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8'
};

function isApiPath(pathname) {
  return pathname === '/api' || pathname.startsWith('/api/');
}

function createServer() {
  return http.createServer((req, res) => {
    let pathname;
    try {
      pathname = decodeURIComponent(new URL(req.url, 'http://localhost').pathname);
    } catch {
      res.writeHead(400).end('Bad request');
      return;
    }

    if (isApiPath(pathname)) {
      apiHandler(req, res);
      return;
    }

    if (req.method !== 'GET' && req.method !== 'HEAD') {
      res.writeHead(405, { Allow: 'GET, HEAD' }).end('Method not allowed');
      return;
    }

    const relativePath = pathname === '/' ? 'index.html' : pathname.slice(1);
    const isAllowedFile = relativePath === 'index.html'
      || (relativePath.startsWith('css/') && path.extname(relativePath) === '.css')
      || (relativePath.startsWith('js/') && path.extname(relativePath) === '.js');
    if (!isAllowedFile) {
      res.writeHead(404).end('Not found');
      return;
    }

    const filePath = path.resolve(root, relativePath);
    if (!filePath.startsWith(root + path.sep) && filePath !== path.join(root, 'index.html')) {
      res.writeHead(404).end('Not found');
      return;
    }

    fs.readFile(filePath, (error, content) => {
      if (error) {
        res.writeHead(error.code === 'ENOENT' ? 404 : 500).end('Not found');
        return;
      }
      res.writeHead(200, {
        'Content-Type': contentTypes[path.extname(filePath)],
        'X-Content-Type-Options': 'nosniff',
        'Cache-Control': 'no-store'
      });
      res.end(req.method === 'HEAD' ? undefined : content);
    });
  });
}

if (require.main === module) {
  const port = Number(process.env.PORT) || 3000;
  createServer().listen(port, () => {
    console.log(`Construction Connect is running at http://localhost:${port}`);
  });
}

module.exports = createServer;
