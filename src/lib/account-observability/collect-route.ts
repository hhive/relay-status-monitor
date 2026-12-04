import { NextResponse } from 'next/server';
import type { runAccountObservabilityCycle } from './collector';

export function createCollectionHandler(
  runCycle: typeof runAccountObservabilityCycle,
  readCronSecret: () => string | undefined,
) {
  return async (request: Request) => {
    const start = Date.now();
    const cronSecret = readCronSecret()?.trim();
    if (!cronSecret) return NextResponse.json({ error: 'CRON_SECRET 未配置' }, { status: 500 });
    if (request.headers.get('authorization') !== `Bearer ${cronSecret}`) {
      return NextResponse.json({ error: '未授权' }, { status: 401 });
    }
    try {
      const accountObservability = await runCycle();
      return NextResponse.json({
        ok: true,
        elapsedMs: Date.now() - start,
        time: new Date().toISOString(),
        accountObservability,
      });
    } catch {
      return NextResponse.json({ ok: false, error: '采集任务执行失败' }, { status: 500 });
    }
  };
}
