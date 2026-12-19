import { expectedHash, FeedError, parseFeed, parseFeedName, pickFiles, resolveFeed, tagChannel, versionMismatch } from './feed.js';
import { CheckError } from './github.js';

const MAX_FEED_BYTES = 1024 * 1024;
export const PLATFORM = { win: 'Windows', mac: 'macOS', linux: 'Linux' };
const CLIENT = { mac: { x64: 'Intel', arm64: 'Apple silicon' } };

export const APPLIES_IF = 'This only applies if the app updates from this GitHub release with electron-updater and does not change the file names itself.';
export const EXIT = { ok: 0, warning: 0, broken: 1, unchecked: 2 };

/** Names come from the release, so make them safe for a terminal or a CI log. */
export const show = (text) => {
  const clean = String(text).replace(/[\p{C}\u2028\u2029]/gu, '?');
  return clean.length > 200 ? `${clean.slice(0, 200)}...` : clean;
};

const simplify = (name) => name.toLowerCase().replace(/[^\p{L}\p{N}]/gu, '');

function findAsset(assets, name) {
  // GitHub download links ignore case.
  return assets.find((asset) => asset.name === name) ?? assets.find((asset) => asset.name.toLowerCase() === name.toLowerCase());
}

function explainMissing(file, assets) {
  const key = simplify(file.name);
  const renamed = key && assets.find((asset) => simplify(asset.name) === key);
  if (renamed) {
    const fix = `rename the release file to ${show(file.name)}. To prevent it, set "artifactName" in electron-builder to a name without spaces.`;
    const spaced = file.name.length === renamed.name.length && [...file.name].every((char, i) => char === renamed.name[i] || (char === '-' && renamed.name[i] === '.'));
    const why = spaced ? ' The app name probably has a space: electron-builder writes a dash in the feed, GitHub stores a dot.' : ' Only the punctuation differs.';
    return { cause: `the release has ${show(renamed.name)}.${why}`, fix };
  }
  const extension = /\.[^.]+$/.exec(file.name)?.[0];
  const sameSize = extension && assets.find((asset) => asset.size === file.entry.size && asset.name.endsWith(extension));
  if (sameSize) {
    return {
      cause: `${show(sameSize.name)} has exactly the size the feed gives, so the file was probably renamed after the build.`,
      fix: `upload it as ${show(file.name)}, or set "artifactName" in electron-builder instead of renaming.`,
    };
  }
  return { fix: 'upload the file, or publish the feed that was built together with the release files.' };
}

function describeClients({ platform, arch }, clients, total) {
  const base = PLATFORM[platform] + (arch && arch !== 'x64' ? ` ${arch}` : '');
  if (clients.length === 0 || (platform !== 'linux' && clients.length === total)) return base;
  return `${base} ${clients.map((client) => CLIENT[platform]?.[client] ?? client).join('/')}`;
}

