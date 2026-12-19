import assert from 'node:assert/strict';
import { test } from 'node:test';
import { expectedHash, parseFeed, parseFeedName, pickFiles, resolveFeed, tagChannel } from '../src/feed.js';

const HASH = `${'A'.repeat(86)}==`;
const resolve = (files, extra = {}) =>
  resolveFeed({ version: '1.0.0', files: files.map((url) => ({ url, sha512: HASH })), ...extra }, 'o/r', 'v1.0.0');
const picked = (name, files, extra) =>
  Object.fromEntries(pickFiles(parseFeedName(name), resolve(files, extra)).map((pick) => [pick.client, pick.fetches.map((file) => file.name)]));

test('feed names give platform, architecture and channel', () => {
  assert.deepEqual(parseFeedName('latest.yml'), { channel: 'latest', platform: 'win', arch: null });
  assert.deepEqual(parseFeedName('beta-mac.yml'), { channel: 'beta', platform: 'mac', arch: null });
  assert.deepEqual(parseFeedName('latest-linux.yml'), { channel: 'latest', platform: 'linux', arch: 'x64' });
  assert.deepEqual(parseFeedName('latest-linux-arm64.yml'), { channel: 'latest', platform: 'linux', arch: 'arm64' });
  assert.equal(parseFeedName('latest.yaml'), null);
  assert.equal(tagChannel('v1.0.0-beta.2'), 'beta');
  assert.equal(tagChannel('v1.0.0'), null);
});

test('a space in a feed name becomes a dash, escapes are decoded', () => {
  assert.deepEqual(resolve(['My App 1.exe', 'a%20b.exe', 'bad%zz.exe']).files.map((file) => file.name), ['My-App-1.exe', 'a b.exe', 'bad%zz.exe']);
});

test('names that leave the release are never resolved to a file', () => {
  for (const url of ['../v2/x.exe', '../../../../etc/passwd', '..\\v2\\x.exe', 'https://example.com/x.exe']) {
    assert.equal(resolve([url]).files[0].name, null, url);
  }
});

test('a "tag" key in the feed replaces the release tag', () => {
  const feed = resolve(['x.exe'], { tag: 'v0.9.0' });
  assert.equal(feed.tag, 'v0.9.0');
  assert.equal(feed.files[0].pathname, '/o/r/releases/download/v0.9.0/x.exe');
});

test('a numeric YAML tag still names a release', () => {
  const feed = resolve(['x.exe'], { tag: 2024 });
  assert.equal(feed.tag, '2024');
  assert.equal(feed.files[0].pathname, '/o/r/releases/download/2024/x.exe');
});

test('each Windows architecture gets its own exe, or the first one', () => {
  assert.deepEqual(picked('latest.yml', ['a.exe', 'a-arm64.exe']), { x64: ['a.exe'], ia32: ['a.exe'], arm64: ['a-arm64.exe'] });
  assert.deepEqual(picked('latest.yml', ['a.msi']), { x64: ['a.msi'], ia32: ['a.msi'], arm64: ['a.msi'] });
});

test('only the first installer carries package information', () => {
  const packages = { arm64: { path: 'a-arm64.7z', sha512: HASH } };
  assert.deepEqual(picked('latest.yml', ['a.exe', 'a-arm64.exe'], { packages }).arm64, ['a-arm64.exe']);
});

test('structured tags and sizes are rejected before scalar conversion', () => {
  assert.throws(() => resolve(['a.exe'], { tag: ['v1'] }), /tag/);
  assert.throws(() => resolveFeed({ version: '1.0.0', files: [{ url: 'a.exe', size: [4], sha512: HASH }] }, 'o/r', 'v1'), /size/);
});

test('a web installer also fetches its package', () => {
  const packages = { x64: { path: 'a x64.7z', sha512: HASH }, ia32: { path: 'a-ia32.7z', sha512: HASH } };
  assert.deepEqual(picked('latest.yml', ['a.exe'], { packages }), {
    x64: ['a.exe', 'a-x64.7z'],
    ia32: ['a.exe', 'a-ia32.7z'],
    arm64: ['a.exe', 'a-ia32.7z'],
  });
});

test('Intel Macs never get an arm64 zip, Apple silicon takes any zip when there is no arm64 file', () => {
  assert.deepEqual(picked('latest-mac.yml', ['a-arm64.zip', 'a.zip', 'a.dmg']), { x64: ['a.zip'], arm64: ['a-arm64.zip'] });
  assert.deepEqual(picked('latest-mac.yml', ['a.zip']), { x64: ['a.zip'], arm64: ['a.zip'] });
  assert.deepEqual(picked('latest-mac.yml', ['a-arm64.dmg', 'a.zip']), { x64: ['a.zip'], arm64: [] });
});

test('each Linux package type listed in the feed is picked', () => {
  assert.deepEqual(picked('latest-linux.yml', ['a-x86_64.AppImage', 'a.AppImage', 'a.deb', 'a.snap']), { AppImage: ['a-x86_64.AppImage'], deb: ['a.deb'] });
});

test('hash encodings follow electron-updater', () => {
  const hex = 'ab'.repeat(64);
  assert.equal(expectedHash({ sha512: HASH }).encoding, 'base64');
  assert.equal(expectedHash({ sha512: hex }).encoding, 'hex');
  assert.equal(expectedHash({ sha512: hex.toUpperCase() }).valid, false);
  assert.equal(expectedHash({ sha512: 12 }).valid, false);
  assert.deepEqual(expectedHash({ sha2: 'cd'.repeat(32) }), { algorithm: 'sha256', encoding: 'hex', value: 'cd'.repeat(32), valid: true });
});

test('feeds electron-updater rejects are errors', () => {
  const entry = { url: 'a.exe', sha512: HASH };
  for (const [text, reason] of [['', /empty/], ['- 1\n:', /YAML/], ['just text', /not a YAML mapping/]]) assert.throws(() => parseFeed(text), reason);
  for (const [info, reason] of [
    [{ files: [entry] }, /version/],
    [{ version: 1.1, files: [entry] }, /version/],
    [{ version: `1.0.0-${'1'.repeat(1e5)}`, files: [entry] }, /version/],
    [{ version: '1.0.0' }, /no files/],
    [{ version: '1.0.0', files: 'a.exe' }, /not a list/],
    [{ version: '1.0.0', files: [null] }, /url/],
    [{ version: '1.0.0', files: [{ url: 5, sha512: HASH }] }, /url/],
    [{ version: '1.0.0', files: [entry, { url: 'a.dmg' }] }, /no sha512/],
    [{ version: '1.0.0', files: [entry], packages: { x64: { path: 1 } } }, /package/],
  ]) {
    assert.throws(() => resolveFeed(info, 'o/r', 'v1'), reason);
  }
});
