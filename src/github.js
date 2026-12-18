import { createHash } from 'node:crypto';

/** Something could not be checked. Never a verdict about the release. */
export class CheckError extends Error {
  constructor(message, status) {
    super(message);
    this.status = status;
  }
}

const MAX_REDIRECTS = 5;

export function createGitHub({ apiUrl, token, repo }) {
  let api;
  try {
    api = new URL(`${apiUrl.replace(/\/+$/, '')}/`);
  } catch {
    throw new CheckError('GITHUB_API_URL is not a valid URL');
  }
  // fetch puts an invalid header value into its error text, so reject it here.
  if (token && !/^[\x21-\x7e]+$/.test(token)) throw new CheckError('the GitHub token contains characters that cannot be sent');

  async function request(path, accept) {
    let url = new URL(`repos/${repo}/${path}`, api);
    for (let hop = 0; hop <= MAX_REDIRECTS; hop += 1) {
      const headers = { accept, 'user-agent': 'latest-yml-check' };
      if (token && url.origin === api.origin) headers.authorization = `Bearer ${token}`;
      let response;
      try {
        response = await fetch(url, { headers, redirect: 'manual' });
      } catch (error) {
        throw new CheckError(`network error from ${url.host} (${error.cause?.code ?? 'request failed'})`);
      }
      if (response.ok) return response;
      await response.body?.cancel().catch(() => {});
      const location = response.headers.get('location');
      if (response.status < 300 || response.status >= 400 || !location) throw statusError(response, url);
      const next = URL.canParse(location, url) ? new URL(location, url) : null;
      if (!next || (url.protocol === 'https:' && next.protocol !== 'https:')) {
        throw new CheckError(`${url.host} sent an unsafe redirect`);
      }
      url = next;
    }
    throw new CheckError('too many redirects');
  }

  function statusError({ status, headers }, url) {
    const limited = status === 429 || (status === 403 && (headers.get('x-ratelimit-remaining') === '0' || headers.has('retry-after')));
    if (limited) {
      const reset = Number(headers.get('x-ratelimit-reset'));
      const until = reset > 0 && reset < 1e11 ? ` until ${new Date(reset * 1000).toISOString()}` : '';
      return new CheckError(`GitHub rate limit reached${until}${token ? '' : '. Set GITHUB_TOKEN for a higher limit'}`, status);
    }
    if (status === 401) return new CheckError('GitHub rejected the token', status);
    return new CheckError(`${url.host} answered HTTP ${status}`, status);
  }

  async function json(path) {
    const response = await request(path, 'application/vnd.github+json');
    try {
      return await response.json();
    } catch {
      throw new CheckError('GitHub sent an answer that is not complete JSON');
    }
  }

  async function* pages(path) {
    for (let page = 1; page <= 20; page += 1) {
      const items = await json(`${path}?per_page=100&page=${page}`);
      if (!Array.isArray(items)) throw new CheckError('GitHub sent an unexpected answer');
      yield* items;
      if (items.length < 100) return;
    }
  }

  async function findRelease(tag) {
    try {
      return await json(tag === undefined ? 'releases/latest' : `releases/tags/${encodeURIComponent(tag)}`);
    } catch (error) {
      if (error.status !== 404) throw error;
    }
    if (tag === undefined) {
      throw new CheckError('no published release found (or the repository does not exist, or is private and needs a token)', 404);
    }
    if (token) {
      for await (const release of pages('releases')) {
        if (release?.draft && release.tag_name === tag) return release;
      }
    }
    throw new CheckError(`no release with tag ${tag}${token ? ' (a draft needs a token with write access)' : ' (a draft or private release needs a token)'}`, 404);
  }

  /** Read an asset to the end, or fail. `onChunk` sees every chunk, nothing is kept here. */
  async function readAsset(asset, onChunk) {
    const response = await request(`releases/assets/${asset.id}`, 'application/octet-stream');
    let bytes = 0;
    try {
      for await (const chunk of response.body ?? []) {
        bytes += chunk.length;
        if (bytes > asset.size) break;
        onChunk(chunk);
      }
    } catch {
      throw new CheckError(`the download of ${asset.name} stopped early`);
    }
    if (bytes !== asset.size) throw new CheckError(`the download of ${asset.name} does not have the size GitHub reports`);
  }

  return {
    /** A release with its uploaded assets. No tag means the latest release. */
    async release(tag) {
      const release = await findRelease(tag);
      if (!Number.isInteger(release?.id) || typeof release.tag_name !== 'string') throw new CheckError('GitHub sent an unexpected answer');
      const assets = [];
      for await (const asset of pages(`releases/${release.id}/assets`)) {
        if (asset.state === undefined || asset.state === 'uploaded') assets.push(asset);
      }
      return { tag: release.tag_name, draft: release.draft === true, assets };
    },
    async text(asset) {
      const chunks = [];
      await readAsset(asset, (chunk) => chunks.push(chunk));
      return Buffer.concat(chunks).toString('utf8');
    },
    async digest(asset, algorithm) {
      const hash = createHash(algorithm);
      await readAsset(asset, (chunk) => hash.update(chunk));
      return hash.digest();
    },
  };
}
