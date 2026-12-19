import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { createHash } from 'node:crypto';
import { createServer } from 'node:http';
import { after, before, beforeEach, test } from 'node:test';
import { fileURLToPath } from 'node:url';

const BIN = fileURLToPath(new URL('../bin/latest-yml-check.js', import.meta.url));
const TOKEN = 'secret-token-value';
const sha512 = (text, encoding = 'base64') => createHash('sha512').update(text).digest(encoding);

let releases;
let seen;
let override;
let api;
let storage;

const listen = async (handler) => {
  const server = createServer(handler);
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  return server;
};
const origin = (server) => `http://127.0.0.1:${server.address().port}`;

/** The asset with this id, over all releases. */
const assetById = (id) => releases.flatMap((release) => release.assets).find((asset) => asset.id === Number(id));

before(async () => {
  storage = await listen((request, response) => {
    seen.push({ host: 'storage', url: request.url, auth: request.headers.authorization });
    const asset = assetById(request.url.slice(1));
    if (asset.truncate) {
      response.writeHead(200, { 'content-length': asset.content.length });
      response.write(asset.content.slice(0, 2));
      setTimeout(() => response.destroy(), 20);
    } else if (asset.short) response.end(asset.content.slice(0, 2));
    else response.end(asset.content);
  });
  api = await listen((request, response) => {
    const { pathname, searchParams } = new URL(request.url, 'http://x');
    const authorized = request.headers.authorization === `Bearer ${TOKEN}`;
    seen.push({ host: 'api', url: request.url, auth: request.headers.authorization });
    const send = (status, body, headers) => response.writeHead(status, headers).end(JSON.stringify(body));
    if (override) return send(...override);
    const path = pathname.replace('/repos/o/r/', '');
    const view = ({ assets, ...release }) => release;
    const page = (items) => send(200, items.slice((searchParams.get('page') - 1) * 100, searchParams.get('page') * 100));
    let match;
    if (path === 'releases/latest') {
      const latest = releases.find((release) => !release.draft && !release.prerelease);
      return latest ? send(200, view(latest)) : send(404, {});
    }
    if ((match = /^releases\/tags\/(.+)$/.exec(path))) {
      const release = releases.find((item) => !item.draft && item.tag_name === decodeURIComponent(match[1]));
      return release ? send(200, view(release)) : send(404, {});
    }
    if (path === 'releases') return page(releases.filter((release) => authorized || !release.draft).map(view));
    if ((match = /^releases\/(\d+)\/assets$/.exec(path))) {
      const { assets } = releases.find((release) => release.id === Number(match[1]));
      return page(assets.map(({ id, name, size, state }) => ({ id, name, size, state })));
    }
    if ((match = /^releases\/assets\/(\d+)$/.exec(path))) return response.writeHead(302, { location: `${origin(storage)}/${match[1]}` }).end();
    return send(404, {});
  });
});

beforeEach(() => {
  releases = [];
  seen = [];
  override = null;
});

after(() => {
  for (const server of [api, storage]) {
    server.closeAllConnections();
    server.close();
  }
});

let nextId = 1;
function release(files, { tag = 'v1.0.0', ...extra } = {}) {
  const assets = Object.entries(files).map(([name, value]) => {
    const asset = typeof value === 'string' ? { content: value } : value;
    return { id: nextId++, name, state: 'uploaded', size: asset.content.length, ...asset };
  });
  releases.push({ id: nextId++, tag_name: tag, draft: false, prerelease: false, assets, ...extra });
}

const entry = (url, content, extra = {}) => ({ url, sha512: sha512(content), size: content.length, ...extra });
const feed = (files, extra = {}) => JSON.stringify({ version: '1.0.0', files, ...extra });

function run(args = [], env = {}) {
  return new Promise((resolve) => {
    const { PATH, SystemRoot } = process.env;
    execFile(process.execPath, [BIN, 'o/r', ...args], { env: { PATH, SystemRoot, GITHUB_API_URL: origin(api), ...env } }, (error, stdout, stderr) =>
      resolve({ code: error ? error.code : 0, stdout, stderr, all: stdout + stderr }),
    );
  });
}
const downloads = () => seen.filter((item) => item.host === 'storage').length;

