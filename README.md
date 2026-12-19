# latest-yml-check

For Electron apps that use electron-updater and update from GitHub releases.

electron-updater reads a small feed file from your release: `latest.yml`, `latest-mac.yml` or `latest-linux*.yml`. The feed names the installer files and their sha512 hashes. If it does not match the files in the release, the update fails for installed apps, and your build still looks green.

A common cause is an app name with a space. electron-builder writes `My-App-Setup-1.2.0.exe` in the feed, but a file uploaded as `My App Setup 1.2.0.exe` is stored by GitHub as `My.App.Setup.1.2.0.exe`.

This tool reads the published release and tells you:

```text
latest-yml-check example/my-app v1.2.0

BROKEN latest.yml (Windows): My-App-Setup-1.2.0.exe is not in release v1.2.0.
  Cause: the release has My.App.Setup.1.2.0.exe. The app name probably has a space: electron-builder writes a dash in the feed, GitHub stores a dot.
  Fix: rename the release file to My-App-Setup-1.2.0.exe. To prevent it, set "artifactName" in electron-builder to a name without spaces.
ok latest-mac.yml (macOS): 2 with matching name and size, hash not compared (use --download)

Result: broken, electron-updater would fail on this release (exit 1). This only applies if the app updates from this GitHub release with electron-updater and does not change the file names itself.
```

## Run it

Use Node.js 22 or newer. Install the package directly from the [GitHub release](https://github.com/peakoshi/latest-yml-check/releases/tag/v0.1.1).

```sh
npm install --global https://github.com/peakoshi/latest-yml-check/releases/download/v0.1.1/peakoshi-latest-yml-check-0.1.1.tgz
latest-yml-check owner/repo
```

To run from a checkout:

```sh
git clone https://github.com/peakoshi/latest-yml-check.git
cd latest-yml-check
npm ci --ignore-scripts
node bin/latest-yml-check.js owner/repo
```

```text
latest-yml-check <owner/repo> [--tag <tag>] [--platform <list>] [--channel <list>] [--download] [--json]
```

- `--tag` picks one release. The default is the latest one. You can repeat `--platform` and `--channel` to combine lists.
- `--platform win,mac` only checks those systems. Each needs a feed on a default channel or a channel you name. If your only Windows feed is `stable.yml`, use `--platform win --channel stable`.
- `--channel stable` names a channel your app sets itself. By default only `latest`, `alpha`, `beta` and the channel of a prerelease tag can fail the check. Problems in other feeds are warnings, because no app reads them unless it sets that channel.
- `--download` downloads and hashes every file an updater would fetch. Without it, a file is only downloaded when its size differs from the feed or the feed gives no size.
- `--json` prints the result as JSON.

If a release uses a version tag such as `v1.3.0` and the feed still says `1.2.0`, the tool warns even when every file matches. Installed apps use the feed version to decide whether to update. The comparison ignores build metadata and uses the tag named in the feed when it points to a different release.

`GITHUB_TOKEN` or `GH_TOKEN` is used if set. It is only sent to the GitHub API, not to the storage host that serves the files. `GITHUB_API_URL` changes the API address for GitHub Enterprise.

## GitHub Actions

Run it after the files are uploaded:

```yaml
- uses: actions/checkout@d23441a48e516b6c34aea4fa41551a30e30af803 # v6
  with:
    repository: peakoshi/latest-yml-check
    ref: v0.1.1
    path: latest-yml-check
    persist-credentials: false
- uses: actions/setup-node@249970729cb0ef3589644e2896645e5dc5ba9c38 # v6
  with:
    node-version: 24
- run: npm ci --ignore-scripts
  working-directory: latest-yml-check
- run: node latest-yml-check/bin/latest-yml-check.js "$GITHUB_REPOSITORY" --tag "$GITHUB_REF_NAME" --download
  env:
    GITHUB_TOKEN: ${{ github.token }}
```

To check a draft before you publish it, give the job `permissions: contents: write`. GitHub only shows drafts to tokens with write access.

## Exit codes

| Code | Meaning |
| --- | --- |
| 0 | No problem found, or warnings only |
| 1 | Broken: an updater would fail |
| 2 | Could not check: no release, no feed, a feed in another format, network error, rate limit, or a file outside the release |

A missing installer, a mismatched hash, or an unreadable update feed can break an update. A web installer package with no hash gets a warning because the updater skips that check.

If a macOS feed lists no zip, you get a warning unless you request `--platform mac`. If the feed lists a zip that the updater needs and the release lacks that file, the check fails. Problems in a custom channel remain warnings until you request that channel.

A wrong size with the right hash gets a warning. Correct it on macOS because the updater passes that size on when it installs the zip. We have not tested what a Mac does with a wrong one.

A missing or different file that no updater fetches, such as a dmg, is a warning.

## JSON

```json
{
  "schemaVersion": 1,
  "repository": "example/my-app",
  "tag": "v1.2.0",
  "draft": false,
  "feeds": [
    {
      "name": "latest.yml",
      "affects": "Windows",
      "filesFrom": "v1.2.0",
      "status": "broken",
      "files": [
        { "name": "My-App.exe", "usedBy": ["x64", "ia32", "arm64"], "present": false, "size": "not-checked", "hash": "not-checked" }
      ]
    }
  ],
  "findings": [
    { "level": "broken", "feed": "latest.yml", "affects": "Windows", "message": "...", "file": "My-App.exe", "cause": "...", "fix": "..." }
  ],
  "verdict": "broken",
  "exitCode": 1,
  "appliesIf": "..."
}
```

- `verdict` and `status`: `ok`, `warning`, `broken` or `unchecked`.
- `level`: `broken`, `unchecked`, `warning` or `note`. A note never changes the verdict. `feed`, `affects`, `file`, `cause` and `fix` are left out when they do not apply.
- `present`: `true`, `false` or `null` (not checked). `size`: `match`, `different` or `not-checked`. `hash`: `match`, `mismatch` or `not-checked`.

Bad arguments print a usage text to stderr and exit 2, also with `--json`.

## What it does not check

- Whether your app updates from this release at all, or changes the names in the feed before it downloads. It cannot see your app's code or settings.
- A feed you forgot to upload. It only checks the feeds that are there and lists them.
- Hashes of files whose size matches, unless you use `--download`.
- Files at absolute URLs. These are reported as not checked.
- Code signing, `.blockmap` files, staged rollouts and minimum system versions.
- The update itself. Nothing is installed or run.

Updating a deb, rpm or pacman install needs an electron-updater version that supports it. If yours does not, a problem with those files does not affect you.

## License

MIT. Not affiliated with Electron, electron-builder or electron-updater.
