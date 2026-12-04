import { createHash } from 'node:crypto';
import type { Prisma } from '@prisma/client';
import { createBalanceHttpsFetch, type BalanceProbeStatus } from './balance-https';
import { selectBalanceAccounts, type BalanceRotation } from './balance-rotation';
import { prisma } from '../db';
import { minuteBucket } from './metrics';
import {
  queryUpstreamBalanceCredentialRows,
  type ReadonlyClient,
} from './sub2api-readonly';
import { openNewApiAccessToken } from './balance-credential-config';
import {
  estimateUpstreamRateMultiplier,
  queryConfiguredUpstreamUsageSnapshot,
  queryUpstreamRateMultiplier,
  type ConfiguredUpstreamBalanceCredential,
  type UpstreamUsageSnapshot,
} from './upstream-balance';

export interface BalanceCredential extends ConfiguredUpstreamBalanceCredential {
  sourceAccountId: string;
}

interface ActiveAccount {
  id: number;
  sourceAccountId: string;
}

interface BalanceMinuteWrite {
  accountId: number;
  balanceUsd: number | null;
  upstreamKeyUsedUsd: number | null;
  upstreamKeyStandardUsd: number | null;
  upstreamRateMultiplier: number | null;
  upstreamEstimatedRateMultiplier: number | null;
  upstreamRateSource: 'api' | 'estimated' | null;
}

export interface BalanceCollectorDependencies {
  loadActiveAccounts: () => Promise<ActiveAccount[]>;
  loadCredentials: () => Promise<BalanceCredential[]>;
  probe: (credential: BalanceCredential, signal?: AbortSignal) => Promise<UpstreamUsageSnapshot | null>;
  rateProbe?: (credential: BalanceCredential, signal?: AbortSignal) => Promise<number | null>;
  estimateRate?: (accountId: number, bucketStart: Date, snapshot: UpstreamUsageSnapshot, sourceAccountId: string) => Promise<number | null>;
  recordResult?: (sourceAccountId: string, hasBalance: boolean, hasRate: boolean) => void;
  write: (bucketStart: Date, rows: BalanceMinuteWrite[]) => Promise<void>;
  concurrency?: number;
}

interface BalanceCycle {
  rotation: BalanceRotation;
  signal: AbortSignal;
}

export async function collectBalanceMinute(now: Date, dependencies: BalanceCollectorDependencies, cycle?: BalanceCycle) {
  const [accounts, credentials] = await Promise.all([
    dependencies.loadActiveAccounts(),
    dependencies.loadCredentials(),
  ]);
  const credentialsBySourceId = new Map(credentials.map((item) => [item.sourceAccountId, item]));
  const selected = cycle ? selectBalanceAccounts(
    accounts.filter((account) => credentialsBySourceId.has(account.sourceAccountId)).map((account) => account.sourceAccountId),
    now,
    cycle.rotation,
  ) : undefined;
  const selectedAccounts = selected ? accounts.filter((account) => selected.has(account.sourceAccountId)) : accounts;
  const rows: BalanceMinuteWrite[] = selectedAccounts.map((account) => ({
    accountId: account.id,
    balanceUsd: null,
    upstreamKeyUsedUsd: null,
    upstreamKeyStandardUsd: null,
    upstreamRateMultiplier: null,
    upstreamEstimatedRateMultiplier: null,
    upstreamRateSource: null,
  }));
  const tasks = selectedAccounts.flatMap((account, index) => {
    const credential = credentialsBySourceId.get(account.sourceAccountId);
    return credential ? [{ credential, index }] : [];
  });
  const bucketStart = new Date(minuteBucket(now).getTime() - 60_000);
  const estimate = dependencies.estimateRate;
  async function recordEstimate(row: BalanceMinuteWrite, sourceAccountId: string) {
    if (!estimate || row.upstreamKeyUsedUsd == null) return;
    const estimated = await estimate(row.accountId, bucketStart, {
      balanceUsd: row.balanceUsd,
      keyUsedUsd: row.upstreamKeyUsedUsd,
      keyStandardUsd: row.upstreamKeyStandardUsd,
    }, sourceAccountId).catch(() => null);
    if (estimated == null || !Number.isFinite(estimated)) return;
    row.upstreamEstimatedRateMultiplier = estimated;
    if (row.upstreamRateMultiplier == null) {
      row.upstreamRateMultiplier = estimated;
      row.upstreamRateSource = 'estimated';
    }
  }

  let cursor = 0;
  const workers = Array.from({ length: Math.min(Math.max(1, dependencies.concurrency ?? 8), tasks.length) }, async () => {
    while (!cycle?.signal.aborted && cursor < tasks.length) {
      const { credential, index } = tasks[cursor++];
      const row = rows[index];
      await Promise.all([
        Promise.resolve().then(() => dependencies.probe(credential, cycle?.signal)).catch(() => null).then(async (snapshot) => {
          row.balanceUsd = snapshot?.balanceUsd != null && Number.isFinite(snapshot.balanceUsd) ? snapshot.balanceUsd : null;
          row.upstreamKeyUsedUsd = snapshot?.keyUsedUsd != null && Number.isFinite(snapshot.keyUsedUsd) ? snapshot.keyUsedUsd : null;
          row.upstreamKeyStandardUsd = snapshot?.keyStandardUsd != null && Number.isFinite(snapshot.keyStandardUsd) ? snapshot.keyStandardUsd : null;
          if (cycle) await recordEstimate(row, credential.sourceAccountId);
        }),
        Promise.resolve().then(() => dependencies.rateProbe?.(credential, cycle?.signal)).catch(() => null).then((rate) => {
          if (rate == null || !Number.isFinite(rate)) return;
          row.upstreamRateMultiplier = rate;
          row.upstreamRateSource = 'api';
        }),
      ]);
    }
  });
  await Promise.all(workers);
  if (!cycle && estimate) {
    await Promise.all(rows.map((row, index) => recordEstimate(row, selectedAccounts[index].sourceAccountId)));
  }
  await dependencies.write(bucketStart, rows);
  for (const [index, row] of rows.entries()) {
    dependencies.recordResult?.(selectedAccounts[index].sourceAccountId, row.balanceUsd != null, row.upstreamRateMultiplier != null);
  }
  const succeeded = rows.filter((row) => row.balanceUsd != null).length;
  return { attempted: tasks.length, succeeded, unavailable: rows.length - succeeded };
}