test('unrelated YAML does not count as a requested platform feed', async () => {
  release({
    'builder-debug.yml': 'config: true',
    'latest-mac.yml': feed([entry('app.zip', 'zip')]),
    'app.zip': 'zip',
  });
  const { code, stdout } = await run(['--platform', 'win,mac', '--json']);
  assert.equal(code, 2, stdout);
  assert.equal(JSON.parse(stdout).verdict, 'unchecked');
  assert.match(stdout, /no update feed for Windows/);
});

test('a custom feed alone cannot satisfy a requested platform by default', async () => {
  release({
    'latest-mac-arm64.yml': feed([entry('app-arm64.zip', 'zip')]),
    'app-arm64.zip': 'zip',
  });
  const { code, stdout } = await run(['--platform', 'win', '--json']);
  const report = JSON.parse(stdout);
  assert.equal(code, 2, stdout);
  assert.equal(report.verdict, 'unchecked');
  assert.ok(report.findings.some((item) => item.message.includes('no update feed for Windows')));
  assert.equal((await run()).code, 0);
});

test('naming a custom channel makes its feed count for a requested platform', async () => {
  release({ 'stable.yml': feed([entry('app.exe', 'exe')]), 'app.exe': 'exe' });
  assert.equal((await run(['--platform', 'win'])).code, 2);
  assert.equal((await run(['--platform', 'win', '--channel', 'stable'])).code, 0);
});

test('a default feed still counts alongside a custom feed', async () => {
  release({
    'latest.yml': feed([entry('app.exe', 'exe')]),
    'app.exe': 'exe',
    'latest-mac-arm64.yml': feed([entry('app-arm64.zip', 'zip')]),
    'app-arm64.zip': 'zip',
  });
  assert.equal((await run(['--platform', 'win'])).code, 0);
});

test('repeated platform and channel options keep every request', async () => {
  release({ 'latest-mac.yml': feed([entry('app.zip', 'zip')]), 'app.zip': 'zip' });
  for (const args of [['--platform', 'win', '--platform', 'mac'], ['--channel=stable', '--channel=latest']]) {
    const result = await run(args);
    assert.equal(result.code, 2, result.all);
    assert.match(result.stdout, /no update feed for (Windows|channel stable)/);
  }
});

test('repeated tags are rejected before looking up the release', async () => {
  const result = await run(['--tag=v2', '--tag', 'v1', '--json']);
  assert.equal(result.code, 2);
  assert.equal(result.stdout, '');
  assert.match(result.stderr, /--tag/);
  assert.equal(seen.length, 0);
});

test('a stale feed version warns even when the download matches', async () => {
  release({ 'latest.yml': feed([entry('app.exe', 'exe')]), 'app.exe': 'exe' }, { tag: 'v1.1.0' });
  const result = await run(['--download', '--json']);
  assert.equal(result.code, 0, result.all);
  assert.equal(JSON.parse(result.stdout).verdict, 'warning');
  assert.match(result.stdout, /version 1\.0\.0.*v1\.1\.0/);
});

test('version comparison ignores build metadata and custom release names', async () => {
  for (const tag of ['v1.0.0+build.9', 'app/v2.0.0']) {
    release({ 'latest.yml': feed([entry('app.exe', 'exe')]), 'app.exe': 'exe' }, { tag });
    const result = await run(['--tag', tag, '--json']);
    assert.equal(JSON.parse(result.stdout).verdict, 'ok', result.all);
  }
});

test('a good release is ok, and says that hashes were not compared', async () => {
  release({ 'latest.yml': feed([entry('app.exe', 'exe')]), 'app.exe': 'exe' });
  const result = await run();
  assert.equal(result.code, 0, result.all);
  assert.match(result.stdout, /hash not compared/);
  assert.equal(result.stdout.match(/only applies if the app updates from this GitHub release/g).length, 1);
  assert.equal(downloads(), 1);
});

test('--download hashes every file an updater fetches, and no other', async () => {
  release({
    'latest-mac.yml': feed([entry('app.zip', 'zip'), entry('app.dmg', 'dmg')]),
    'app.zip': 'zip',
    'app.dmg': 'dmg',
  });
  const result = await run(['--download']);
  assert.equal(result.code, 0, result.all);
  assert.match(result.stdout, /1 with matching hash/);
  assert.equal(downloads(), 2);
});

