'use strict';

const http = require('http');
const log = require('./logger');
const agribot = require('./agribot');

class HttpApi {
  constructor(cfg, isReady) {
    this.cfg = cfg;
    this.isReady = isReady;
    this.server = null;
  }

  async handleRequest(req, res) {
    // Preflight untuk klien web. Tidak mengirim data atau mengizinkan kredensial.
    if (req.method === 'OPTIONS') {
      res.writeHead(204, {
        'Access-Control-Allow-Origin': '*',
        'Access-Control-Allow-Methods': 'GET, POST, OPTIONS',
        'Access-Control-Allow-Headers': 'Content-Type, X-API-Key, X-Device-Id',
        'Access-Control-Max-Age': '86400',
      });
      res.end();
      return;
    }

    // Semua URL diteruskan ke handler Akar Siaga. Endpoint akar "/" memang
    // ditangani sebagai health check tanpa API key di agribot/src/routes.js.
    try {
      const handled = await agribot.handleRequest(req, res);
      if (!handled && !res.headersSent) {
        res.writeHead(503, { 'Content-Type': 'text/plain; charset=utf-8' });
        res.end(`Akar Siaga nonaktif: ${agribot.reason() || 'tidak tersedia'}`);
      }
    } catch (err) {
      log.error('[AGRIBOT] HTTP error:', err.message);
      if (!res.headersSent) {
        res.writeHead(500, { 'Content-Type': 'text/plain; charset=utf-8' });
        res.end('Akar Siaga internal error');
      }
    }
  }

  start() {
    if (this.server) return this.server;

    this.server = http.createServer((req, res) => {
      this.handleRequest(req, res).catch((err) => {
        log.error('[HTTP] unhandled error:', err.message);
        if (!res.headersSent) {
          res.writeHead(500, { 'Content-Type': 'text/plain; charset=utf-8' });
          res.end('internal error');
        }
      });
    });

    this.server.on('error', (err) => {
      log.error('[HTTP] server error:', err.message);
    });

    const port = Number(this.cfg.port) || 7860;
    const host = this.cfg.host || '0.0.0.0';

    this.server.listen(port, host, () => {
      log.info(`[HTTP] Akar Siaga listening on ${host}:${port}`);
      log.info(`[READY] Akar Siaga HTTP aktif di port ${port}`);
    });

    return this.server;
  }
}

module.exports = { HttpApi };