export async function runUpstreamBalanceCollection(
  now: Date, readClient: ReadonlyClient, rotation?: BalanceRotation, cycleStartedAt = Date.now(),
) {
  if (!rotation) return collectProductionBalance(now, readClient);
  const remainingMs = Math.min(20_000, Math.max(0, 40_000 - (Date.now() - cycleStartedAt)));
  if (!remainingMs) {
    console.warn(JSON.stringify({ event: 'upstream_balance_rotation', status: 'budget_exhausted' }));
    return;
  }
  const signal = AbortSignal.timeout(remainingMs);
  return prisma.$transaction(async (transaction) => {
    const [lock] = await transaction.$queryRaw<Array<{ acquired: boolean }>>`
      SELECT pg_try_advisory_xact_lock(208726012, 1) AS acquired
    `;
    if (!lock?.acquired) {
      console.info(JSON.stringify({ event: 'upstream_balance_rotation', status: 'busy' }));
      return;
    }
    await transaction.$executeRaw`SET LOCAL statement_timeout = '2s'`;
    await transaction.$executeRaw`SET LOCAL lock_timeout = '500ms'`;
    return collectProductionBalance(now, readClient, transaction, { rotation, signal });
  }, { maxWait: 2_000, timeout: remainingMs + 10_000 });
}

