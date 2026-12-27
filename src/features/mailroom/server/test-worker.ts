import { COMMANDS, QUERIES, isOneOf, receivedCall } from '../client/contract.ts';
import type { MessageRef } from '../../mail/core/index.ts';
import { HOST_FILING_SECONDS } from '../../outbox/core/index.ts';
import type { MailProvider, Preset, PresetName } from '../../providers/index.ts';
import { Mailroom } from './mailroom.ts';
import { REREAD, SWEEP_BODIES } from './schema.ts';

/**
 * The Mailroom on workerd, for tests. A path's first segment names the member, standing in for the
 * Worker's sign-in, which `src/server` proves. `POST /<member>/call/<name>` runs a query or command,
 * its arguments sent as a browser sends them to `/api`, `/<member>/updates` opens the hint socket,
 * and the subclass adds what a test needs to look inside.
 */
export class TestMailroom extends Mailroom {
  private readonly wakes: Wake[] = [];

  /** Set while a test holds wakes back, and resolved when it lets them go. */
  private held: PromiseWithResolvers<void> | undefined;

  /** Holds every wake back until `releaseWakes`, so nothing a command owes lands meanwhile. */
  holdWakes(): void {
    this.held = Promise.withResolvers();
  }

  releaseWakes(): void {
    this.held?.resolve();
    this.held = undefined;
  }

  /** Records each wake that landed anything, with each account's status and indexed mail after it. */
  protected override async wake(): Promise<number> {
    await this.held?.promise;
    const steps = await super.wake();
    if (steps === 0) return steps;
    const accounts = await this.accounts();
    this.wakes.push({
      steps,
      accounts: accounts.map(({ id, name, status }) => ({
        name,
        status,
        messages: this.sql.all<{ n: number }>(
          `SELECT COUNT(*) AS n FROM messages WHERE account = ?`,
          id,
        )[0]!.n,
      })),
    });
    return steps;
  }

  wakeLog(): Wake[] {
    return this.wakes;
  }

  /** Has the member last opened this Mailroom `days` ago, as if no device had asked since. */
  unopenedFor(days: number): void {
    this.writeOpened(Date.now() - days * 24 * 60 * 60_000);
  }

  /** When storage says a signed-in device last asked this Mailroom for something. */
  lastOpened(): number | undefined {
    return this.sql.all<{ at: number }>(`SELECT at FROM opened`)[0]?.at;
  }

  /** When the alarm next comes, if it is set. */
  alarmAt(): Promise<number | null> {
    return this.ctx.storage.getAlarm();
  }

  /** Has no alarm set, as a release that set none for a Mailroom holding no account left it. */
  forgetAlarm(): Promise<void> {
    return this.ctx.storage.deleteAlarm();
  }

  /** One wake now, as the alarm runs it: the steps it landed, and when the next alarm comes. */
  async wakeNow(): Promise<{ steps: number; alarm: number | null; openedAt: number }> {
    const steps = await this.wake();
    return { steps, alarm: await this.ctx.storage.getAlarm(), openedAt: this.openedAt };
  }

  /** Ends this instance, as a deploy or an eviction would. The next request starts a new one. */
  restart(): void {
    this.ctx.abort('A test restarted the Mailroom.');
  }

  /**
   * Has the index hold its mail as a release from before verified senders and readable previews
   * did: no sender verified, a preview that reads `as before`, and no row naming an avatar.
   */
  indexAsBefore(): void {
    this.sql.run(
      `UPDATE messages SET message = json_set(json_remove(message, '$.verified'), '$.preview', 'as before')`,
    );
    this.sql.run(`UPDATE conversations SET summary = json_remove(summary, '$.avatar')`);
  }

  /** Reads every folder again, as the version that asks for it does, from a cold start. */
  async rereadAsUpgraded(): Promise<void> {
    this.sql.run(REREAD);
    await this.ctx.storage.sync();
    this.restart();
  }

  /**
   * Has the cache keep bodies at these keys under the member's, as a release from before sync let
   * them go could have left them, and sweeps it as the version after that release asks.
   */
  async cachedAsBefore(keys: string[]): Promise<void> {
    await Promise.all(keys.map((key) => this.env.BODIES.put(`${this.member}/${key}`, 'kept')));
    this.sql.run(SWEEP_BODIES);
    await this.ctx.storage.sync();
  }

  /** Sweeps a page of one key at a time, two a wake, so a sweep of a few keys takes several. */
  protected override sweepBodies(): Promise<boolean> {
    return super.sweepBodies({ wake: 2, delete: 1 });
  }

  private restartOnAcceptance = false;

  /**
   * Ends this instance the next time a host accepts a message, before the Outbox can record it:
   * the one instant a restart leaves a send's fate unknown.
   */
  restartWhenAccepted(): void {
    this.restartOnAcceptance = true;
  }

  protected override accepted(): void {
    if (this.restartOnAcceptance) this.ctx.abort('A test restarted the Mailroom mid-send.');
  }

