import { closeSync, mkdtempSync, openSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

/**
 * Ties a server a test starts to the process that started it, so the server ends however that
 * process ends: through `stop`, on Ctrl-C, or killed outright, as a tool that gives up on a command
 * does. A server left running would keep answering on its port, where another project's tests then
 * reach it.
 *
 * The tie is a pipe whose write end this process alone holds. The kernel closes it whenever this
 * process ends, and a watchdog in the server's process group, reading the other end, then ends the
 * group. Each server gets a pipe of its own, since macOS tells only the first of a pipe's readers
 * that its writers have gone.
 */
export type Tether = {
  /** The pipe's read end, for the server's shell to take as its fd 3. */
  fd: number;
  /** Kills every process in the server's group at once, and lets go of the pipe. Once is enough. */
  end: (group: number | undefined) => void;
};

/**
 * The start of a server's shell script, which takes its tether as fd 3 and its folder as `$1`, and
 * goes on with the server's command as `"$@"`. A watchdog in the background, and so in the shell's
 * process group, waits for the tether to end. It then asks the group to end, removes the folder a
 * second later, and kills whatever is left, itself included.
 */
export const WATCHDOG = `{ trap '' TERM; read _ <&3; kill -s TERM 0; sleep 1; rm -rf "$1"; kill -s KILL 0; } >/dev/null 2>&1 & shift;`;

export function tether(): Tether {
  // A named pipe, since a child's own pipes are closed when that child exits, and the shell that
  // starts a Worker exits at once. The pipe's name goes once both its ends are open.
  const folder = mkdtempSync(join(tmpdir(), 'trail-mix-tether-'));
  try {
    const fifo = join(folder, 'fifo');
    if (!Bun.spawnSync(['mkfifo', fifo]).success) throw new Error(`Could not make ${fifo}.`);
    // Opened for reading too, the write end needn't wait for a reader, and the read end then opens
    // at once. Both close on exec, so no process this one starts holds the write end.
    const written = openSync(fifo, 'r+');
    const read = openSync(fifo, 'r');
    let isEnded = false;
    return {
      fd: read,
      end(group) {
        // Its file descriptors are closed once, since their numbers can be given out again.
        if (isEnded) return;
        isEnded = true;
        if (group) {
          try {
            process.kill(-group, 'SIGKILL');
          } catch {
            // Already gone.
          }
        }
        closeSync(written);
        closeSync(read);
      },
    };
  } finally {
    rmSync(folder, { recursive: true, force: true });
  }
}
