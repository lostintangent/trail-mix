import type { MessageRef } from '../../mail/core/index.ts';
import type { Notice } from './notices.ts';

/**
 * A notice as it travels: a Declarative Web Push message. Safari shows it as it is, with no
 * script, and opens `navigate` on a tap. It is mutable, so where a browser shows a notification's
 * buttons, the service worker shows it again with Archive and Mark read. Any other browser hands
 * it to the service worker, which shows it the same way.
 */
export type PushMessage = {
  web_push: 8030;
  mutable: true;
  notification: {
    title: string;
    body: string;
    tag: string;
    navigate: string;
    lang: 'en';
    data?: { message: MessageRef };
  };
};

/**
 * The bytes every push's plaintext pads to, RFC 8188's delimiter included, whatever its notice
 * says. Sealed for a device, base64 for Apple and wrapped by the publisher's relay, it stays well
 * inside APNs' 4,096 bytes, so the iPhone app is pushed to as a browser is.
 */
export const PUSH_BYTES = 2_560;

/**
 * The push that carries a notice, in fewer than `PUSH_BYTES`. A notice that runs over, in emoji or
 * CJK, gives up the end of its body first, which is its preview, then the end of its title.
 */
export function pushOf(notice: Notice): PushMessage {
  const body = clippedToFit(notice.body, (body) => messageOf({ ...notice, body }));
  const title = clippedToFit(notice.title, (title) => messageOf({ ...notice, body, title }));
  return messageOf({ ...notice, body, title });
}

/** Whether a push's JSON leaves room in `PUSH_BYTES` for RFC 8188's delimiter. */
const fits = (message: PushMessage) =>
  new TextEncoder().encode(JSON.stringify(message)).byteLength < PUSH_BYTES;

/**
 * `text` if `messageOf` fits with it, or else the most of it, in whole characters and ending in an
 * ellipsis, that does, or nothing when none does.
 */
function clippedToFit(text: string, messageOf: (text: string) => PushMessage): string {
  if (fits(messageOf(text))) return text;
  const characters = [...text];
  const kept = (count: number) => `${characters.slice(0, count).join('').trimEnd()}…`;
  if (!fits(messageOf(kept(0)))) return '';
  let [low, high] = [0, characters.length - 1];
  while (low < high) {
    const middle = Math.ceil((low + high) / 2);
    if (fits(messageOf(kept(middle)))) low = middle;
    else high = middle - 1;
  }
  return kept(low);
}

function messageOf({ title, body, tag, navigate, message }: Notice): PushMessage {
  return {
    web_push: 8030,
    mutable: true,
    notification: {
      title,
      body,
      tag,
      navigate,
      lang: 'en',
      ...(message ? { data: { message } } : {}),
    },
  };
}

/** The notice a push carries, read as untrusted JSON, or nothing when it carries none. */
export function noticeIn(data: unknown): Notice | undefined {
  if (!isRecord(data) || data.web_push !== 8030 || !isRecord(data.notification)) return undefined;
  const { title, body, tag, navigate, data: extra } = data.notification;
  if (typeof title !== 'string' || typeof navigate !== 'string') return undefined;
  const message = isRecord(extra) && isRef(extra.message) ? extra.message : undefined;
  return {
    title,
    body: typeof body === 'string' ? body : '',
    tag: typeof tag === 'string' ? tag : '',
    navigate,
    ...(message ? { message } : {}),
  };
}

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === 'object' && value !== null;

function isRef(value: unknown): value is MessageRef {
  return (
    isRecord(value) &&
    typeof value.account === 'string' &&
    typeof value.path === 'string' &&
    Number.isInteger(value.uidValidity) &&
    Number.isInteger(value.uid)
  );
}
