import { existsSync } from 'node:fs';
import { createServer, type Server as HttpServer } from 'node:http';
import { dirname, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { randomUUID } from 'node:crypto';
import express, { type Express } from 'express';
import { Server, type Socket } from 'socket.io';
import {
  PasscodeGuard,
  isLoopbackIp,
  renderGatePageHtml,
} from './auth';
import { DEFAULT_MAX_ROOMS, RoomLimitError, RoomManager } from './manager';
import type { Intent, Room, RoomTimings } from './room';

export interface AppHandle {
  app: Express;
  http: HttpServer;
  io: Server;
  manager: RoomManager;
  close(): Promise<void>;
}

export interface CreateAppOptions {
  clientDist?: string;
  timings?: Partial<RoomTimings>;
  maxRooms?: number;
  passcode?: string;
  authMaxAttempts?: number;
  authLockoutMs?: number;
}

const MAX_NAME_LENGTH = 12;
const SOCKET_CREATE_LIMIT = { max: 3, windowMs: 10_000 };
const SOCKET_JOIN_LIMIT = { max: 10, windowMs: 10_000 };

function createSlidingLimiter(max: number, windowMs: number): () => boolean {
  const hits: number[] = [];
  return () => {
    const now = Date.now();
    while (hits.length > 0 && now - hits[0] >= windowMs) {
      hits.shift();
    }
    if (hits.length >= max) {
      return false;
    }
    hits.push(now);
    return true;
  };
}

function parsePositiveInt(raw: string | undefined, fallback: number): number {
  if (!raw) {
    return fallback;
  }

  const parsed = Number(raw);
  return Number.isInteger(parsed) && parsed > 0 ? parsed : fallback;
}

function sanitizeName(value: unknown): string {
  if (typeof value !== 'string') {
    return '玩家';
  }

  const cleaned = value.trim().slice(0, MAX_NAME_LENGTH);
  return cleaned === '' ? '玩家' : cleaned;
}

/**
 * Build the whole online service: HTTP app + Socket.IO + room manager. In
 * production the same process also serves the built client, so one port
 * carries everything (no mixed-content issues, one thing to tunnel).
 */
export function createApp(options: CreateAppOptions = {}): AppHandle {
  const app = express();
  const http = createServer(app);
  const io = new Server(http, {
    cors: { origin: true },
    maxHttpBufferSize: 16 * 1024,
  });
  const manager = new RoomManager(options.timings, options.maxRooms ?? DEFAULT_MAX_ROOMS);
  const auth = new PasscodeGuard({
    passcode: options.passcode,
    maxAttempts: options.authMaxAttempts,
    lockoutMs: options.authLockoutMs,
  });

  app.disable('x-powered-by');
  app.use(express.json({ limit: '4kb' }));

  app.get('/api/health', (req, res) => {
    if (
      auth.enabled &&
      !isLoopbackIp(req.socket.remoteAddress) &&
      !auth.isAuthorizedCookie(req.headers.cookie)
    ) {
      res.status(401).json({ error: 'AUTH_REQUIRED' });
      return;
    }

    res.json({ ok: true, rooms: manager.size, maxRooms: manager.maxRooms });
  });

  app.post('/api/auth/login', (req, res) => {
    const body = req.body as { passcode?: unknown } | undefined;
    const result = auth.attemptLogin(req.socket.remoteAddress, body?.passcode);

    if (result.ok) {
      res.setHeader('Set-Cookie', result.setCookie);
      res.json({ ok: true });
      return;
    }

    if (result.status === 429) {
      res.setHeader('Retry-After', String(result.retryAfterSec));
      res.status(429).json({ error: result.message, retryAfterSec: result.retryAfterSec });
      return;
    }

    res.status(401).json({ error: result.message, remaining: result.remaining });
  });

  app.post('/api/auth/logout', (_req, res) => {
    res.setHeader('Set-Cookie', auth.buildClearCookieHeader());
    res.json({ ok: true });
  });

  if (auth.enabled) {
    app.use((req, res, next) => {
      if (auth.isAuthorizedCookie(req.headers.cookie)) {
        next();
        return;
      }

      if (req.path.startsWith('/api/')) {
        res.status(401).json({ error: 'AUTH_REQUIRED' });
        return;
      }

      const acceptsHtml = (req.headers.accept ?? '').includes('text/html');
      if (req.method === 'GET' && (req.path === '/' || acceptsHtml)) {
        res.status(200).type('html').setHeader('Cache-Control', 'no-store').send(renderGatePageHtml());
        return;
      }

      res.status(401).end();
    });

    io.use((socket, next) => {
      if (auth.isAuthorizedCookie(socket.handshake.headers.cookie)) {
        next();
        return;
      }

      next(new Error('AUTH_REQUIRED'));
    });
  }

  if (options.clientDist && existsSync(options.clientDist)) {
    app.use(express.static(options.clientDist));

    // SPA fallback: unknown GET paths that are neither API nor the socket
    // endpoint serve the shell page. (Express 5 dropped the '*' route.)
    app.use((req, res, next) => {
      if (req.method !== 'GET' || req.path.startsWith('/api') || req.path.startsWith('/socket.io')) {
        next();
        return;
      }

      res.sendFile(resolve(options.clientDist!, 'index.html'));
    });
  }

  io.on('connection', (socket: Socket) => {
    const allowCreate = createSlidingLimiter(SOCKET_CREATE_LIMIT.max, SOCKET_CREATE_LIMIT.windowMs);
    const allowJoin = createSlidingLimiter(SOCKET_JOIN_LIMIT.max, SOCKET_JOIN_LIMIT.windowMs);

    const roomOf = (): Room | undefined => {
      const roomId = socket.data?.roomId;
      return typeof roomId === 'string' ? manager.get(roomId) : undefined;
    };

    socket.on('room:create', (payload: { name?: unknown } | undefined, ack?: (r: unknown) => void) => {
      if (!allowCreate()) {
        ack?.({ error: '创建房间过于频繁，请稍后再试' });
        return;
      }

      let room: Room;
      try {
        room = manager.create();
      } catch (err) {
        if (err instanceof RoomLimitError) {
          ack?.({ error: err.message });
          return;
        }
        throw err;
      }

      socket.data.name = sanitizeName(payload?.name);
      const playerId = randomUUID();
      socket.join(room.id);
      room.attach(socket, playerId);
      ack?.({ roomId: room.id, playerId });
    });

    socket.on(
      'room:join',
      (
        payload: { roomId?: unknown; name?: unknown; playerId?: unknown } | undefined,
        ack?: (r: unknown) => void,
      ) => {
        if (!allowJoin()) {
          ack?.({ error: '加入房间过于频繁，请稍后再试' });
          return;
        }

        const roomId = typeof payload?.roomId === 'string' ? payload.roomId : '';
        const room = manager.get(roomId);

        if (!room) {
          ack?.({ error: '房间不存在或已关闭' });
          return;
        }

        const knownPlayerId = typeof payload?.playerId === 'string' && payload.playerId ? payload.playerId : null;
        socket.data.name = sanitizeName(payload?.name);
        let playerId = knownPlayerId ?? randomUUID();

        // Identity without accounts: a joiner carrying no seat in this room
        // adopts the seat of a disconnected player with the same name, so a
        // closed-tab "dead seat" comes back to life with its stats instead
        // of blocking the table forever.
        if (!room.hasSeat(playerId)) {
          playerId = room.findReadoptablePlayerId(socket.data.name) ?? playerId;
        }

        socket.join(room.id);
        room.attach(socket, playerId);
        ack?.({ roomId: room.id, playerId });
      },
    );

    socket.on('intent', (intent: Intent | undefined) => {
      if (!intent || typeof intent.type !== 'string') {
        return;
      }

      roomOf()?.handleIntent(socket, intent);
    });

    socket.on('room:kick', (payload: { seatIndex?: unknown } | undefined) => {
      roomOf()?.handleKick(socket, payload?.seatIndex);
    });

    socket.on('chat', (payload: { text?: unknown } | undefined) => {
      roomOf()?.handleChat(socket, payload?.text);
    });

    socket.on('disconnect', () => {
      const roomId = socket.data?.roomId;

      if (typeof roomId === 'string') {
        manager.get(roomId)?.detach(socket);
      }
    });
  });

  manager.startGc();

  return {
    app,
    http,
    io,
    manager,
    close: async () => {
      manager.disposeAll();
      await new Promise<void>((resolvePromise) => {
        io.close(() => resolvePromise());
      });
      await new Promise<void>((resolvePromise) => {
        http.close(() => resolvePromise());
      });
    },
  };
}

function main(): void {
  const here = dirname(fileURLToPath(import.meta.url));
  const clientDist = resolve(here, '../../client/dist');
  const host = (process.env.HOST ?? '0.0.0.0').trim() || '0.0.0.0';
  const port = parsePositiveInt(process.env.PORT, 3000);
  const maxRooms = parsePositiveInt(process.env.MAX_ROOMS, DEFAULT_MAX_ROOMS);
  const passcode = (process.env.ACCESS_PASSCODE ?? '').trim() || undefined;
  const authMaxAttempts = process.env.AUTH_MAX_ATTEMPTS
    ? parsePositiveInt(process.env.AUTH_MAX_ATTEMPTS, 5)
    : undefined;
  const authLockoutMs = process.env.AUTH_LOCKOUT_MS
    ? parsePositiveInt(process.env.AUTH_LOCKOUT_MS, 15 * 60 * 1000)
    : undefined;

  const handle = createApp({
    clientDist: existsSync(clientDist) ? clientDist : undefined,
    maxRooms,
    passcode,
    authMaxAttempts,
    authLockoutMs,
  });

  handle.http.listen(port, host, () => {
    const serving = existsSync(clientDist) ? '页面 + WebSocket' : '仅 WebSocket（未找到 client/dist，前端请用 vite dev）';
    const gateStatus = passcode ? '已启用暗号门禁' : '未启用暗号门禁';
    console.log(
      `[blackjack] 服务已启动: http://${host}:${port} （${serving}，房间上限 ${maxRooms}，${gateStatus}）`,
    );
  });

  let shuttingDown = false;
  const shutdown = (signal: string) => {
    if (shuttingDown) {
      return;
    }
    shuttingDown = true;
    console.log(`[blackjack] 收到 ${signal}，正在关闭服务...`);
    const forceTimer = setTimeout(() => process.exit(0), 5_000);
    forceTimer.unref?.();
    void handle.close().finally(() => {
      clearTimeout(forceTimer);
      process.exit(0);
    });
  };

  process.on('SIGTERM', () => shutdown('SIGTERM'));
  process.on('SIGINT', () => shutdown('SIGINT'));
}

const isDirectRun = Boolean(
  process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href,
);

if (isDirectRun) {
  main();
}
