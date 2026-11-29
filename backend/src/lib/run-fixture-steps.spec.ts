import { runFixtureSteps } from '../../test/helpers/run-fixture-steps';

describe('runFixtureSteps', () => {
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
