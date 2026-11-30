import type { mongo } from 'mongoose';
import { assertAuthTestWritesConfirmed } from './auth-test-writes';
import { deleteFixtureRows } from './delete-fixture-rows';
import { readFixtureCounts, runFixtureSteps } from './run-fixture-steps';

type FixtureRows = readonly [collection: string, filter: mongo.Document];

export async function runFixtureDeletesAndVerify(
  writer: mongo.Db,
  deletions: Readonly<Record<string, () => unknown>>,
  verify: (deleted: boolean) => unknown,
): Promise<void> {
  let allowDeletes = true;
  let deleted = false;
  const steps = Object.fromEntries(
    Object.entries(deletions).map(([name, operation]) => [
      name,
      async () => {
        if (!allowDeletes) return;
        try {
          await operation();
        } catch (error) {
          try {
            assertAuthTestWritesConfirmed(writer);
          } catch {
            allowDeletes = false;
          }
          throw error;
        }
      },
    ]),
  );
  await runFixtureSteps(
    {
      delete: async () => {
        await runFixtureSteps(steps, 'serial');
        deleted = true;
      },
      verify: () => verify(deleted),
    },
    'serial',
  );
}

export async function cleanupFixtureRows(
  writer: mongo.Db,
  reader: mongo.Db,
  targets: Readonly<Record<string, FixtureRows>>,
  label: string,
): Promise<void> {
  const readOptions = () => ({
    readPreference: 'primary' as const,
    signal: AbortSignal.timeout(5000),
  });
  const deletions = Object.fromEntries(
    Object.entries(targets).map(([name, [collection, filter]]) => [
      name,
      async () => {
        const rows = await reader
          .collection(collection)
          .find(filter, { ...readOptions(), projection: { _id: 1 } })
          .toArray();
        if (!rows.length) return;
        await deleteFixtureRows(
          writer,
          collection,
          { ...filter, _id: { $in: rows.map(({ _id }) => _id) } },
          0,
        );
      },
    ]),
  );
  await runFixtureDeletesAndVerify(writer, deletions, async (deleted) => {
    const residual = await readFixtureCounts(targets, ([collection, filter]) =>
      reader.collection(collection).countDocuments(filter, readOptions()),
    );
    console.info(`${label} scoped residual`, residual);
    if (deleted && Object.values(residual).some((count) => count !== 0)) {
      throw new Error(`${label} fixture cleanup left owned rows`);
    }
  });
}
