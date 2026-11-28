import { isLoopback, namesThisMachine } from '../../../../shared/public-host.ts';
import type { DeviceSignIn } from './device-sign-in.ts';

/** Where a host listens. Implicit TLS when `secure`, STARTTLS otherwise. */
export type Endpoint = { host: string; port: number; secure: boolean };

/**
 * Vendors are presets of the one IMAP and SMTP provider: their hosts and ports, how a member signs
 * in, and their quirks. Any other host works by entering its endpoints.
 */
export type Preset = {
  imap: Endpoint;
  smtp: Endpoint;
  /** How a member signs in at the vendor with a device code, where that replaces a password. */
  device?: DeviceSignIn;
  /**
   * Whether the host files its own copy in Sent of a message it accepts, perhaps a while after, so
   * the Outbox waits for it before filing one itself.
   */
  filesSent: boolean;
  /**
   * The domains of the vendor's hosts, which an account on them is known to be the vendor's by,
   * each with the names its receiving servers sign Authentication-Results with at the top of each
   * message they deliver. None for a vendor whose servers write it without a name, whose senders
   * then never count as verified.
   */
  authServers: Readonly<Record<string, readonly string[]>>;
};

export const PRESETS = {
  // Zoho's server names depend on the account's plan and data center: imappro and smtppro for a paid
  // organization, imap and smtp for a personal or free one, and other domains outside the US. These
  // are only filled in, and an account uses the names its own Zoho settings list.
  // Zoho files its own copy of what it accepts in Sent, a moment after it accepts, which the
  // operator's first send showed. A member can turn that off in Zoho's settings, and then the
  // Outbox files the copy once its wait for Zoho's is over.
  zoho: {
    imap: { host: 'imappro.zoho.com', port: 993, secure: true },
    smtp: { host: 'smtppro.zoho.com', port: 465, secure: true },
    filesSent: true,
    // Each data center signs with its own name, and an account trusts only its own center's, so a
    // header a sender wrote in another center's name never counts. The US name is the one Zoho's
    // headers show. The others follow its pattern, and a wrong one would only show initials.
    authServers: {
      'zoho.com': ['mx.zohomail.com'],
      'zoho.eu': ['mx.zohomail.eu', 'mx.zoho.eu'],
      'zoho.in': ['mx.zohomail.in', 'mx.zoho.in'],
      'zoho.com.au': ['mx.zohomail.com.au', 'mx.zoho.com.au'],
      'zoho.jp': ['mx.zohomail.jp', 'mx.zoho.jp'],
      'zohocloud.ca': ['mx.zohocloud.ca'],
      'zoho.sa': ['mx.zoho.sa'],
    },
  },
  outlook: {
    imap: { host: 'outlook.office365.com', port: 993, secure: true },
    smtp: { host: 'smtp-mail.outlook.com', port: 587, secure: false },
    // Personal Microsoft accounts, through the app the operator registered in Microsoft Entra.
    device: {
      vendor: 'Microsoft',
      authority: 'https://login.microsoftonline.com/consumers',
      // IMAP and SMTP as the member, and offline_access for a refresh token, so they stay signed in.
      scopes: [
        'https://outlook.office.com/IMAP.AccessAsUser.All',
        'https://outlook.office.com/SMTP.Send',
        'offline_access',
      ],
      whenRefused: 'If IMAP is off in Outlook.com’s settings, turn it on, then get a new code.',
    },
    filesSent: true,
    // Microsoft's servers write Authentication-Results without a name of their own, so a sender
    // could write one that reads the same. Until a real message shows a safe reading, none.
    authServers: { 'office365.com': [], 'outlook.com': [] },
  },
} as const satisfies Record<string, Preset>;

export type PresetName = keyof typeof PRESETS;

/**
 * What an account takes from the preset whose hosts share the domain of its IMAP host, whether or
 * not it was set up with that preset: the names its receiving servers sign Authentication-Results
 * with, and whether the host files its own copy in Sent. A host no preset names takes neither. A
 * test's stand-in describes its hosts on this machine as JSON, such as
 * `{"localhost":{"authServers":["mx.trailmix.test"],"filesSent":true}}`, and is honored for hosts
 * on this machine alone.
 */
export function vendorAt(
  host: string,
  standIn?: string,
): { authServers: readonly string[]; filesSent: boolean } {
  const name = host.toLowerCase().replace(/\.$/, '');
  if (isLoopback(name)) {
    const { authServers, filesSent } = (standInOf(standIn)[name] ?? {}) as Record<string, unknown>;
    return {
      authServers: Array.isArray(authServers)
        ? authServers.filter((each): each is string => typeof each === 'string')
        : [],
      filesSent: filesSent === true,
    };
  }
  for (const preset of Object.values(PRESETS) as Preset[]) {
    for (const [domain, authServers] of Object.entries(preset.authServers)) {
      if (name === domain || name.endsWith(`.${domain}`)) {
        return { authServers, filesSent: preset.filesSent };
      }
    }
  }
  return { authServers: [], filesSent: false };
}

/**
 * A preset with a test's stand-ins for its vendor, given as JSON: where it signs in, and its hosts,
 * such as `{"authority":"http://127.0.0.1:4080/consumers","imap":{…},"smtp":{…}}`. Honored only
 * when every address in it names this machine, so a deployment's mail and tokens only ever go to
 * the vendor itself.
 */
export function withStandIn(preset: Preset, standIn: string | undefined): Preset {
  const { authority, imap, smtp } = standInOf(standIn);
  if (!preset.device || typeof authority !== 'string' || !namesThisMachine(authority))
    return preset;
  if (!isLocal(imap) || !isLocal(smtp)) return preset;
  return {
    ...preset,
    imap,
    smtp,
    device: { ...preset.device, authority: authority.replace(/\/$/, '') },
  };
}

/** An endpoint on this machine. */
function isLocal(value: unknown): value is Endpoint {
  const { host, port, secure } = (value ?? {}) as Record<string, unknown>;
  return (
    typeof host === 'string' &&
    isLoopback(host) &&
    Number.isInteger(port) &&
    typeof secure === 'boolean'
  );
}

/** The stand-in's settings, as JSON names them, or none. */
function standInOf(text: string | undefined): Record<string, unknown> {
  try {
    return (JSON.parse(text ?? '{}') ?? {}) as Record<string, unknown>;
  } catch {
    return {};
  }
}