  /**
   * Has every send that waits for its host's copy in Sent wait no longer, as two minutes passing
   * would, and wakes the Mailroom to file it.
   */
  async hostFilingOverdue(): Promise<void> {
    const now = Date.now();
    this.sql.run(
      `UPDATE outbox SET outgoing = json_set(outgoing, '$.acceptedAt', ?, '$.sendAt', ?)
        WHERE json_extract(outgoing, '$.state') = 'accepted'`,
      new Date(now - HOST_FILING_SECONDS * 1000).toISOString(),
      new Date(now).toISOString(),
    );
    await this.ctx.storage.setAlarm(now);
  }

  private imapLoads = 0;

  protected override imapCode() {
    this.imapLoads++;
    return super.imapCode();
  }

  /** How many times this instance has asked for the IMAP provider's code. */
  imapLoadCount(): number {
    return this.imapLoads;
  }

  private readonly synced: Synced[] = [];
  private readonly fetched: MessageRef[] = [];
  private readonly searched: Searched[] = [];
  private filing: (PromiseWithResolvers<void> & { saving: number }) | undefined;

  /** Holds each draft the server is asked to file until `letDraftsFile`, counting them. */
  holdDrafts(): void {
    this.filing = { ...Promise.withResolvers(), saving: 0 };
  }

  /** How many drafts are held on their way to the server. */
  draftsHeld(): number {
    return this.filing?.saving ?? 0;
  }

  letDraftsFile(): void {
    this.filing?.resolve();
    this.filing = undefined;
  }

  private filingCut: 'restart' | 'answer' | undefined;

  /**
   * Has the next draft the server files go unheard: the instance ends once it is filed, as a
   * deploy would, or only the server's answer is lost, as with a connection that drops.
   */
  cutNextFiling(how: 'restart' | 'answer'): void {
    this.filingCut = how;
  }

  /** Whether the member has undone a send whose last save is being filed. */
  isUndoing(id: string): boolean {
    return this.outboxCommands.isUndoing(id);
  }

  private closes = 0;

  override webSocketClose(socket: WebSocket): void {
    super.webSocketClose(socket);
    this.closes++;
  }

  /** How many devices' hint sockets have closed since the Mailroom started. */
  devicesClosed(): number {
    return this.closes;
  }

  private readonly watched: string[] = [];

  /** The folders being watched now, by path. */
  watching(): string[] {
    return [...this.watched];
  }

  /**
   * Records what each folder's sync downloads, the messages it reports by path, each body fetched
   * from the server, each folder searched there and each folder watched, and holds drafts while a
   * test asks.
   */
  protected override reached(provider: MailProvider): MailProvider {
    return {
      ...provider,
      watch: (path, onChange) => {
        const stop = provider.watch(path, onChange);
        this.watched.push(path);
        let isStopped = false;
        return () => {
          stop();
          if (isStopped) return;
          isStopped = true;
          this.watched.splice(this.watched.indexOf(path), 1);
        };
      },
      saveDraft: async (raw) => {
        const held = this.filing;
        if (held) {
          held.saving++;
          await held.promise;
        }
        const saved = await provider.saveDraft(raw);
        const cut = this.filingCut;
        this.filingCut = undefined;
        if (cut === 'restart') this.ctx.abort('A test restarted the Mailroom mid-save.');
        if (cut === 'answer') throw new Error('The connection closed before the server answered.');
        return saved;
      },
      sync: async (path, cursor, window) => {
        const batch = await provider.sync(path, cursor, window);
        const messages = batch.events.filter(({ type }) => type === 'message').length;
        this.synced.push({ path, messages });
        return batch;
      },
      body: (ref) => {
        this.fetched.push(ref);
        return provider.body(ref);
      },
      search: (path, text, only) => {
        this.searched.push({ path, text, ...(only && { only }) });
        return provider.search(path, text, only);
      },
    };
  }

  /** Each folder sync since the Mailroom started, with how many messages it downloaded. */
  syncLog(): Synced[] {
    return this.synced;
  }

  /** Each message whose body the Mailroom asked its server for since it started. */
  fetchLog(): MessageRef[] {
    return this.fetched;
  }

  /** Each folder the Mailroom asked its server to search since it started, and for what. */
  searchLog(): Searched[] {
    return this.searched;
  }

  private bucketDelay = 0;

  /** Has the bucket wait this long before deleting, so a test can look in while it does. */
  slowBucket(ms: number): void {
    this.bucketDelay = ms;
  }

  protected override async forgetBodies(prefix: string): Promise<void> {
    if (this.bucketDelay) await new Promise((resolve) => setTimeout(resolve, this.bucketDelay));
    await super.forgetBodies(prefix);
  }

  private isHoldingBodies = false;

  /**
   * Has every wake keep the bodies it owes a delete, as if each ended before letting them go, until
   * a test lets them go again or the instance restarts.
   */
  holdBodies(isHeld: boolean): void {
    this.isHoldingBodies = isHeld;
  }

