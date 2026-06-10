import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import express from 'express';

const __dirname = path.dirname(fileURLToPath(import.meta.url));

// apps/ lives next to server/ in dev, and is copied to /app/apps in Docker.
const APPS_DIR = [
  path.join(__dirname, '..', 'apps'),
  path.join(__dirname, '..', '..', 'apps'),
].find((p) => fs.existsSync(p)) ?? path.join(__dirname, '..', 'apps');

const MQTT_WS_PUBLIC_URL = process.env.MQTT_WS_PUBLIC_URL ?? null;

// Force revalidation so clients never run a stale app.js/HTML from cache.
const staticOpts = { etag: true, setHeaders: (res) => res.setHeader('Cache-Control', 'no-cache') };

export function createHttpServer() {
  const app = express();
  app.use('/shared', express.static(path.join(APPS_DIR, 'shared'), staticOpts));
  app.use('/admin', express.static(path.join(APPS_DIR, 'admin'), staticOpts));
  app.use('/', express.static(path.join(APPS_DIR, 'web'), staticOpts));      // web speaker = landing page
  app.get('/config.json', (_req, res) => res.json({ mqttWsUrl: MQTT_WS_PUBLIC_URL }));
  app.get('/health', (_req, res) => res.json({ ok: true }));
  return http.createServer(app);
}
