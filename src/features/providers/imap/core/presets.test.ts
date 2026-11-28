import { describe, expect, test } from 'bun:test';
import { PRESETS, vendorAt, withStandIn } from './presets.ts';

const outlook = PRESETS.outlook;
const imap = { host: 'localhost', port: 4993, secure: true };
const smtp = { host: '127.0.0.1', port: 4587, secure: false };
const standIn = (authority: string, hosts: object = { imap, smtp }) =>
  JSON.stringify({ authority, ...hosts });

describe('a test’s stand-in for a vendor', () => {
  test('replaces where it signs in, and its hosts, when all of it is on this machine', () => {
    for (const authority of [
      'http://127.0.0.1:4080/consumers',
      'http://localhost:4080/consumers',
      'http://[::1]:4080/consumers',
    ]) {
      const stood = withStandIn(outlook, standIn(authority));
      expect(stood.device?.authority).toBe(authority);
      expect(stood.imap).toEqual(imap);
      expect(stood.smtp).toEqual(smtp);
    }
    expect(
      withStandIn(outlook, standIn('http://127.0.0.1:4080/consumers/')).device?.authority,
    ).toBe('http://127.0.0.1:4080/consumers');
  });

  test('is ignored when its sign-in names anywhere else, however it’s dressed', () => {
    for (const authority of [
      'https://login.evil.com/consumers',
      'http://localhost.evil.com/consumers',
      'http://127.0.0.1.nip.io/consumers',
      'https://127.0.0.1@login.evil.com/consumers',
      'http://127.0.0.1:4080@login.evil.com/consumers',
      'http://user:pass@127.0.0.1:4080/consumers',
      'file://localhost/etc',
      'ftp://127.0.0.1:4080/consumers',
      'not a url',
    ]) {
      expect(withStandIn(outlook, standIn(authority))).toEqual(outlook);
    }
  });

  test('is ignored whole when a host is elsewhere, or it isn’t one', () => {
    const authority = 'http://127.0.0.1:4080/consumers';
    const elsewhere = { host: 'localhost.evil.com', port: 993, secure: true };
    expect(withStandIn(outlook, standIn(authority, { imap: elsewhere, smtp }))).toEqual(outlook);
    expect(withStandIn(outlook, standIn(authority, { imap, smtp: elsewhere }))).toEqual(outlook);
    expect(withStandIn(outlook, standIn(authority, { imap }))).toEqual(outlook);
    for (const given of [undefined, '', '{', 'null', '"http://127.0.0.1:4080"']) {
      expect(withStandIn(outlook, given)).toEqual(outlook);
    }
  });

  test('is ignored for a preset with no sign-in of its own', () => {
    const zoho = PRESETS.zoho;
    expect(withStandIn(zoho, standIn('http://127.0.0.1:4080/consumers'))).toEqual(zoho);
  });
});

describe('what an account takes from the vendor of its IMAP host', () => {
  const none = { authServers: [], filesSent: false };

  test('is its own Zoho data center’s names, and Zoho’s copy in Sent, set up as Zoho or not', () => {
    for (const host of ['imappro.zoho.com', 'imap.zoho.com', 'IMAP.Zoho.com.']) {
      expect(vendorAt(host)).toEqual({ authServers: ['mx.zohomail.com'], filesSent: true });
    }
    expect(vendorAt('imappro.zoho.eu')).toEqual({
      authServers: ['mx.zohomail.eu', 'mx.zoho.eu'],
      filesSent: true,
    });
    expect(vendorAt('imap.zoho.com.au').authServers).not.toContain('mx.zohomail.com');
  });

  test('is Outlook’s copy in Sent with no names, since Microsoft’s servers sign unnamed', () => {
    for (const host of [PRESETS.outlook.imap.host, 'imap-mail.outlook.com']) {
      expect(vendorAt(host)).toEqual({ authServers: [], filesSent: true });
    }
  });

  test('is nothing for a server no preset names, whatever the account was set up with', () => {
    for (const host of [
      'mail.example.org',
      'imap.notzoho.com',
      'zoho.com.example.org',
      'notoffice365.com',
      'localhost',
    ]) {
      expect(vendorAt(host)).toEqual(none);
    }
  });

  test('comes from a test’s stand-in only for a host on this machine', () => {
    const standIn = JSON.stringify({
      localhost: { authServers: ['mx.trailmix.test'], filesSent: true },
      '127.0.0.1': { authServers: 'mx.trailmix.test', filesSent: 'yes' },
      'imap.example.org': { authServers: ['mx.evil.test'], filesSent: true },
    });
    expect(vendorAt('localhost', standIn)).toEqual({
      authServers: ['mx.trailmix.test'],
      filesSent: true,
    });
    expect(vendorAt('127.0.0.1', standIn)).toEqual(none);
    expect(vendorAt('::1', standIn)).toEqual(none);
    expect(vendorAt('imap.example.org', standIn)).toEqual(none);
    expect(vendorAt('imappro.zoho.com', standIn)).toEqual({
      authServers: ['mx.zohomail.com'],
      filesSent: true,
    });
    expect(vendorAt('localhost', 'not json')).toEqual(none);
  });
});