test('a dot where the feed has a dash is broken, with the space explained', async () => {
  release({ 'latest.yml': feed([entry('My App Setup.exe', 'exe')]), 'My.App.Setup.exe': 'exe' });
  const { code, stdout } = await run();
  assert.equal(code, 1);
  assert.match(stdout, /BROKEN latest\.yml \(Windows\): My-App-Setup\.exe is not in release v1\.0\.0/);
  assert.match(stdout, /My\.App\.Setup\.exe\. The app name probably has a space/);
});

test('a name with a space matches a file with a dash', async () => {
  release({ 'latest.yml': feed([entry('My App.exe', 'exe')]), 'My-App.exe': 'exe' });
  assert.equal((await run()).code, 0);
});

test('a missing file is broken, also when its upload never finished', async () => {
  release({ 'latest.yml': feed([entry('app.exe', 'exe')]), 'app.exe': { content: 'exe', state: 'starter' } });
  assert.equal((await run()).code, 1);
});

test('a renamed file is found by its size', async () => {
  release({ 'latest-mac.yml': feed([entry('app-1.0.0-mac.zip', 'zip content')]), 'app-macos.zip': 'zip content' });
  const { code, stdout } = await run();
  assert.equal(code, 1);
  assert.match(stdout, /app-macos\.zip has exactly the size/);
});

test('stale size with the right hash is a warning on Windows', async () => {
  release({ 'latest.yml': feed([entry('app.exe', 'exe', { size: 99 })]), 'app.exe': 'exe' });
  const { code, stdout } = await run();
  assert.equal(code, 0);
  assert.match(stdout, /WARNING .*stale size/);
});

test('stale size with the right hash is a warning on Linux and macOS too, and macOS says why to fix it', async () => {
  release({
    'latest-linux.yml': feed([entry('app.AppImage', 'image', { size: 1 })]),
    'latest-mac.yml': feed([entry('app.zip', 'zip', { size: 99 })]),
    'app.AppImage': 'image',
    'app.zip': 'zip',
  });
  const { code, stdout } = await run();
  assert.equal(code, 0, stdout);
  assert.match(stdout, /WARNING latest-linux\.yml .*stale size in the feed \(1, really 5\), but its hash is right\.\n/);
  assert.match(stdout, /WARNING latest-mac\.yml .*stale size in the feed \(99, really 3\).*passes this size on/);
});

test('names that differ only in case are the same file, as on GitHub', async () => {
  release({ 'latest.yml': feed([entry('My-App-setup.EXE', 'exe')]), 'my-app-Setup.exe': 'exe' });
  for (const args of [[], ['--download']]) {
    const { code, stdout } = await run(args);
    assert.equal(code, 0, stdout);
    assert.doesNotMatch(stdout, /BROKEN|WARNING/);
  }
});

test('the exact name wins over one that differs in case', async () => {
  release({ 'latest.yml': feed([entry('app.exe', 'right')]), 'App.exe': 'wrong', 'app.exe': 'right' });
  assert.equal((await run(['--download'])).code, 0);
});

test('a wrong hash is broken: by size difference, and with --download at equal size', async () => {
  release({ 'latest.yml': feed([entry('app.exe', 'other content')]), 'app.exe': 'exe' });
  assert.equal((await run()).code, 1);
  releases = [];
  release({ 'latest.yml': feed([entry('app.exe', 'old')]), 'app.exe': 'new' });
  assert.equal((await run()).code, 0);
  const { code, stdout } = await run(['--download']);
  assert.equal(code, 1);
  assert.match(stdout, /sha512 of app\.exe does not match/);
});

test('a missing hash is broken', async () => {
  release({ 'latest.yml': feed([{ url: 'app.exe' }]), 'app.exe': 'exe' });
  const { code, stdout } = await run();
  assert.equal(code, 1);
  assert.match(stdout, /no sha512/);
});

test('a folded sha512 and the old top-level form are read', async () => {
  const folded = `version: 1.0.0\nfiles:\n  - url: app.AppImage\n    sha512: >-\n      ${sha512('linux')}\n    size: 5\n`;
  release({ 'latest-linux.yml': folded, 'app.AppImage': 'linux', 'latest.yml': `version: 1.0.0\npath: app.exe\nsha512: ${sha512('exe')}\n`, 'app.exe': 'exe' });
  const { code, stdout } = await run(['--download']);
  assert.equal(code, 0, stdout);
  assert.equal(stdout.match(/1 with matching hash/g).length, 2);
});

