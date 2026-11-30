import { ConfigService } from '@nestjs/config';
import { runConcurrentOperations } from '../../test/helpers/run-concurrent-operations';
import { runFixtureSteps } from '../../test/helpers/run-fixture-steps';
import { AiFeedbackGuardsService } from '../modules/learning-tasks/ai-feedback/services/ai-feedback-guards.service';

describe('runFixtureSteps', () => {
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
