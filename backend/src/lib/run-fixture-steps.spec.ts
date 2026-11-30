import { ConfigService } from '@nestjs/config';
import type { mongo } from 'mongoose';
import { runFixtureDeletesAndVerify } from '../../test/helpers/cleanup-fixture-rows';
import { runConcurrentOperations } from '../../test/helpers/run-concurrent-operations';
import {
  readFixtureCounts,
  runFixtureSteps,
} from '../../test/helpers/run-fixture-steps';
import { AiFeedbackGuardsService } from '../modules/learning-tasks/ai-feedback/services/ai-feedback-guards.service';

describe('runFixtureSteps', () => {
  it('releases a paused partner before waiting and returns the original failure', async () => {
    const events: string[] = [];
    const failure = new Error('Controlled companion failure');
    let release!: () => void;
    const paused = new Promise<void>((resolve) => {
      release = resolve;
    });
    const failSafe = setTimeout(release, 1000);
    try {
      await expect(
        runConcurrentOperations(
          [
            async () => {
              events.push('partner dispatched');
              await paused;
              events.push('partner ended');
            },
            () => {
              events.push('failure dispatched');
              throw failure;
            },
          ],
          () => {
            events.push('barrier released');
            release();
          },
        ),
      ).rejects.toBe(failure);
    } finally {
      clearTimeout(failSafe);
      release();
    }
    expect(events).toEqual([
      'partner dispatched',
      'failure dispatched',
      'barrier released',
      'partner ended',
    ]);
  });

  it('drains a failed batch before resetting the guard and closing fixtures', async () => {
    const guard = new AiFeedbackGuardsService(
      new ConfigService({ AI_FEEDBACK_MAX_CONCURRENCY: '1' }),
    );
    const events: string[] = [];
    const failure = new Error('Controlled process-once rejection');
    let finishActive!: () => void;
    const activeWork = new Promise<void>((resolve) => {
      finishActive = resolve;
    });
    const releaseDeadline = setTimeout(finishActive, 1000);

    const teardown = runFixtureSteps(
      {
        batch: () =>
          runConcurrentOperations([
            async () => {
              events.push('active dispatched');
              const release = await guard.acquire();
              events.push('active acquired');
              try {
                await activeWork;
              } finally {
                release();
                events.push('active finished');
              }
            },
            async () => {
              events.push('queued dispatched');
              const release = await guard.acquire();
              release();
              events.push('queued finished');
            },
            () => {
              events.push('failure dispatched', 'failure finished');
              throw failure;
            },
          ]),
        reset: () => events.push('guard reset'),
        cleanup: () => events.push('fixtures cleaned'),
        close: () => events.push('fixtures closed'),
      },
      'serial',
    );
    const settled = Promise.allSettled([teardown]);
    const duringFailure = [
      'active dispatched',
      'queued dispatched',
      'failure dispatched',
      'failure finished',
      'active acquired',
    ];
    try {
      await new Promise<void>((resolve) => setImmediate(resolve));
      expect(events).toEqual(duringFailure);
    } finally {
      clearTimeout(releaseDeadline);
      finishActive();
      const [result] = await settled;
      expect(result.status === 'rejected' && result.reason).toBe(failure);
    }
    expect(events).toEqual([
      ...duringFailure,
      'active finished',
      'queued finished',
      'guard reset',
      'fixtures cleaned',
      'fixtures closed',
    ]);
  });

  it('waits for both close operations before restoring the environment', async () => {
    const events: string[] = [];
    const fault = new Error('APP close failed');
    let finishIndependentClose!: () => void;
    const independentClose = new Promise<void>((resolve) => {
      finishIndependentClose = resolve;
    });

    const teardown = runFixtureSteps(
      {
        close: () =>
          runFixtureSteps(
            {
              app: () => {
                events.push('app close failed');
                throw fault;
              },
              independent: async () => {
                events.push('independent close started');
                await independentClose;
                events.push('independent close finished');
              },
            },
            'parallel',
          ),
        restore: () => events.push('environment restored'),
      },
      'serial',
    );
    const result = expect(teardown).rejects.toBe(fault);

    try {
      expect(events).toEqual(['app close failed', 'independent close started']);
    } finally {
      finishIndependentClose();
      await result;
    }
    expect(events).toEqual([
      'app close failed',
      'independent close started',
      'independent close finished',
      'environment restored',
    ]);
  });

  it('runs each remaining cleanup step and preserves all failure identities', async () => {
    const first = new Error('delete rejected');
    const second = new Error('residual check rejected');
    const events: string[] = [];

    await expect(
      runFixtureSteps(
        {
          'delete first collection': () => {
            events.push('delete first');
            return Promise.reject(first);
          },
          'delete next collection': () => events.push('delete next'),
          'verify next collection': () => {
            events.push('verify next');
            throw second;
          },
          'close connection': () => events.push('close'),
        },
        'serial',
      ),
    ).rejects.toMatchObject({
      name: 'AggregateError',
      message:
        'Fixture operations failed: delete first collection, verify next collection',
      errors: [first, second],
    });
    expect(events).toEqual([
      'delete first',
      'delete next',
      'verify next',
      'close',
    ]);
  });
});

