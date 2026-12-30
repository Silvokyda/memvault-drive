import 'reflect-metadata';
import { All, Controller, Get, Inject, Module, Req, Res } from '@nestjs/common';
import { NestFactory } from '@nestjs/core';
import type { Request, Response } from 'express';
import express from 'express';
import pg from 'pg';
import { StreamableHTTPServerTransport } from '@modelcontextprotocol/sdk/server/streamableHttp.js';
import { Artifacts } from '../../../packages/core/artifacts.ts';
import { Auth } from './auth.ts';
import type { Config } from './config.ts';
import { createMcp } from './mcp.ts';
import { PgArtifacts } from './repository.ts';
import { R2Store } from './r2.ts';
import { WorkerTransfer } from './transfer.ts';

const ARTIFACTS = Symbol('ARTIFACTS');
const AUTH = Symbol('AUTH');

@Controller()
class DriveController {
  constructor(@Inject(ARTIFACTS) private readonly artifacts: Artifacts, @Inject(AUTH) private readonly auth: Auth) {}

  @Get('health')
  health() { return { status: 'ok' }; }

  @Get(['.well-known/oauth-protected-resource', '.well-known/oauth-protected-resource/mcp'])
  metadata(@Res() res: Response) {
    const data = this.auth.metadata();
    if (!data) return res.sendStatus(404);
    return res.json(data);
  }

  @All('mcp')
  async mcp(@Req() req: Request, @Res() res: Response) {
    res.setHeader('Cache-Control', 'no-store');
    const origin = req.get('origin');
    const expectedOrigin = this.auth.config.mode === 'oauth' ? new URL(this.auth.config.resource).origin : undefined;
    if (origin && origin !== expectedOrigin) return res.sendStatus(403);
    const principal = await this.auth.authenticate(req.get('authorization'));
    if (!principal) return res.setHeader('WWW-Authenticate', this.auth.challenge()).sendStatus(401);
    if (req.method !== 'POST') return res.setHeader('Allow', 'POST').sendStatus(405);
    const server = createMcp(this.artifacts, principal, this.auth.challenge());
    const transport = new StreamableHTTPServerTransport({ sessionIdGenerator: undefined, enableJsonResponse: true });
    try {
      await server.connect(transport);
      res.on('close', () => { void server.close().catch(() => undefined); });
      await transport.handleRequest(req, res, req.body);
    } catch {
      await server.close().catch(() => undefined);
      if (!res.headersSent) res.status(500).json({ jsonrpc: '2.0', id: null, error: { code: -32603, message: 'Internal server error' } });
    }
  }
}

@Module({})
class DriveModule {}

export async function createApp(config: Config) {
  const pool = new pg.Pool({ connectionString: config.databaseUrl, max: 10, connectionTimeoutMillis: 5000 });
  const store = new R2Store(config.r2);
  const auth = new Auth(config.auth);
  const service = new Artifacts(new PgArtifacts(pool), store, new WorkerTransfer(config.transfer), config.limits);
  const app = await NestFactory.create({ module: DriveModule, controllers: [DriveController], providers: [
    { provide: ARTIFACTS, useValue: service }, { provide: AUTH, useValue: auth },
    { provide: 'SHUTDOWN', useValue: { onApplicationShutdown: async () => { store.client.destroy(); await pool.end(); } } },
  ] }, { bodyParser: false, logger: ['log', 'warn', 'error'] });
  app.use(express.json({ limit: '32kb' }));
  app.enableShutdownHooks();
  return app;
}
