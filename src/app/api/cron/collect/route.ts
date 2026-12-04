import { createCollectionHandler } from '@/lib/account-observability/collect-route';
import { runAccountObservabilityCycle } from '@/lib/account-observability/collector';

export const GET = createCollectionHandler(runAccountObservabilityCycle, () => process.env.CRON_SECRET);
