import { describe, expect, it } from 'vitest';
import { sweepOnce } from '../../src/relay/sweeper.js';

const stale = [
  { id: 'event-1', type: 'payment.captured' },
  { id: 'event-2', type: 'payout.requested' },
];

function fakePool() {
  const client = {
    query: async (text: string) => {
      if (text.includes('pg_try_advisory_lock')) return { rows: [{ locked: true }] };
      if (text.startsWith('UPDATE events')) return { rowCount: stale.length, rows: stale };
      return { rowCount: 0, rows: [] };
    },
    release: () => undefined,
  };
  return { connect: async () => client } as never;
}

type ExecResult = [Error | null, unknown][] | null;

function fakeRedis(execResult?: (commands: unknown[][]) => ExecResult) {
  const directXadds: unknown[][] = [];
  const transactions: unknown[][][] = [];
  const redisClient = {
    xadd: async (...args: unknown[]) => {
      directXadds.push(args);
      return '1-0';
    },
    multi: () => {
      const commands: unknown[][] = [];
      const tx = {
        xadd: (...args: unknown[]) => {
          commands.push(args);
          return tx;
        },
        exec: async () => {
          transactions.push(commands);
          return execResult ? execResult(commands) : commands.map(() => [null, '1-0']);
        },
      };
      return tx;
    },
  } as never;
  return { redisClient, directXadds, transactions };
}

describe('sweeper fan-out', () => {
  it('U-SWEEP-FAN-1 re-delivers to events:stream only when the fan-out stream is unset', async () => {
    const redis = fakeRedis();
    expect(await sweepOnce({ redisClient: redis.redisClient, poolClient: fakePool(), fanoutStream: undefined })).toBe(2);
    expect(redis.transactions).toEqual([]);
    expect(redis.directXadds).toEqual([
      ['events:stream', '*', 'event_id', 'event-1', 'type', 'payment.captured'],
      ['events:stream', '*', 'event_id', 'event-2', 'type', 'payout.requested'],
    ]);
  });

  it('U-SWEEP-FAN-2 re-delivers to both streams in one MULTI per event when the fan-out stream is set', async () => {
    const redis = fakeRedis();
    expect(
      await sweepOnce({ redisClient: redis.redisClient, poolClient: fakePool(), fanoutStream: 'events:fanout', fanoutMaxlen: 5000 }),
    ).toBe(2);
    expect(redis.directXadds).toEqual([]);
    expect(redis.transactions).toEqual([
      [
        ['events:stream', '*', 'event_id', 'event-1', 'type', 'payment.captured'],
        ['events:fanout', 'MAXLEN', '~', '5000', '*', 'event_id', 'event-1', 'type', 'payment.captured'],
      ],
      [
        ['events:stream', '*', 'event_id', 'event-2', 'type', 'payout.requested'],
        ['events:fanout', 'MAXLEN', '~', '5000', '*', 'event_id', 'event-2', 'type', 'payout.requested'],
      ],
    ]);
  });

  it('U-SWEEP-FAN-3 keeps sweeping the other events when one MULTI fails', async () => {
    let calls = 0;
    const redis = fakeRedis((commands) => {
      calls += 1;
      return commands.map((_, index) => [calls === 1 && index === 1 ? new Error('WRONGTYPE') : null, '1-0']);
    });
    expect(await sweepOnce({ redisClient: redis.redisClient, poolClient: fakePool(), fanoutStream: 'events:fanout' })).toBe(2);
    expect(redis.transactions).toHaveLength(2);
  });
});
