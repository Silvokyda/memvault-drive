import type { TransferClient } from '../../../packages/core/artifacts.ts';
import type { Config } from './config.ts';

export class WorkerTransfer implements TransferClient {
  constructor(private readonly config: Config['transfer']) {}
  async ingest(input: Parameters<TransferClient['ingest']>[0]): Promise<void> {
    if (!this.config) throw new Error('Source transfer not configured');
    const result = await fetch(new URL('/ingest', this.config.url), {
      method: 'POST', redirect: 'error', signal: AbortSignal.timeout(65_000),
      headers: { 'content-type': 'application/json', authorization: `Bearer ${this.config.secret}` }, body: JSON.stringify(input),
    });
    await result.body?.cancel();
    if (!result.ok) throw new Error('Worker transfer failed');
  }
}
