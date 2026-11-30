type ConcurrentOperation = () => unknown;

type ConcurrentResults<Operations extends readonly ConcurrentOperation[]> = {
  -readonly [Index in keyof Operations]: Awaited<ReturnType<Operations[Index]>>;
};

export async function runConcurrentOperations<
  const Operations extends readonly ConcurrentOperation[],
>(
  operations: Operations,
  releaseOnFailure?: () => void,
): Promise<ConcurrentResults<Operations>> {
  const pending = operations.map((operation) =>
    Promise.resolve().then(operation),
  );
  try {
    return (await Promise.all(pending)) as ConcurrentResults<Operations>;
  } catch (error: unknown) {
    releaseOnFailure?.();
    await Promise.allSettled(pending);
    throw error;
  }
}