test('a hex sha512 is accepted', async () => {
  release({ 'latest.yml': feed([entry('app.exe', 'exe', { sha512: sha512('exe', 'hex') })]), 'app.exe': 'exe' });
  assert.equal((await run(['--download'])).code, 0);
});

test('a macOS feed without a zip is a warning, and broken when macOS is named', async () => {
  release({ 'latest-mac.yml': feed([entry('app.dmg', 'dmg')]), 'app.dmg': 'dmg' });
  const { code, stdout } = await run();
  assert.equal(code, 0, stdout);
  assert.match(stdout, /WARNING .*macOS\): it lists no zip.*fine if your macOS app does not update itself/);
  const named = await run(['--platform', 'mac']);
  assert.equal(named.code, 1, named.all);
  assert.match(named.stdout, /BROKEN .*it lists no zip/);
});

test('problems in a custom channel are warnings, and broken when the channel is named', async () => {
  release({
    'latest.yml': feed([entry('app.exe', 'exe')]),
    'bit-latest.yml': feed([entry('app.exe', 'exe'), entry('gone.7z', 'x')]),
    'stable-mac.yml': feed([entry('gone.zip', 'zip')]),
    'app.exe': 'exe',
  });
  const { code, stdout } = await run();
  assert.equal(code, 0, stdout);
  assert.match(stdout, /WARNING stable-mac\.yml .*gone\.zip is not in release/);
  assert.match(stdout, /only read this feed if the app sets the channel "stable"/);
  assert.equal((await run(['--channel', 'stable'])).code, 1);
  assert.equal((await run(['--channel', 'bit-latest'])).code, 0);
  const absent = await run(['--channel', 'win']);
  assert.equal(absent.code, 2, absent.all);
  assert.match(absent.stdout, /no update feed for channel win/);
});

test('a custom channel that could not be checked is still not a pass', async () => {
  release({ 'latest.yml': feed([entry('app.exe', 'exe')]), 'stable.yml': feed([entry('big.exe', 'big exe', { size: 1 })]), 'app.exe': 'exe', 'big.exe': { content: 'big exe', truncate: true } });
  assert.equal((await run()).code, 2);
});

test('a latest.yml in another format could not be checked, an empty file list is broken', async () => {
  release({ 'latest.yml': 'version: 2.0.5\nchangelog: text\n' });
  const { code, stdout } = await run();
  assert.equal(code, 2, stdout);
  assert.match(stdout, /not an electron-updater feed/);
  releases = [];
  release({ 'latest.yml': 'version: 2.0.5\nfiles: []\n' });
  assert.equal((await run()).code, 1);
});

test('a missing or different dmg is a warning', async () => {
  release({ 'latest-mac.yml': feed([entry('app.zip', 'zip'), entry('a.dmg', 'dmg'), entry('b.dmg', 'dmg', { size: 9 })]), 'app.zip': 'zip', 'b.dmg': 'dmg' });
  const { code, stdout } = await run();
  assert.equal(code, 0);
  assert.equal(stdout.match(/^WARNING/gm).length, 2);
  assert.match(stdout, /^ok latest-mac\.yml .*1 with matching name and size, hash not compared/m);
});

test('an arm64 Linux feed is checked and named', async () => {
  release({ 'latest-linux-arm64.yml': feed([entry('app-arm64.AppImage', 'x'), entry('app.deb', 'x')]), 'app-arm64.AppImage': 'x' });
  const { code, stdout } = await run();
  assert.equal(code, 1);
  assert.match(stdout, /latest-linux-arm64\.yml \(Linux arm64 deb\): app\.deb is not in/);
});

test('a prerelease and a custom channel are checked, other yml files are ignored', async () => {
  release({ 'beta.yml': 'version: [', 'nightly.yml': feed([entry('gone.exe', 'x')]), 'compose.yml': 'services: {}' }, { tag: 'v1.0.0-beta.1', prerelease: true });
  assert.equal((await run()).code, 2);
  const { code, stdout } = await run(['--tag', 'v1.0.0-beta.1']);
  assert.equal(code, 1);
  assert.match(stdout, /BROKEN beta\.yml .*not valid YAML/);
  assert.match(stdout, /WARNING nightly\.yml .*gone\.exe/);
  assert.match(stdout, /note compose\.yml: ignored/);
});

