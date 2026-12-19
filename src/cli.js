import { readFileSync } from 'node:fs';
import { parseArgs } from 'node:util';
import { APPLIES_IF, checkRelease, EXIT, PLATFORM, show, verdictOf } from './check.js';
import { CheckError, createGitHub } from './github.js';

const USAGE = `Usage: latest-yml-check <owner/repo> [--tag <tag>] [--platform <list>] [--channel <list>]
                        [--download] [--json]

Checks that the latest*.yml update feeds of a GitHub release match its files.

  --tag <tag>        release to check (default: the latest release)
  --platform <list>  only check win, mac or linux, separated by commas
  --channel <list>   custom channels your app sets, so that problems in them fail
  --download         download and hash every file an updater would fetch
  --json             print the result as JSON
  --version          print the version
  --help             print this text

GITHUB_TOKEN or GH_TOKEN is used if set. Draft releases need a token and --tag.
Exit codes: 0 ok or warnings only, 1 broken, 2 could not check.
`;

const LABEL = { broken: 'BROKEN', warning: 'WARNING', unchecked: 'NOT CHECKED', note: 'note' };
const RESULT = {
  ok: 'ok',
  warning: 'ok, with warnings',
  broken: 'broken, electron-updater would fail on this release',
  unchecked: 'could not check everything, this is not a pass',
};

function feedSummary(feed) {
  const used = feed.files.filter((file) => file.usedBy.length > 0);
  const hashed = used.filter((file) => file.hash === 'match').length;
  const rest = used.filter((file) => file.hash === 'not-checked' && file.size === 'match').length;
  const parts = [];
  if (hashed) parts.push(`${hashed} with matching hash`);
  if (rest) parts.push(`${rest} with matching name and size, hash not compared (use --download)`);
  return parts.length > 0 ? `ok ${show(feed.name)} (${feed.affects}): ${parts.join(', ')}` : null;
}

function format(report) {
  const lines = [`latest-yml-check ${report.repository}${report.tag ? ` ${show(report.tag)}` : ''}${report.draft ? ' (draft)' : ''}`, ''];
  for (const level of ['broken', 'unchecked', 'warning', 'note']) {
    for (const finding of report.findings.filter((item) => item.level === level)) {
      const where = finding.feed ? `${show(finding.feed)}${finding.affects ? ` (${finding.affects})` : ''}: ` : '';
      lines.push(`${LABEL[level]} ${where}${finding.message}`);
      if (finding.cause) lines.push(`  Cause: ${finding.cause}`);
      if (finding.fix) lines.push(`  Fix: ${finding.fix}`);
    }
  }
  for (const feed of report.feeds) {
    const summary = ['ok', 'warning'].includes(feed.status) ? feedSummary(feed) : null;
    if (summary) lines.push(summary);
    if (feed.filesFrom !== report.tag) lines.push(`note ${show(feed.name)}: its "tag" key sends updaters to release ${show(feed.filesFrom)}.`);
  }
  lines.push('', `Result: ${RESULT[report.verdict]} (exit ${report.exitCode}). ${APPLIES_IF}`, '');
  return lines.join('\n');
}

export async function main(argv, env) {
  let options;
  try {
    options = parseArgs({
      args: argv,
      allowPositionals: true,
      options: {
        tag: { type: 'string', multiple: true },
        platform: { type: 'string', multiple: true },
        channel: { type: 'string', multiple: true },
        download: { type: 'boolean' },
        json: { type: 'boolean' },
        version: { type: 'boolean' },
        help: { type: 'boolean', short: 'h' },
      },
    });
  } catch (error) {
    process.stderr.write(`${show(error.message)}\n\n${USAGE}`);
    return 2;
  }
  const { values, positionals } = options;
  if (values.help) {
    process.stdout.write(USAGE);
    return 0;
  }
  if (values.version) {
    process.stdout.write(`${JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8')).version}\n`);
    return 0;
  }
  const [repo] = positionals;
  if (values.tag && (values.tag.length !== 1 || !values.tag[0].trim())) {
    process.stderr.write(`Give --tag once with a release tag.\n\n${USAGE}`);
    return 2;
  }
  const tag = values.tag?.[0];
  if (positionals.length !== 1 || !/^[\w.-]+\/[\w.-]+$/.test(repo) || /(^|\/)\.{1,2}(\/|$)/.test(repo)) {
    process.stderr.write(`Give one repository as owner/repo.\n\n${USAGE}`);
    return 2;
  }

  const list = (values) => [...new Set(values.flatMap((value) => value.split(',')).map((item) => item.trim()))];
  const platforms = values.platform === undefined ? null : list(values.platform);
  const channels = values.channel === undefined ? [] : list(values.channel);
  if (platforms?.some((item) => !Object.hasOwn(PLATFORM, item)) || channels.includes('')) {
    process.stderr.write(`--platform takes win, mac or linux, --channel takes channel names. Separate them with commas.\n\n${USAGE}`);
    return 2;
  }

  let result;
  try {
    const token = (env.GITHUB_TOKEN || env.GH_TOKEN || '').trim();
    const github = createGitHub({ apiUrl: env.GITHUB_API_URL || 'https://api.github.com', token, repo });
    result = await checkRelease({ github, repo, tag, download: values.download, platforms, channels });
  } catch (error) {
    const reason = error instanceof CheckError ? error.message : `internal error (${error.name})`;
    result = { tag: tag ?? null, draft: false, feeds: [], findings: [{ level: 'unchecked', message: `${show(reason)}.` }] };
  }
  const verdict = verdictOf(result.findings);
  const report = { schemaVersion: 1, repository: repo, ...result, verdict, exitCode: EXIT[verdict], appliesIf: APPLIES_IF };
  process.stdout.write(values.json ? `${JSON.stringify(report, null, 2)}\n` : format(report));
  return report.exitCode;
}
