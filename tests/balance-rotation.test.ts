import assert from 'node:assert/strict';
import test from 'node:test';
import { collectBalanceMinute } from '../src/lib/account-observability/balance-collector';
import { readBalanceRotation, selectBalanceAccounts } from '../src/lib/account-observability/balance-rotation';

const rotation = { fixedAccountIds: new Set(['423', '425', '439']) };
const now = new Date('2026-12-04T12:00:00Z');

test('an entire rotation covers all candidates and limits the number selected per minute', () => {
  const rotating = Array.from({ length: 105 }, (_, index) => String(index + 1));
  const ids = ['439', '425', '423', ...rotating.reverse()];
  const covered = new Set<string>();
  for (let index = 0; index < 21; index++) {
    const selected = selectBalanceAccounts(ids, new Date(now.getTime() + index * 60_000), rotation);
    assert.equal(selected.size, 8);
    for (const id of rotation.fixedAccountIds) assert.ok(selected.has(id));
    for (const id of selected) covered.add(id);
    assert.deepEqual(selected, selectBalanceAccounts([...ids].reverse(), new Date(now.getTime() + index * 60_000), rotation));
  }
  assert.equal(covered.size, 108);
  assert.deepEqual([...selectBalanceAccounts(['423', '7'], now, rotation)].sort(), ['423', '7']);
});

test('balance rotation is opt-in and rejects malformed or excessive fixed account IDs', () => {
  assert.equal(readBalanceRotation(undefined), undefined);
  assert.equal(readBalanceRotation(''), undefined);
  for (const invalid of ['423,0', '423,423', '423,425,439,440', 'foo', '1,']) {
    assert.throws(() => readBalanceRotation(invalid), /MONITOR_BALANCE_FIXED_ACCOUNT_IDS/);
  }
  assert.deepEqual(readBalanceRotation('423,425,439'), rotation);
});

test('a partial timeout preserves successful fields and does not write unselected accounts', async () => {
  const ids = ['423', '425', '439', '1', '2', '3', '4', '5', '6'];
  const controller = new AbortController();
  const pending = collectBalanceMinute(now, {
    loadActiveAccounts: async () => ids.map((sourceAccountId) => ({id:Number(sourceAccountId),sourceAccountId})),
    loadCredentials: async () => ids.map((sourceAccountId) => ({sourceAccountId,baseUrl:'https://example.com',apiKey:'fixture'})),
    probe: async (credential, signal) => {
      if (credential.sourceAccountId === '423') return { balanceUsd: 4, keyUsedUsd: 2, keyStandardUsd: 1 };
      return new Promise((resolve) => signal?.addEventListener('abort', () => resolve(null), { once:true }));
    },
    rateProbe: async () => 2,
    estimateRate: async () => 1.5,
    write: async (_bucket, rows) => {
      assert.equal(rows.length, 8);
      assert.equal(rows.find((row) => row.accountId === 423)?.balanceUsd, 4);
      assert.equal(rows.find((row) => row.accountId === 423)?.upstreamEstimatedRateMultiplier, 1.5);
      assert.equal(rows.find((row) => row.accountId === 425)?.upstreamRateMultiplier, 2);
    },
  }, {rotation, signal:controller.signal});
  setTimeout(() => controller.abort(), 10);
  assert.equal((await pending).succeeded, 1);
});

test('the cron handler preserves successful snapshot data when a probe reaches its deadline', async (t) => {
  const { createCollectionHandler } = await import('../src/lib/account-observability/collect-route');
  const { isPublicBalanceAddress } = await import('../src/lib/account-observability/balance-https');
  const priorSecret = process.env.CRON_SECRET;
  process.env.CRON_SECRET = 'rotation-fixture';
  t.after(() => {
    if (priorSecret === undefined) delete process.env.CRON_SECRET;
    else process.env.CRON_SECRET = priorSecret;
  });
  for (const address of ['127.0.0.1', '192.168.1.2', '100.64.0.1', '169.254.1.1', '203.0.113.2']) {
    assert.equal(isPublicBalanceAddress(address, 4), false);
  }
  for (const address of ['::1', '::ffff:127.0.0.1', 'fe80::1', '2001:db8::1']) {
    assert.equal(isPublicBalanceAddress(address, 6), false);
  }
  assert.equal(isPublicBalanceAddress('8.8.8.8', 4), true);
  const ids = ['423', '425'];
  const controller = new AbortController();
  let storedBalance: number | null = null;
  let observedAbort = false;
  const handler = createCollectionHandler(async () => {
    const timeout = setTimeout(() => controller.abort(), 15);
    try {
      const result = await collectBalanceMinute(now, {
        loadActiveAccounts: async () => ids.map(sourceAccountId => ({ id: Number(sourceAccountId), sourceAccountId })),
        loadCredentials: async () => ids.map(sourceAccountId => ({ sourceAccountId, baseUrl: 'https://example.com', apiKey: 'fixture' })),
        probe: async (credential, signal) => {
          if (credential.sourceAccountId === '423') return { balanceUsd: 7, keyUsedUsd: null, keyStandardUsd: null };
          return new Promise(resolve => signal?.addEventListener('abort', () => {
            observedAbort = true;
            resolve(null);
          }, { once: true }));
        },
        write: async (_bucket, rows) => { storedBalance = rows[0].balanceUsd; },
      }, { rotation, signal: controller.signal });
      return { skipped: false, readCount: 2, ignoredCount: 0, writeCount: result.succeeded };
    } finally {
      clearTimeout(timeout);
    }
  });
  const url = 'http://127.0.0.1/api/cron/collect';
  assert.equal((await handler(new Request(url))).status, 401);
  const response = await handler(new Request(url, { headers: { authorization: 'Bearer rotation-fixture' } }));
  const data = await response.json();
  assert.equal(response.status, 200);
  assert.ok(data.elapsedMs < 1_000);
  assert.ok(observedAbort);
  assert.equal(storedBalance, 7);
  assert.equal(data.accountObservability.writeCount, 1);
});
