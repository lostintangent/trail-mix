// A test's servers end with the process that started them, however it ends. A test runner killed
// outright, as a tool kills a command it gives up on, would otherwise leave its Worker and its
// preview answering, on ports where another project's tests then reach them.
import { afterAll, expect, test } from 'bun:test';
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { until } from './until.ts';

const ROOT = join(import.meta.dir, '..');
const folder = mkdtempSync(join(tmpdir(), 'trail-mix-tethered-'));
const main = join(folder, 'worker.js');
writeFileSync(main, 'export default { fetch: () => new Response("here") };\n');
afterAll(() => rmSync(folder, { recursive: true, force: true }));

/** What the runner says it started: each server's address and process group. */
type Started = {
  worker: { url: string; group: number };
  preview: { url: string; group: number; state: string };
};

const RUNNER = `
  import { startWorker } from ${JSON.stringify(join(import.meta.dir, 'workerd.ts'))};
  import { startPreview } from ${JSON.stringify(join(import.meta.dir, 'e2e/preview.ts'))};
  const worker = await startWorker({ name: 'tethered', main: ${JSON.stringify(main)} });
  const preview = await startPreview();
  console.log(JSON.stringify({ worker, preview }));
  setInterval(() => {}, 60_000);
`;

test('a Worker and a preview end soon after the process that started them is killed', async () => {
  // What the preview's `stop` puts back in the checkout, which a killed runner can't.
  const restore = keeping([
    join(ROOT, 'dist/server/.dev.vars'),
    join(ROOT, '.wrangler/deploy/config.json'),
  ]);
  const runner = Bun.spawn([process.execPath, '--eval', RUNNER], {
    cwd: ROOT,
    stdout: 'pipe',
    stderr: 'inherit',
  });
  let started: Started | undefined;
  try {
    started = JSON.parse(await firstLine(runner.stdout)) as Started;
    const { worker, preview } = started;
    runner.kill('SIGKILL');

    await until(() => !running(worker.group) && !running(preview.group), 5_000, {
      failure: 'A server outlived the process that started it.',
    });
    expect(await answers(worker.url)).toBe(false);
    expect(await answers(preview.url)).toBe(false);
    expect(existsSync(preview.state)).toBe(false);
  } finally {
    runner.kill('SIGKILL');
    for (const { group } of started ? [started.worker, started.preview] : []) {
      if (running(group)) process.kill(-group, 'SIGKILL');
    }
    restore();
  }
}, 120_000);

/** The first line `output` prints. */
async function firstLine(output: ReadableStream<Uint8Array>): Promise<string> {
  let printed = '';
  const decoder = new TextDecoder();
  for await (const chunk of output) {
    printed += decoder.decode(chunk, { stream: true });
    const end = printed.indexOf('\n');
    if (end >= 0) return printed.slice(0, end);
  }
  throw new Error(`The runner ended before it started its servers:\n${printed}`);
}

/** Whether any process of the group is still running. */
function running(group: number): boolean {
  try {
    process.kill(-group, 0);
    return true;
  } catch {
    return false;
  }
}

async function answers(url: string): Promise<boolean> {
  try {
    await fetch(url);
    return true;
  } catch {
    return false;
  }
}

/** Returns a function that puts `files` back as they are now. */
function keeping(files: string[]): () => void {
  const kept = files.map((file) => ({
    file,
    contents: existsSync(file) ? readFileSync(file) : undefined,
  }));
  return () => {
    for (const { file, contents } of kept) {
      if (contents === undefined) rmSync(file, { force: true });
      else writeFileSync(file, contents);
    }
  };
}
