# Contributing to ScriptMCP

Start with a reproducible issue, a small fix or an improvement to the setup guide. For a large change, describe the use case in an issue first. Please follow the [code of conduct](CODE_OF_CONDUCT.md). Report security issues [privately](SECURITY.md).

## Local checks

Use Node.js 22 or newer and Git. Windows is the reference environment for the host installer, native messaging and browser suites.

```powershell
npm ci
npm run build
npm test
```

The build produces `dist/extension/`, `dist/firefox/` and both archives. With Python 3 available, run `python scripts/check-packages.py` to check the packaged files and write `dist/SHA256SUMS`. The full tests include Windows-specific behavior. Linux CI checks the build and packaging.

If Windows sets `TEMP` to a short path such as `USERNA~1`, the workspace checks can reject the alias. Resolve the temp path for the current PowerShell session and rerun the tests.

```powershell
$env:TEMP = node -p "require('node:fs').realpathSync.native(require('node:os').tmpdir())"
$env:TMP = $env:TEMP
npm test
```

## Browser checks

Use installed Chrome and Firefox on Windows. For Firefox, download [geckodriver 0.37.1](https://github.com/mozilla/geckodriver/releases/tag/v0.37.1), verify the archive against the digest in [CI](.github/workflows/ci.yml), extract it and set `GECKODRIVER_PATH` to the absolute executable path. Override `CHROME_PATH` and `FIREFOX_PATH` for nonstandard browser paths.

| Command | What it checks |
| --- | --- |
| `npm run test:browser` | Chrome editing, script execution, storage and import/export |
| `npm run test:primer-browser` | Desktop, narrow and short layouts, bundled UI assets and popup |
| `npm run test:workspace-browser` | Default dashboard, edits, local preferences, recovery, native controls and narrow windows in Chrome and Firefox |
| `npm run test:dashboard-browser` | Dashboard search, settings, errors and recovery in both browsers |
| `npm run test:agent-ux` | Focus, input acceptance, blocked clicks, snapshots, session identity and popup version in both browsers |
| `npm run test:interaction-browser` | Page actions and postconditions in both browsers |

Run the suites after building. They start disposable profiles and loopback hosts. Firefox tests temporarily register a unique per-user native messaging host. Reports and screenshots in `.test-output/` can contain private paths or data. Keep them local and share only reviewed extracts.

The default interaction suite runs headless. Full desktop tests send real keyboard, mouse, wheel and touch input. Set `SCRIPTMCP_INPUT_DESKTOP=disposable` only inside an isolated Windows test desktop with no other work open. Leave it unset on a shared workstation.

## Sending a pull request

1. Branch from `main`. Preserve the existing ESM style and keep changes focused.
2. Add a regression test or a safe example. Use test domains or a local fixture and avoid accounts or network services.
3. Run the relevant checks. Include commands, results, browser versions and sanitized screenshots for UI changes.
4. Call out any changes to permissions, data handling, compatibility or migrations. Update the matching guide.
5. Leave generated packages, credentials and deployment directories out of Git. Keep dependencies pinned and commit lockfile changes. The build checks Primer versions against the lockfile and the installed MIT packages.

The host installer, Chrome staging and Firefox signing scripts have effects outside the build directory. Ordinary contributions need none of them. See [Release procedure](RELEASE.md).
