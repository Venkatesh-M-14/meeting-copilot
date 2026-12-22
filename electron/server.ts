/**
 * On-demand local companion server (Mobile Companion Mode only).
 *
 * - Binds to this machine's Wi-Fi / hotspot LAN IPv4 address, never 0.0.0.0, and only while
 *   Mobile Companion Mode is on. In Desktop HUD Mode no port is open.
 * - A random session token is generated every time the server starts. The page and the
 *   WebSocket both require it, and the first phone to connect locks the session to its IP.
 */
import express from 'express';
import http from 'node:http';
import fs from 'node:fs';
import os from 'node:os';
import { createHash, randomBytes, timingSafeEqual } from 'node:crypto';
import { WebSocketServer, WebSocket } from 'ws';
import type { ClientCommand, RouterEvent } from '../src/shared/types';

export interface CompanionInfo {
  url: string;
  ip: string;
  port: number;
}

const ALLOWED_COMMANDS = new Set([
  'summarize',
  'actions',
  'recap',
  'bullets',
  'refine',
  'toggleListening',
  'delete',
  'clear',
  'reset',
  'ask',
  'note',
]);

export function pickLanAddress(): string | null {
  // Manual override, e.g. when several networks are active: COMPANION_HOST=192.168.1.20
  if (process.env.COMPANION_HOST) return process.env.COMPANION_HOST;
  const candidates: { name: string; address: string }[] = [];
  for (const [name, list] of Object.entries(os.networkInterfaces())) {
    for (const info of list ?? []) {
      if (info.family === 'IPv4' && !info.internal) candidates.push({ name, address: info.address });
    }
  }
  const isPrivate = (ip: string) =>
    ip.startsWith('192.168.') || ip.startsWith('10.') || /^172\.(1[6-9]|2\d|3[01])\./.test(ip);
  const score = (c: { name: string; address: string }) =>
    (isPrivate(c.address) ? 10 : 0) +
    (/^(en0|wlan|wl|wi-?fi|wireless)/i.test(c.name) ? 5 : 0) +
    (/^(utun|tun|tap|vbox|vmnet|docker|br-|veth|bridge)/i.test(c.name) ? -20 : 0);
  candidates.sort((a, b) => score(b) - score(a));
  const best = candidates[0];
  return best && score(best) > 0 ? best.address : null;
}

function safeEqual(a: string, b: string) {
  const ab = Buffer.from(a);
  const bb = Buffer.from(b);
  return ab.length === bb.length && timingSafeEqual(ab, bb);
}

function createStableToken(): string {
  if (process.env.COMPANION_TOKEN) return process.env.COMPANION_TOKEN;
  // Derive a consistent local token in dev mode so phone refreshes survive dev restarts;
  // in production, generate one random token kept for the entire Electron app lifecycle.
  if (process.env.VITE_DEV_SERVER_URL) {
    return createHash('sha256').update(`${os.hostname()}:${process.cwd()}:meeting-copilot`).digest('base64url').slice(0, 32);
  }
  return randomBytes(24).toString('base64url');
}

function parseCookies(header: string | undefined): Record<string, string> {
  const out: Record<string, string> = {};
  if (!header) return out;
  for (const part of header.split(';')) {
    const idx = part.indexOf('=');
    if (idx <= 0) continue;
    const key = part.slice(0, idx).trim();
    const val = part.slice(idx + 1).trim();
    if (key) {
      try {
        out[key] = decodeURIComponent(val);
      } catch {
        out[key] = val;
      }
    }
  }
  return out;
}

export class CompanionServer {
  private server: http.Server | null = null;
  private wss: WebSocketServer | null = null;
  private readonly token: string;
  private lockedIp: string | null = null;
  private heartbeat: NodeJS.Timeout | null = null;
  private alive = new WeakMap<WebSocket, boolean>();

  constructor(
    private opts: {
      port: number;
      mobileHtmlPath: string;
      onCommand: (cmd: ClientCommand) => void;
      onClientConnected: (ws: WebSocket) => void;
      onClientsChanged: (count: number) => void;
    },
  ) {
    this.token = createStableToken();
  }

  get running() {
    return this.server !== null;
  }

  get clientCount() {
    return this.wss ? [...this.wss.clients].filter((c) => c.readyState === WebSocket.OPEN).length : 0;
  }