test('a "tag" key in the feed is followed to the other release', async () => {
  release({ 'latest.yml': feed([entry('app.exe', 'exe')], { tag: 'v0.9.0' }) });
  assert.equal((await run()).code, 1);
  release({ 'app.exe': 'exe' }, { tag: 'v0.9.0' });
  const { code, stdout } = await run();
  assert.equal(code, 0, stdout);
  assert.match(stdout, /sends updaters to release v0\.9\.0/);
});

test('a feed kept for old installs can name an older release, also with another case or a stale size', async () => {
  const old = { version: '0.0.40', tag: 'v0.0.40' };
  release({
    'latest.yml': feed([entry('App-Setup-0.0.40.exe', 'old exe')], old),
    'latest-mac.yml': feed([entry('app-0.0.40.zip', 'old zip', { size: 99 })], old),
    'stable.yml': feed([entry('App-Setup.exe', 'new exe')], { version: '2.4.0' }),
    'App-Setup.exe': 'new exe',
  }, { tag: 'v2.4.0' });
  release({ 'App-Setup-0.0.40.exe': 'old exe', 'App-0.0.40.zip': 'old zip' }, { tag: 'v0.0.40' });
  const { code, stdout } = await run();
  assert.equal(code, 0, stdout);
  assert.doesNotMatch(stdout, /BROKEN/);
});

test('an old version named without a "tag" key is looked up in this release, and is broken when absent', async () => {
  release({ 'latest.yml': feed([entry('App-Setup-0.0.40.exe', 'old exe')], { version: '0.0.40' }), 'App-Setup.exe': 'new exe' }, { tag: 'v2.4.0' });
  release({ 'App-Setup-0.0.40.exe': 'old exe' }, { tag: 'v0.0.40' });
  const { code, stdout } = await run();
  assert.equal(code, 1, stdout);
  assert.match(stdout, /App-Setup-0\.0\.40\.exe is not in release v2\.4\.0/);
});

test('--platform leaves out systems the app does not update on', async () => {
  release({ 'latest.yml': feed([entry('app.exe', 'exe')]), 'latest-mac.yml': feed([entry('gone.zip', 'zip')]), 'app.exe': 'exe' });
  assert.equal((await run()).code, 1);
  const only = await run(['--platform', 'win']);
  assert.equal(only.code, 0, only.all);
  assert.match(only.stdout, /note latest-mac\.yml: skipped, --platform leaves it out/);
  assert.equal((await run(['--platform', 'win,mac'])).code, 1);
  const absent = await run(['--platform', 'win, linux']);
  assert.equal(absent.code, 2, absent.all);
  assert.match(absent.stdout, /no update feed for Linux/);
});

test('a draft needs the token, which stays away from output and storage', async () => {
  release({ 'latest.yml': feed([entry('app.exe', 'exe')]), 'app.exe': 'exe' }, { draft: true });
  const without = await run(['--tag', 'v1.0.0']);
  assert.equal(without.code, 2);
  assert.match(without.stdout, /needs a token/);
  for (const args of [[], ['--json']]) {
    seen = [];
    const result = await run(['--tag', 'v1.0.0', '--download', ...args], { GH_TOKEN: TOKEN });
    assert.equal(result.code, 0, result.all);
    assert.ok(!result.all.includes(TOKEN));
    assert.ok(seen.filter((item) => item.host === 'api').every((item) => item.auth === `Bearer ${TOKEN}`));
    assert.equal(downloads(), 2);
    assert.ok(seen.filter((item) => item.host === 'storage').every((item) => item.auth === undefined));
  }
});

test('a token that cannot be sent is not printed', async () => {
  const result = await run([], { GITHUB_TOKEN: 'secret\nvalue' });
  assert.equal(result.code, 2);
  assert.ok(!result.all.includes('secret'));
});