  protected override letBodiesGo(): Promise<boolean> {
    return this.isHoldingBodies ? Promise.resolve(false) : super.letBodiesGo();
  }

  /** Where a folder's sync stands, as its provider left the cursor. */
  cursorOf(account: string, path: string): string | null {
    return this.store.cursor({ account, path });
  }

  /** Sets a folder's sync back to a cursor it left, so its next sync reports again what followed. */
  rewind(account: string, path: string, cursor: string): void {
    this.store.saveCursor({ account, path }, cursor);
  }

  private readonly pushed: SentPush[] = [];
  private pushAnswer = 201;

  /** Keeps each push as it would have gone, for a test's stand-in push service to open. */
  protected override async postPush(request: Request): Promise<Response> {
    this.pushed.push({
      url: request.url,
      headers: [...request.headers],
      body: new Uint8Array(await request.arrayBuffer()).toBase64(),
    });
    return new Response(null, { status: this.pushAnswer });
  }

  /** Every push since the Mailroom started, its body base64. */
  pushes(): SentPush[] {
    return this.pushed;
  }

  /** Notifies a device unchecked, as no browser could have it, such as one whose keys can't seal. */
  notifyUnchecked(subscription: unknown): void {
    this.sql.run(
      `INSERT INTO devices (endpoint, subscription, added) VALUES (?, ?, 0)`,
      (subscription as { endpoint: string }).endpoint,
      JSON.stringify(subscription),
    );
  }

  /** Has every push service answer each push from now on with this status. */
  answerPushesWith(status: number): void {
    this.pushAnswer = status;
  }

  /** Erases the envelope index and the body cache, which sync rebuilds from the servers. */
  async eraseIndex(): Promise<void> {
    for (const { id } of await this.accounts()) this.store.forget(id);
    await this.forgetBodies(`${this.member}/`);
  }

  /** A preset as this Mailroom reaches it, from its settings, with any stand-ins it honors. */
  presetFrom(name: PresetName): Preset {
    return this.preset(name);
  }

  /** Every row Trail Mix stored for this member, blobs as Latin-1 text, and every cached body. */
  async stored(): Promise<{ tables: Record<string, unknown[]>; bodies: string[] }> {
    const tables: Record<string, unknown[]> = {};
    const names = this.sql.all<{ name: string }>(
      `SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE '\\_cf\\_%' ESCAPE '\\' AND name NOT LIKE 'sqlite\\_%' ESCAPE '\\'
         AND name NOT LIKE '\\_\\_miniflare%' ESCAPE '\\'`,
    );
    for (const { name } of names) {
      tables[name] = this.sql
        .all<Record<string, unknown>>(`SELECT * FROM "${name}"`)
        .map((row) =>
          Object.fromEntries(
            Object.entries(row).map(([column, value]) => [
              column,
              value instanceof ArrayBuffer ? new TextDecoder('latin1').decode(value) : value,
            ]),
          ),
        );
    }
    const listed = await this.env.BODIES.list({ prefix: `${this.member}/` });
    return { tables, bodies: listed.objects.map((object) => object.key) };
  }
}

export type Synced = { path: string; messages: number };

export type Searched = { path: string; text: string; only?: { flagged?: boolean } };

export type SentPush = { url: string; headers: [string, string][]; body: string };

export type Wake = {
  steps: number;
  accounts: { name: string; status: string; messages: number }[];
};

type Env = Omit<Cloudflare.Env, 'MAILROOM'> & { MAILROOM: DurableObjectNamespace<TestMailroom> };

export default {
  async fetch(request: Request, env: Env): Promise<Response> {
    const received = Date.now();
    const url = new URL(request.url);
    const [, member, action, name = ''] = url.pathname.split('/');
    if (!member) return new Response('The Mailroom, for tests.');
    const mailroom = env.MAILROOM.getByName(member);
    if (action === 'updates') {
      return mailroom.fetch(new Request(url, { headers: { Upgrade: 'websocket' } }));
    }
    if (action === 'call' && request.method === 'POST') {
      const methods = mailroom as unknown as Record<
        string,
        (...args: unknown[]) => Promise<unknown>
      >;
      // A query or command reaches the Mailroom as the Worker sends it, its files read into bytes.
      // The rest are a test's own.
      const isAsked = isOneOf([...QUERIES, ...COMMANDS], name);
      try {
        const value = isAsked
          ? (
              (await methods.answer!(
                await receivedCall([...QUERIES, ...COMMANDS], name, request),
                Date.now(),
                received,
              )) as { value: unknown }
            ).value
          : await methods[name]!(...(await request.json<unknown[]>()));
        return Response.json({ value: value ?? null });
      } catch (error) {
        return Response.json({ error: error instanceof Error ? error.message : String(error) });
      }
    }
    return new Response('Not found', { status: 404 });
  },
};
