import test from 'node:test';
import assert from 'node:assert/strict';
import { artifactKey, artifactName, authorizedSource, downloadDisposition, mimeType, parseAllowedHosts, positiveBytes } from '../packages/core/security.ts';

test('exact public HTTPS hostname only; deny credential, IP, scheme, port, fragment and lookalike attacks', () => {
  const allowed = parseAllowedHosts('files.provider.com');
  assert.equal(authorizedSource('https://files.provider.com/file?token=abc', allowed), 'https://files.provider.com/file?token=abc');
  for (const value of [
    'http://files.provider.com/a', 'https://sub.files.provider.com/a', 'https://files.provider.com.evil.com/a',
    'https://files.provider.com@evil.com/a', 'https://abc@files.provider.com/a', 'https://files.provider.com:8443/a',
    'https://files.provider.com/a#fragment', 'https://files.provider.com./a', 'https://127.0.0.1/a', 'https://2130706433/a',
    'https://[::1]/a', 'https://169.254.169.254/latest/meta-data', 'file:///etc/passwd', 'sandbox:/mnt/data/a',
    'https://files.provider.com\\@evil.com/a', 'https://files.provider.com/\na', ' https://files.provider.com/a',
  ]) assert.throws(() => authorizedSource(value, allowed), value);
  assert.throws(() => authorizedSource('https://files.provider.com/a', new Set()));
});

test('allowlist rejects unsafe configuration and never has wildcards', () => {
  for (const value of ['*.provider.com', 'localhost', '127.0.0.1', '127.1', '10.0.0.1', '0x7f000001', 'foo.internal', 'foo.local', 'https://files.provider.com', 'provider.com:443']) assert.throws(() => parseAllowedHosts(value));
});

test('size, filename, key and MIME validation', () => {
  for (const value of [0, -1, 26, 1.5, NaN, Infinity, '2']) assert.throws(() => positiveBytes(value, 25));
  assert.equal(positiveBytes(25, 25), 25);
  for (const value of ['../a', 'x\\a', 'x\r\ny', '', '.', '..', '  ']) assert.throws(() => artifactName(value));
  assert.equal(artifactName('  résumé.pdf '), 'résumé.pdf');
  assert.equal(mimeType('APPLICATION/PDF'), 'application/pdf');
  assert.throws(() => mimeType('text/plain; charset=utf-8'));
  assert.throws(() => artifactKey('../other'));
  assert.equal(artifactKey('00000000-0000-4000-8000-000000000000'), 'artifacts/00000000-0000-4000-8000-000000000000');
  assert.match(downloadDisposition('résumé.pdf'), /^attachment;.*r%C3%A9sum%C3%A9.pdf$/);
});