export async function checkRelease({ github, tag, repo, download = false, platforms = null, channels = [] }) {
  const release = await github.release(tag);
  const report = { tag: release.tag, draft: release.draft, feeds: [], findings: [] };
  const digests = new Map();
  const releases = new Map([[release.tag, release.assets]]);
  const covered = { platforms: new Set(), channels: new Set() };
  const known = new Set(['latest', 'alpha', 'beta', tagChannel(release.tag), ...channels]);

  const digest = (asset, algorithm) => {
    const key = `${asset.id}:${algorithm}`;
    if (!digests.has(key)) digests.set(key, github.digest(asset, algorithm));
    return digests.get(key);
  };

  async function assetsOf(name) {
    if (!releases.has(name)) {
      const other = await github.release(name).catch((error) => {
        if (error.status === 404) return { assets: [] };
        throw error;
      });
      releases.set(name, other.draft ? [] : other.assets);
    }
    return releases.get(name);
  }

  async function checkFile(feed, file, usedBy, platform, assets, add) {
    const used = usedBy.length > 0;
    const name = show(file.name ?? file.url);
    const result = { name: file.name ?? file.url, usedBy, present: null, size: 'not-checked', hash: 'not-checked' };
    feed.files.push(result);
    const fail = (message, extra) => add(used ? 'broken' : 'warning', message, { file: result.name, ...extra }, usedBy);

    if (file.name === null) {
      const why = file.external ? 'is an absolute URL' : 'points outside this release';
      add(used ? 'unchecked' : 'note', `${name} ${why}, not checked.`, { file: result.name }, usedBy);
      return;
    }
    const asset = findAsset(assets, file.name);
    result.present = asset !== undefined;
    if (!asset) {
      fail(`${name} is not in release ${show(feed.filesFrom)}.`, explainMissing(file, assets));
      return;
    }
    const { size } = file.entry;
    const stale = size != null && Number(size) !== asset.size;
    if (size != null) result.size = stale ? 'different' : 'match';
    if (!used) {
      if (stale) fail(`${name} has a different size than the feed says. No updater fetches it.`);
      return;
    }
    const expected = expectedHash(file.entry);
    if (!expected) {
      add('warning', `${name} has no hash in the feed, so nobody can verify it.`, { file: result.name }, usedBy);
      return;
    }
    const rebuild = { fix: 'publish the feed and the files from the same build. Signing or repacking a file after the build changes its hash.' };
    if (!expected.valid) {
      result.hash = 'mismatch';
      fail(`the ${expected.algorithm} listed for ${name} is not a valid hash.`, rebuild);
      return;
    }
    if (!download && size != null && !stale) return;
    const actual = await digest(asset, expected.algorithm);
    result.hash = actual.toString(expected.encoding) === expected.value ? 'match' : 'mismatch';
    if (result.hash === 'mismatch') {
      fail(`the ${expected.algorithm} of ${name} does not match the feed.`, rebuild);
    } else if (stale) {
      // MacUpdater sends the feed size as Content-Length when it hands the zip to Squirrel.Mac.
      const risk = platform === 'mac' ? ' The macOS updater passes this size on when it installs, so correct it.' : '';
      add('warning', `${name} has a stale size in the feed (${show(size)}, really ${asset.size}), but its hash is right.${risk}`, { file: result.name }, usedBy);
    }
  }

  async function checkFeed(asset, target) {
    const feed = { name: asset.name, affects: describeClients(target, [], 0), filesFrom: release.tag, status: 'ok', files: [] };
    let total = 0;
    const isKnown = known.has(target.channel);
    const add = (found, message, extra = {}, clients = []) => {
      // No app reads a custom channel unless it sets it, so only --channel makes these fail.
      const level = !isKnown && found === 'broken' ? 'warning' : found;
      report.findings.push({ level, feed: asset.name, affects: describeClients(target, clients, total), message, ...extra });
      if (level !== 'note' && (feed.status === 'ok' || level === 'broken' || (level === 'unchecked' && feed.status === 'warning'))) feed.status = level;
    };
    try {
      if (asset.size > MAX_FEED_BYTES) throw new CheckError('it is larger than 1 MB');
      const text = await github.text(asset);
      if (!isKnown) {
        // Any name can be a custom channel, so let the content decide.
        const looksLikeFeed = (() => {
          try {
            const info = parseFeed(text);
            return info.version != null && (info.files != null || info.path != null);
          } catch {
            return false;
          }
        })();
        if (!looksLikeFeed) {
          report.findings.push({ level: 'note', feed: asset.name, message: 'ignored, it does not look like an update feed.' });
          return;
        }
      }
      report.feeds.push(feed);
      if (!isKnown) {
        add('note', `updaters only read this feed if the app sets the channel "${show(target.channel)}". If yours does, add --channel ${show(target.channel)} so problems here fail.`);
      }
      const info = parseFeed(text);
      if (info.files == null && info.path == null) throw new CheckError('it has no "files" or "path", so it is not an electron-updater feed');
      const resolved = resolveFeed(info, repo, release.tag);
      if (versionMismatch(info.version, resolved.tag)) {
        add('warning', `feed version ${show(info.version)} differs from tag ${show(resolved.tag)}. Installed apps use the feed version to decide whether to update.`);
      }
      feed.filesFrom = resolved.tag;
      const assets = await assetsOf(resolved.tag);
      const picks = pickFiles(target, resolved);
      total = picks.length;
      if (total === 0) add('warning', 'it lists no AppImage, deb, rpm or pacman file, so no Linux app updates from it.');
      const unusable = picks.filter((pick) => !pick.usable && pick.listed !== false).map((pick) => pick.client);
      if (unusable.length > 0 && target.platform === 'mac') {
        // Common on purpose: an unsigned macOS app cannot update itself.
        const level = platforms ? 'broken' : 'warning';
        const why = platforms ? '' : ' That is fine if your macOS app does not update itself.';
        add(level, `it lists no zip file. macOS apps update from a zip, not a dmg.${why}`, { fix: 'add the "zip" target next to "dmg" in electron-builder.' }, unusable);
      } else if (unusable.length > 0) {
        add('warning', 'it lists no exe file. The updater takes the first file instead.', {}, unusable);
      }
      for (const pick of picks.filter((item) => item.listed === false)) {
        add('note', 'it lists no file for these Macs. That is fine if you do not ship for them.', {}, [pick.client]);
      }
      const files = new Set([...resolved.files, ...picks.flatMap((pick) => pick.fetches)]);
      for (const file of files) {
        const usedBy = picks.filter((pick) => pick.fetches.includes(file)).map((pick) => pick.client);
        try {
          await checkFile(feed, file, usedBy, target.platform, assets, add);
        } catch (error) {
          if (!(error instanceof CheckError)) throw error;
          add('unchecked', `could not check ${show(file.name)}: ${show(error.message)}.`, { file: file.name }, usedBy);
        }
      }
    } catch (error) {
      if (!report.feeds.includes(feed)) report.feeds.push(feed);
      if (error instanceof FeedError) {
        add('broken', `the updater cannot use this feed: ${show(error.message)}.`, { fix: 'publish the feed that electron-builder wrote, unchanged.' });
      } else if (error instanceof CheckError) {
        add('unchecked', `could not check this feed: ${show(error.message)}.`);
      } else throw error;
    }
    // A custom name like latest-mac-arm64.yml could otherwise count as a Windows feed.
    if (isKnown) {
      covered.platforms.add(target.platform);
      covered.channels.add(target.channel);
    }
  }

  for (const asset of release.assets) {
    const target = parseFeedName(asset.name);
    if (!target) continue;
    if (platforms && !platforms.includes(target.platform)) {
      report.findings.push({ level: 'note', feed: asset.name, message: 'skipped, --platform leaves it out.' });
      continue;
    }
    await checkFeed(asset, target);
  }
  const absent = [
    ...(platforms ?? []).filter((item) => !covered.platforms.has(item)).map((item) => PLATFORM[item]),
    ...channels.filter((item) => !covered.channels.has(item)).map((item) => `channel ${show(item)}`),
  ];
  for (const wanted of absent) {
    report.findings.push({ level: 'unchecked', message: `release ${show(release.tag)} has no update feed for ${wanted}.` });
  }
  if (!platforms && report.feeds.length === 0) {
    report.findings.push({ level: 'unchecked', message: `release ${show(release.tag)} has no latest*.yml or other update feed.` });
  }
  return report;
}

export function verdictOf(findings) {
  return ['broken', 'unchecked', 'warning'].find((level) => findings.some((finding) => finding.level === level)) ?? 'ok';
}
