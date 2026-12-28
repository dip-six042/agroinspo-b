// A MongoDB to test against: MONGODB_TEST_URI if set (must be a throwaway replica set), otherwise a temporary one
// started on this computer (the first run downloads it, about 85 MB).
export async function testMongo() {
  if (process.env.MONGODB_TEST_URI) return { uri: process.env.MONGODB_TEST_URI, stop: async () => {} };
  const { MongoMemoryReplSet } = await import('mongodb-memory-server-core');
  const s = await MongoMemoryReplSet.create({ replSet: { count: 1, storageEngine: 'wiredTiger', args: ['--setParameter', 'enableTestCommands=1'] } });
  return { uri: s.getUri(), stop: () => s.stop(), server: s };
}
