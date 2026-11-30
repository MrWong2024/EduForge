type FixtureStep = () => unknown;

export async function runFixtureSteps(
  steps: Record<string, FixtureStep>,
  mode: 'parallel' | 'serial',
): Promise<void> {
  const operations = Object.entries(steps);
  const attempt = async ([operation, step]: [string, FixtureStep]) => {
    try {
      await step();
    } catch (error: unknown) {
      return { operation, error };
    }
  };

  const results: Awaited<ReturnType<typeof attempt>>[] = [];
  if (mode === 'parallel') {
    results.push(...(await Promise.all(operations.map(attempt))));
  } else {
    for (const operation of operations) results.push(await attempt(operation));
  }

  const failures = results.filter((result) => result !== undefined);
  if (failures.length === 1) throw failures[0].error;
  if (failures.length > 1) {
    throw new AggregateError(
      failures.map(({ error }) => error),
      `Fixture operations failed: ${failures.map(({ operation }) => operation).join(', ')}`,
    );
  }
}

export async function readFixtureCounts<T>(
  targets: Readonly<Record<string, T>>,
  count: (target: T) => Promise<number>,
): Promise<Record<string, number>> {
  const residual: Record<string, number> = {};
  const steps = Object.fromEntries(
    Object.entries(targets).map(
      ([name, target]) =>
        [
          name,
          async () => {
            residual[name] = await count(target);
          },
        ] as const,
    ),
  );
  await runFixtureSteps(steps, 'parallel');
  return residual;
}
