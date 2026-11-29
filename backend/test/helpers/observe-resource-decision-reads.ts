import { type mongo, Types } from 'mongoose';

type TargetCollection = {
  findOne(
    filter: mongo.Filter<mongo.Document>,
    options?: mongo.FindOptions,
  ): Promise<mongo.Document | null>;
};

export function observeResourceDecisionReads(
  collection: TargetCollection,
  targetId: Types.ObjectId,
  stale?: mongo.Document,
) {
  const findOne = collection.findOne.bind(
    collection,
  ) as TargetCollection['findOne'];
  const reads: {
    preference: string;
    simulated: boolean;
    name: string | null;
    status: string | null;
  }[] = [];
  const spy = jest
    .spyOn(collection, 'findOne')
    .mockImplementation(async (filter, options) => {
      if (
        !(filter._id instanceof Types.ObjectId) ||
        !filter._id.equals(targetId)
      ) {
        return findOne(filter, options);
      }
      const chosen = options?.readPreference;
      const preference =
        (typeof chosen === 'string' ? chosen : chosen?.mode) ?? 'default';
      const simulated = stale !== undefined && preference !== 'primary';
      const row = simulated ? { ...stale } : await findOne(filter, options);
      reads.push({
        preference,
        simulated,
        name: typeof row?.name === 'string' ? row.name : null,
        status: typeof row?.status === 'string' ? row.status : null,
      });
      return row;
    });
  return { reads, restore: () => spy.mockRestore() };
}