describe('readFixtureCounts', () => {
  it('drains a paused residual read before fallback and both closes', async () => {
    const events: string[] = [];
    const failure = new Error('Feedback residual read failed');
    let finishRead!: () => void;
    let failSafe: ReturnType<typeof setTimeout> | undefined;
    const barrier = new Promise<void>((resolve, reject) => {
      finishRead = resolve;
      failSafe = setTimeout(() => reject(new Error('Read timed out')), 2000);
    });
    const teardown = runFixtureSteps(
      {
        verify: () =>
          readFixtureCounts(
            { feedback: 'feedback', submissions: 'submissions' },
            async (target) => {
              if (target === 'feedback') {
                events.push('feedback rejected');
                throw failure;
              }
              events.push('submissions dispatched');
              await barrier;
              events.push('submissions finished');
              return 0;
            },
          ),
        fallback: () => events.push('fault fixture fallback'),
        closeApp: () => events.push('app closed'),
        closeIndependent: () => events.push('independent closed'),
      },
      'serial',
    );
    const rejection = expect(teardown).rejects.toBe(failure);

    try {
      await new Promise<void>((resolve) => setImmediate(resolve));
      expect(events).toEqual(['feedback rejected', 'submissions dispatched']);
    } finally {
      clearTimeout(failSafe);
      finishRead();
      await rejection;
    }
    expect(events).toEqual([
      'feedback rejected',
      'submissions dispatched',
      'submissions finished',
      'fault fixture fallback',
      'app closed',
      'independent closed',
    ]);
  });

  it('pairs each failed count with its verification name and original error', async () => {
    const feedbackFailure = new Error('Feedback count failed');
    const submissionsFailure = new Error('Submission count failed');

    const failure = await readFixtureCounts(
      { feedback: feedbackFailure, submissions: submissionsFailure },
      (error) => Promise.reject(error),
    ).then(
      () => undefined,
      (error: unknown) => error,
    );
    if (!(failure instanceof AggregateError)) {
      throw new Error('Expected both verification failures');
    }
    expect(failure.message).toBe(
      'Fixture operations failed: feedback, submissions',
    );
    expect(failure.errors).toHaveLength(2);
    expect(failure.errors[0]).toBe(feedbackFailure);
    expect(failure.errors[1]).toBe(submissionsFailure);
  });
});

describe('runFixtureDeletesAndVerify', () => {
  it('continues scoped deletion and readback after an explicit delete rejection', async () => {
    const writer = {} as mongo.Db;
    const failure = new Error('First scoped delete rejected before dispatch');
    const events: string[] = [];
    const verify = jest.fn((deleted: boolean) => {
      expect(deleted).toBe(false);
      events.push('scoped residual readback');
    });

    await expect(
      runFixtureSteps(
        {
          cleanup: () =>
            runFixtureDeletesAndVerify(
              writer,
              {
                sessions: () => {
                  events.push('session delete rejected');
                  throw failure;
                },
                resets: () => events.push('independent reset delete ended'),
              },
              verify,
            ),
          close: () => events.push('connection closed'),
        },
        'serial',
      ),
    ).rejects.toBe(failure);

    expect(verify).toHaveBeenCalledTimes(1);
    expect(events).toEqual([
      'session delete rejected',
      'independent reset delete ended',
      'scoped residual readback',
      'connection closed',
    ]);
  });
});