async function collectProductionBalance(
  now: Date, readClient: ReadonlyClient, db: Prisma.TransactionClient = prisma, cycle?: BalanceCycle,
) {
  const startedAt = Date.now();
  const throttles = new Map<string, { until: number; previous: number }>();
  const transports = new Map<string, ReturnType<typeof createBalanceHttpsFetch>>();
  const outcomes = new Map<string, Set<BalanceProbeStatus>>();
  const fields: Array<{ accountId: string; balance: boolean; rate: boolean }> = [];
  function transport(credential: BalanceCredential, signal?: AbortSignal) {
    if (!signal) return undefined;
    const id = credential.sourceAccountId;
    const existing = transports.get(id);
    if (existing) return existing;
    const fingerprint = createHash('sha256').update(credential.baseUrl).digest('hex');
    const key = `balance-probe-retry:${id}:${fingerprint}`;
    const throttle = throttles.get(key) ?? { until: 0, previous: 0 };
    throttles.set(key, throttle);
    const statuses = new Set<BalanceProbeStatus>();
    outcomes.set(id, statuses);
    const fetchImpl = createBalanceHttpsFetch(credential.baseUrl, signal, (status) => statuses.add(status), throttle);
    transports.set(id, fetchImpl);
    return fetchImpl;
  }

  const result = await collectBalanceMinute(now, {
    loadActiveAccounts: () => db.sub2ApiAccount.findMany({
      where: { syncState: 'ACTIVE' },
      select: { id: true, sourceAccountId: true },
    }),
    loadCredentials: async () => {
      const [upstreamCredentials, localConfigs, retrySettings] = await Promise.all([
        queryUpstreamBalanceCredentialRows<BalanceCredential>(readClient),
        db.accountBalanceCredential.findMany({
          select: {
            mode: true,
            newApiUserId: true,
            newApiAccessTokenCiphertext: true,
            account: { select: { sourceAccountId: true } },
          },
        }),
        cycle ? db.setting.findMany({ where: { key: { startsWith: 'balance-probe-retry:' } } }) : [],
      ]);
      for (const setting of retrySettings) {
        const until = Number(setting.value);
        if (Number.isFinite(until) && until > Date.now()) throttles.set(setting.key, { until, previous: until });
      }
      const configsBySourceId = new Map(localConfigs.map((config) => [config.account.sourceAccountId, config]));
      return upstreamCredentials.map((credential) => {
        const config = configsBySourceId.get(credential.sourceAccountId);
        return {
          ...credential,
          mode: config?.mode.toLowerCase() as BalanceCredential['mode'] ?? 'auto',
          newApiUserId: config?.newApiUserId,
          newApiAccessToken: config?.newApiAccessTokenCiphertext
            ? openNewApiAccessToken(config.newApiAccessTokenCiphertext)
            : null,
        };
      });
    },
    probe: (credential, signal) => queryConfiguredUpstreamUsageSnapshot(credential, transport(credential, signal)),
    rateProbe: (credential, signal) => queryUpstreamRateMultiplier(credential, transport(credential, signal)),
    recordResult: cycle ? (accountId, balance, rate) => {
      fields.push({ accountId, balance, rate });
      const status = outcomes.get(accountId);
      if ((!balance || !rate) && status?.size === 0) status.add('unsupported');
    } : undefined,
    estimateRate: async (accountId, bucketStart, snapshot, sourceAccountId) => {
      const historyMinutes = cycle && !cycle.rotation.fixedAccountIds.has(sourceAccountId) ? 30 : 15;
      const historyStart = new Date(bucketStart.getTime() - historyMinutes * 60_000);
      const previous = await db.accountMetricMinute.findFirst({
        where: {
          accountId,
          bucketStart: { gte: historyStart, lt: bucketStart },
          upstreamKeyUsedUsd: { not: null },
        },
        orderBy: { bucketStart: 'asc' },
        select: { bucketStart: true, upstreamKeyUsedUsd: true, upstreamKeyStandardUsd: true },
      });
      if (previous?.upstreamKeyUsedUsd == null || snapshot.keyUsedUsd == null) return null;
      let baseBilledUsd: number;
      if (previous.upstreamKeyStandardUsd != null && snapshot.keyStandardUsd != null) {
        baseBilledUsd = snapshot.keyStandardUsd - Number(previous.upstreamKeyStandardUsd);
      } else {
        const minutes = await db.accountMetricMinute.findMany({
          where: { accountId, bucketStart: { gt: previous.bucketStart, lte: bucketStart } },
          orderBy: { bucketStart: 'asc' },
          select: { baseBilledUsd: true },
        });
        const expectedMinutes = (bucketStart.getTime() - previous.bucketStart.getTime()) / 60_000;
        if (!Number.isInteger(expectedMinutes) || expectedMinutes <= 0 || minutes.length !== expectedMinutes) return null;
        baseBilledUsd = minutes.reduce((sum, minute) => sum + Number(minute.baseBilledUsd), 0);
      }
      return estimateUpstreamRateMultiplier({
        previousKeyUsedUsd: Number(previous.upstreamKeyUsedUsd),
        currentKeyUsedUsd: snapshot.keyUsedUsd,
        baseBilledUsd,
      });
    },
    write: async (bucketStart, rows) => {
      const writeRows = async (tx: Prisma.TransactionClient) => {
        for (const { accountId, ...values } of rows) {
          const key = { accountId, bucketStart };
          let update: Partial<BalanceMinuteWrite> = values;
          if (cycle) {
            update = Object.fromEntries(Object.entries(values).filter(([, value]) => value != null));
            const existing = await tx.accountMetricMinute.findUnique({
              where: { accountId_bucketStart: key },
              select: { upstreamRateSource: true },
            });
            if (existing?.upstreamRateSource === 'api' && update.upstreamRateSource === 'estimated') {
              delete update.upstreamRateSource;
              delete update.upstreamRateMultiplier;
            }
          }
          await tx.accountMetricMinute.upsert({
            where: { accountId_bucketStart: key },
            create: { ...key, ...values },
            update,
          });
        }
      };
      if (cycle) await writeRows(db);
      else await prisma.$transaction(writeRows);
    },
  }, cycle);
  if (cycle) {
    for (const [key, { until, previous }] of throttles) {
      if (until <= previous) continue;
      await db.setting.upsert({ where: { key }, create: { key, value: String(until) }, update: { value: String(until) } });
    }
    const statuses = Object.fromEntries([...outcomes].map(([id, values]) => [id, [...values]]));
    console.info(JSON.stringify({ event: 'upstream_balance_rotation', elapsedMs: Date.now() - startedAt, ...result, fields, statuses }));
  }
  return result;
}
