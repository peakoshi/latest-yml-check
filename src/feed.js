// The rules electron-updater 6.8 uses to read a feed and choose a file.
import { load } from 'js-yaml';

export class FeedError extends Error {}

const SEMVER = /^v?(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)(-(0|[1-9]\d*|\d*[a-z-][\da-z-]*)(\.(0|[1-9]\d*|\d*[a-z-][\da-z-]*))*)?(\+[\da-z-]+(\.[\da-z-]+)*)?$/i;
const LINUX_TYPES = ['AppImage', 'deb', 'rpm', 'pacman'];

/** Split a feed file name into channel, platform and Linux architecture. */
export function parseFeedName(name) {
  const match = /^(.+?)(?:-(mac)|-(linux)(?:-(arm64|arm|ia32|riscv64|loong64))?)?\.yml$/.exec(name);
  if (!match) return null;
  const platform = match[2] ?? match[3] ?? 'win';
  return { channel: match[1], platform, arch: platform === 'linux' ? (match[4] ?? 'x64') : null };
}

/** The channel electron-updater asks for when the release tag is a prerelease. */
export function tagChannel(tag) {
  return SEMVER.exec(tag)?.[4]?.slice(1).split('.')[0] ?? null;
}

export function versionMismatch(version, tag) {
  const comparable = (value) => value.trim().replace(/^v/i, '').split('+')[0];
  return SEMVER.test(tag) && comparable(version) !== comparable(tag);
}

export function parseFeed(text) {
  let info;
  try {
    info = load(text);
  } catch (error) {
    const line = error.mark ? ` at line ${error.mark.line + 1}` : '';
    throw new FeedError(`it is not valid YAML (${error.reason ?? 'parse error'}${line})`);
  }
  if (info === null || typeof info !== 'object') throw new FeedError('it is empty or not a YAML mapping');
  return info;
}

/** Where one listed path leads. `name` is null when it is not a file of release `tag`. */
function resolveFile(entry, repo, tag) {
  if (entry.size != null && !['number', 'string'].includes(typeof entry.size)) {
    throw new FeedError('a listed file has an invalid "size"');
  }
  const url = entry.url;
  const base = `/${repo}/releases/download/${tag}/`;
  const { pathname } = new URL(base + url.replace(/ /g, '-'), 'https://github.com');
  const prefix = new URL(base, 'https://github.com').pathname;
  const file = { url, pathname, name: null, entry, external: /^[a-z][a-z\d+.-]*:\/\//i.test(url) };
  if (!file.external && pathname.startsWith(prefix)) {
    file.name = pathname.slice(prefix.length);
    try {
      file.name = decodeURIComponent(file.name);
    } catch {
      // A broken % escape never matches a file, here or on GitHub.
    }
  }
  return file;
}

/** List the files of a parsed feed. Throws where electron-updater rejects the whole feed. */
export function resolveFeed(info, repo, releaseTag) {
  if (typeof info.version !== 'string' || info.version.length > 256 || !SEMVER.test(info.version.trim())) {
    throw new FeedError('its "version" is missing or not a valid version such as 1.2.3');
  }
  // A "tag" key in the feed replaces the release tag, so files can live in another release.
  if (Object.hasOwn(info, 'tag') && !['string', 'number'].includes(typeof info.tag)) {
    throw new FeedError('its "tag" must be a string or number');
  }
  const tag = Object.hasOwn(info, 'tag') ? String(info.tag) : releaseTag;
  let list = info.files;
  if (!(list?.length > 0)) {
    if (info.path == null) throw new FeedError('it lists no files');
    list = [{ url: info.path, sha2: info.sha2, sha512: info.sha512 }];
  }
  if (!Array.isArray(list)) throw new FeedError('its "files" is not a list');
  const files = list.map((entry) => {
    if (typeof entry?.url !== 'string') throw new FeedError('a listed file has no usable "url"');
    if (entry.sha512 == null && entry.sha2 == null) {
      throw new FeedError('a listed file has no sha512, and electron-updater then rejects the whole feed');
    }
    return resolveFile(entry, repo, tag);
  });
  const packages = {};
  for (const arch of ['x64', 'ia32', 'arm64']) {
    const entry = info.packages?.[arch] || info.packages?.ia32;
    if (entry == null) continue;
    if (typeof entry.path !== 'string') throw new FeedError('a listed package has no usable "path"');
    packages[arch] = resolveFile({ ...entry, url: entry.path }, repo, tag);
  }
  return { tag, files, packages };
}

const hasExtension = (file, extension) => file.pathname.toLowerCase().endsWith(`.${extension.toLowerCase()}`);

function findFile(files, extension, not, arch) {
  const matching = files.filter((file) => hasExtension(file, extension));
  const found = matching.find((file) => file.pathname.includes(arch) || file.url.includes(arch)) ?? matching[0];
  if (found) return found;
  return not ? files.find((file) => !not.some((other) => hasExtension(file, other))) : files[0];
}

/** For each kind of installed app that reads this feed, the files its updater fetches. */
export function pickFiles({ platform, arch }, { files, packages }) {
  if (platform === 'win') {
    return ['x64', 'ia32', 'arm64'].map((cpu) => {
      const file = findFile(files, 'exe', null, cpu);
      // electron-updater attaches packageInfo only to the first file.
      const fetches = file === files[0] && packages[cpu] ? [file, packages[cpu]] : [file];
      return { client: cpu, fetches, usable: hasExtension(file, 'exe') };
    });
  }
  if (platform === 'mac') {
    const isArm = (file) => file.pathname.includes('arm64') || file.url.includes('arm64');
    return ['x64', 'arm64'].map((cpu) => {
      const own = files.filter((file) => isArm(file) === (cpu === 'arm64' && files.some(isArm)));
      const file = findFile(own, 'zip', ['pkg', 'dmg'], cpu);
      const usable = file !== undefined && hasExtension(file, 'zip');
      return { client: cpu, fetches: usable ? [file] : [], usable, listed: own.length > 0 };
    });
  }
  return LINUX_TYPES.filter((type) => files.some((file) => hasExtension(file, type))).map((type) => ({
    client: type,
    fetches: [findFile(files, type, [], arch)],
    usable: true,
  }));
}

/** How electron-updater compares the hash: exact text, sha512 first, hex or base64 by shape. */
export function expectedHash({ sha512, sha2 }) {
  if (sha512 != null) {
    const hex = typeof sha512 === 'string' && sha512.length === 128 && !/[+Z=]/.test(sha512);
    const valid = typeof sha512 === 'string' && (hex ? /^[\da-f]{128}$/ : /^[A-Za-z\d+/]{86}==$/).test(sha512);
    return { algorithm: 'sha512', encoding: hex ? 'hex' : 'base64', value: sha512, valid };
  }
  if (sha2 == null) return null;
  return { algorithm: 'sha256', encoding: 'hex', value: sha2, valid: typeof sha2 === 'string' && /^[\da-f]{64}$/.test(sha2) };
}
