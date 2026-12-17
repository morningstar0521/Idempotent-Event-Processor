import express from 'express';
import type { AddressInfo } from 'node:net';
import { afterEach, describe, expect, it } from 'vitest';
import { FixedWindowLimiter, rateLimit } from '../../src/api/middleware/rate-limit.js';
import { errorHandler } from '../../src/api/middleware/errors.js';
import { loadConfig } from '../../src/shared/config.js';

describe('fixed-window limiter', () => {
  it('U-RL-1 allows the limit per window, then reports the seconds until reset', () => {
    let now = 1_000;
    const limiter = new FixedWindowLimiter(3, 60_000, () => now);
    expect([1, 2, 3].map(() => limiter.take('ip-a').allowed)).toEqual([true, true, true]);
    const blocked = limiter.take('ip-a');
    expect(blocked.allowed).toBe(false);
    expect(blocked.retryAfterSeconds).toBe(60);
    expect(limiter.take('ip-b').allowed).toBe(true);     // counters are per client
    now += 30_500;
    expect(limiter.take('ip-a').retryAfterSeconds).toBe(30);
    now += 30_000;                                         // next window
    expect(limiter.take('ip-a').allowed).toBe(true);
  });

  it('U-RL-2 forgets clients whose window has ended (memory stays bounded)', () => {
    let now = 0;
    const limiter = new FixedWindowLimiter(1, 1_000, () => now);
    for (let index = 0; index < 50; index += 1) limiter.take(`ip-${index}`);
    expect(limiter.size).toBe(50);
    now = 5_000;
    limiter.take('ip-new');
    expect(limiter.size).toBe(1);
  });
});

describe('rate limit middleware', () => {
  let close: (() => void) | undefined;
  afterEach(() => close?.());

  async function serve(limitPerMin: number, trustProxy: number): Promise<string> {
    const app = express();
    app.set('trust proxy', trustProxy);
    const v1 = express.Router();
    v1.use(rateLimit(limitPerMin));
    v1.post('/events', (_request, response) => response.status(202).json({ ok: true }));
    app.use('/v1', v1);
    app.use(errorHandler);
    const server = app.listen(0);
    close = () => server.close();
    await new Promise((resolve) => server.once('listening', resolve));
    return `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  }

  it('U-RL-3 answers 429 RATE_LIMITED with Retry-After after the limit', async () => {
    const base = await serve(2, 0);
    const codes = [];
    for (let index = 0; index < 3; index += 1) codes.push((await fetch(`${base}/v1/events`, { method: 'POST' })).status);
    expect(codes).toEqual([202, 202, 429]);
    const response = await fetch(`${base}/v1/events`, { method: 'POST' });
    expect(response.status).toBe(429);
    expect(Number(response.headers.get('retry-after'))).toBeGreaterThan(0);
    expect(await response.json()).toMatchObject({ error: { code: 'RATE_LIMITED', details: [] } });
  });

  it('U-RL-4 behind one trusted proxy, each X-Forwarded-For client gets its own budget', async () => {
    const base = await serve(1, 1);
    const post = (ip: string) => fetch(`${base}/v1/events`, { method: 'POST', headers: { 'X-Forwarded-For': ip } });
    expect((await post('203.0.113.1')).status).toBe(202);
    expect((await post('203.0.113.1')).status).toBe(429);
    expect((await post('203.0.113.2')).status).toBe(202);
  });

  it('U-RL-5 a limit of 0 turns the limiter off', async () => {
    const base = await serve(0, 0);
    for (let index = 0; index < 5; index += 1) expect((await fetch(`${base}/v1/events`, { method: 'POST' })).status).toBe(202);
  });
});

describe('rate limit configuration', () => {
  it('U-RL-6 is off by default and does not trust any proxy', () => {
    const loaded = loadConfig({});
    expect(loaded.RATE_LIMIT_PER_MIN).toBe(0);
    expect(loaded.TRUST_PROXY).toBe(0);
    expect(loadConfig({ RATE_LIMIT_PER_MIN: '60', TRUST_PROXY: '1' })).toMatchObject({ RATE_LIMIT_PER_MIN: 60, TRUST_PROXY: 1 });
    expect(() => loadConfig({ RATE_LIMIT_PER_MIN: '-1' })).toThrow('Invalid configuration');
  });
});