test('no release, no feed, rate limit and no connection could not be checked', async () => {
  const unchecked = async (pattern, env) => {
    const { code, stdout } = await run([], env);
    assert.equal(code, 2, stdout);
    assert.match(stdout, pattern);
    assert.match(stdout, /not a pass/);
  };
  await unchecked(/no published release/);
  release({ 'app.exe': 'exe' });
  await unchecked(/no latest\*\.yml/);
  override = [403, {}, { 'x-ratelimit-remaining': '0', 'x-ratelimit-reset': '1800000000' }];
  await unchecked(/rate limit reached until 2027-01-15T08:00:00\.000Z\. Set GITHUB_TOKEN/);
  override = [500, {}];
  await unchecked(/HTTP 500/);
  await unchecked(/network error/, { GITHUB_API_URL: 'http://127.0.0.1:1' });
});

test('a download that ends early is not a verdict about the hash', async () => {
  for (const how of [{ truncate: true }, { short: true }]) {
    releases = [];
    release({ 'latest.yml': feed([entry('app.exe', 'exe content')]), 'app.exe': { content: 'exe content', ...how } });
    const { code, stdout } = await run(['--download']);
    assert.equal(code, 2, stdout);
    assert.match(stdout, /NOT CHECKED .*download of app\.exe/);
  }
});

test('absolute URLs and paths out of the release are not checked and not fetched', async () => {
  release({ 'latest.yml': feed([entry('https://example.com/app.exe', 'x')]), 'latest-linux.yml': feed([entry('../v2/app.AppImage', 'x')]) });
  const { code, stdout } = await run(['--download']);
  assert.equal(code, 2);
  assert.match(stdout, /is an absolute URL, not checked/);
  assert.match(stdout, /points outside this release, not checked/);
  assert.equal(downloads(), 2);
});

test('broken wins over not checked', async () => {
  release({ 'latest.yml': feed([entry('https://example.com/app.exe', 'x')]), 'latest-linux.yml': feed([entry('app.deb', 'x')]) });
  assert.equal((await run()).code, 1);
});

test('hostile feeds end in a verdict, with clean output', async () => {
  release({
    'latest.yml': feed([entry('\u001b[31mx\n::error::y.exe', 'x')]),
    'latest-linux.yml': { content: 'x', size: 5_000_000 },
    'latest-mac.yml': feed([entry('constructor.zip', 'x'), entry('__proto__', 'x')]),
    'alpha.yml': 'a: &a [1]\nversion: 1.0.0\nfiles: {length: 3}\n',
  });
  const { code, stdout, stderr } = await run();
  assert.equal(code, 1);
  assert.equal(stderr, '');
  assert.ok(!stdout.includes('\u001b'));
  assert.ok(!/^::/m.test(stdout));
  assert.match(stdout, /NOT CHECKED latest-linux\.yml .*larger than 1 MB/);
  assert.match(stdout, /BROKEN alpha\.yml .*not a list/);
});

test('more than 100 assets are all read', async () => {
  const many = Object.fromEntries(Array.from({ length: 120 }, (_, i) => [`file-${i}.txt`, 'x']));
  release({ ...many, 'latest.yml': feed([entry('app.exe', 'exe')]), 'app.exe': 'exe' });
  assert.equal((await run()).code, 0);
});

test('--json has a stable shape and the same exit code', async () => {
  release({ 'latest.yml': feed([entry('My-App.exe', 'exe')]), 'My.App.exe': 'exe' });
  const { code, stdout } = await run(['--json']);
  assert.equal(code, 1);
  const report = JSON.parse(stdout);
  assert.deepEqual(Object.keys(report), ['schemaVersion', 'repository', 'tag', 'draft', 'feeds', 'findings', 'verdict', 'exitCode', 'appliesIf']);
  assert.equal(report.verdict, 'broken');
  assert.equal(report.exitCode, 1);
  assert.deepEqual(report.feeds, [
    {
      name: 'latest.yml',
      affects: 'Windows',
      filesFrom: 'v1.0.0',
      status: 'broken',
      files: [{ name: 'My-App.exe', usedBy: ['x64', 'ia32', 'arm64'], present: false, size: 'not-checked', hash: 'not-checked' }],
    },
  ]);
  assert.deepEqual(Object.keys(report.findings[0]), ['level', 'feed', 'affects', 'message', 'file', 'cause', 'fix']);
});

test('bad arguments exit 2', async () => {
  for (const args of [['extra'], ['--nope'], ['--tag', ''], ['--platform', ''], ['--platform', 'win,bsd'], ['--channel', '']]) assert.equal((await run(args)).code, 2);
});