  async start(): Promise<CompanionInfo> {
    if (this.server) throw new Error('Companion server already running');
    const ip = pickLanAddress();
    if (!ip) throw new Error('No Wi-Fi / hotspot network found. Connect this computer to the same network as your phone.');

    this.lockedIp = null;

    const app = express();
    app.disable('x-powered-by');
    app.use((_req, res, next) => {
      res.setHeader('Cache-Control', 'no-store');
      res.setHeader('Referrer-Policy', 'no-referrer');
      res.setHeader('X-Content-Type-Options', 'nosniff');
      res.setHeader('X-Frame-Options', 'DENY');
      res.setHeader(
        'Content-Security-Policy',
        `default-src 'none'; script-src 'unsafe-inline'; style-src 'unsafe-inline'; connect-src 'self' ws://${ip}:${this.opts.port}; img-src 'self' data:`,
      );
      next();
    });

    app.get('/', (req, res) => {
      const cookies = parseCookies(req.headers.cookie);
      const queryToken = typeof req.query.token === 'string' ? req.query.token : '';
      const token = queryToken || cookies.copilot_token || '';
      if (!this.authorize(token, req.socket.remoteAddress)) {
        res.status(403).type('text/plain').send('This pairing link has expired. Switch modes on the desktop to get a new QR code.');
        return;
      }
      res.setHeader('Set-Cookie', `copilot_token=${encodeURIComponent(this.token)}; Path=/; SameSite=Lax`);
      res.type('html').send(fs.readFileSync(this.opts.mobileHtmlPath, 'utf8'));
    });
    app.use((_req, res) => {
      res.status(404).end();
    });

    const server = http.createServer(app);
    const wss = new WebSocketServer({ noServer: true, maxPayload: 64 * 1024 });

    server.on('upgrade', (req, socket, head) => {
      const url = new URL(req.url ?? '/', `http://${req.headers.host ?? ip}`);
      const cookies = parseCookies(req.headers.cookie);
      const token = url.searchParams.get('token') ?? cookies.copilot_token ?? '';
      if (url.pathname !== '/ws' || !this.authorize(token, req.socket.remoteAddress)) {
        socket.write('HTTP/1.1 403 Forbidden\r\n\r\n');
        socket.destroy();
        return;
      }
      wss.handleUpgrade(req, socket, head, (ws) => wss.emit('connection', ws, req));
    });

    wss.on('connection', (ws, req) => {
      this.lockedIp ??= normalizeIp(req.socket.remoteAddress);
      this.alive.set(ws, true);
      ws.on('pong', () => this.alive.set(ws, true));
      ws.on('message', (raw) => {
        try {
          const cmd = JSON.parse(String(raw)) as ClientCommand;
          if (!cmd || typeof cmd !== 'object' || !ALLOWED_COMMANDS.has(cmd.type)) return;
          if ((cmd.type === 'ask' || cmd.type === 'note') && typeof cmd.text !== 'string') return;
          if (cmd.type === 'delete' && typeof cmd.id !== 'string') return;
          this.opts.onCommand(cmd);
        } catch {
          /* ignore malformed frames */
        }
      });
      ws.on('close', () => this.opts.onClientsChanged(this.clientCount));
      this.opts.onClientConnected(ws);
      this.opts.onClientsChanged(this.clientCount);
    });

    this.heartbeat = setInterval(() => {
      for (const ws of wss.clients) {
        if (!this.alive.get(ws)) {
          ws.terminate();
          continue;
        }
        this.alive.set(ws, false);
        ws.ping();
      }
    }, 15_000);

    await new Promise<void>((resolve, reject) => {
      server.once('error', (err: NodeJS.ErrnoException) =>
        reject(err.code === 'EADDRINUSE' ? new Error(`Port ${this.opts.port} is already in use.`) : err),
      );
      server.listen(this.opts.port, ip, () => resolve());
    });

    this.server = server;
    this.wss = wss;
    return { ip, port: this.opts.port, url: `http://${ip}:${this.opts.port}/?token=${this.token}` };
  }

  broadcast(event: RouterEvent) {
    if (!this.wss) return;
    const payload = JSON.stringify(event);
    for (const ws of this.wss.clients) if (ws.readyState === WebSocket.OPEN) ws.send(payload);
  }

  send(ws: WebSocket, event: RouterEvent) {
    if (ws.readyState === WebSocket.OPEN) ws.send(JSON.stringify(event));
  }

  async stop() {
    if (this.heartbeat) clearInterval(this.heartbeat);
    this.heartbeat = null;
    for (const ws of this.wss?.clients ?? []) ws.close(1001, 'Companion mode off');
    this.wss?.close();
    this.wss = null;
    const server = this.server;
    this.server = null;
    this.lockedIp = null;
    if (server) {
      server.closeAllConnections?.();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
    this.opts.onClientsChanged(0);
  }

  private authorize(token: string, remote: string | undefined) {
    if (!this.token || !safeEqual(token, this.token)) return false;
    if (this.lockedIp && normalizeIp(remote) !== this.lockedIp) return false;
    return true;
  }
}

function normalizeIp(ip: string | undefined) {
  return (ip ?? '').replace(/^::ffff:/, '');
}
