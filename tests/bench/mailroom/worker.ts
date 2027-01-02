// The bench's Mailroom: the test Mailroom, plus a way to time its reads where they run. Local workerd
// keeps a real clock, to the millisecond, so a read is timed without the request that asks for it.
import { TestMailroom } from '../../../src/features/mailroom/server/test-worker.ts';
import type { SyncWindow } from '../../../src/features/providers/index.ts';

export { default } from '../../../src/features/mailroom/server/test-worker.ts';

export class BenchMailroom extends TestMailroom {
  /**
   * All of the bench's mailbox, whatever today's date. Its mail ends on a fixed day, so a window
   * counted back from today would sync less of it each day, and time a smaller folder.
   */
  protected override syncWindow(): SyncWindow {
    return { since: new Date(0).toISOString() };
  }

  /** Asks a query `times` times in a row, and says how long each answer took, in milliseconds. */
  async timed(
    name: 'conversations' | 'conversation' | 'people',
    args: unknown[],
    times: number,
  ): Promise<number[]> {
    const query = (this[name] as (...args: unknown[]) => Promise<unknown>).bind(this);
    const samples: number[] = [];
    for (let i = 0; i < times; i++) {
      const started = performance.now();
      await query(...args);
      samples.push(performance.now() - started);
    }
    return samples;
  }
}
