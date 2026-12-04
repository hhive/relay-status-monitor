export interface BalanceRotation {
  fixedAccountIds: ReadonlySet<string>;
}

export function readBalanceRotation(value = process.env.MONITOR_BALANCE_FIXED_ACCOUNT_IDS): BalanceRotation | undefined {
  if (value == null || value === '') return undefined;
  const ids = value.split(',');
  const fixedAccountIds = new Set(ids);
  if (ids.length > 3 || fixedAccountIds.size !== ids.length || ids.some((id) => !/^[1-9]\d{0,15}$/.test(id) || !Number.isSafeInteger(Number(id)))) {
    throw new Error('Invalid MONITOR_BALANCE_FIXED_ACCOUNT_IDS');
  }
  return { fixedAccountIds };
}

export function selectBalanceAccounts(ids: string[], now: Date, rotation: BalanceRotation): Set<string> {
  const distinct = [...new Set(ids)];
  const result = new Set(distinct.filter((id) => rotation.fixedAccountIds.has(id)));
  const rotating = distinct.filter((id) => !rotation.fixedAccountIds.has(id) && /^[1-9]\d{0,15}$/.test(id))
    .sort((left, right) => Number(left) - Number(right));
  const batchSize = 5;
  const batchCount = Math.ceil(rotating.length / batchSize);
  if (batchCount > 0) {
    const start = Math.floor(now.getTime() / 60_000) % batchCount * batchSize;
    for (const id of rotating.slice(start, start + batchSize)) result.add(id);
  }
  return result;
}
