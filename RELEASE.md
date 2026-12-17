# Release procedure

## Test a build

Open [CI](https://github.com/Nucs/ScriptMCP/actions/workflows/ci.yml), select a passing run for the intended commit and download **scriptmcp-extensions**. Extract the artifact and verify `SHA256SUMS` using `sha256sum --check SHA256SUMS` or compare the digests with PowerShell's `Get-FileHash`.

| File | Use |
| --- | --- |
| `scriptmcp-extension.zip` | Extract and load the directory as an unpacked Chrome extension. |
| `scriptmcp-firefox.xpi` | Temporary Firefox development build. It is unsigned. |
| `SHA256SUMS` | SHA-256 of both archives. |

The Node host lives in the source checkout. Use the same commit as the browser build.

## Prepare a version

1. Review user-visible changes, permission changes, privacy disclosures, migrations and bundled notices. Label merged PRs to drive [generated release notes](.github/release.yml).
2. Set the same version in `package.json`, `package-lock.json` and `extension/manifest.json`. Search for related version constants, update them and run the [full checks](CONTRIBUTING.md).
3. Verify manual installation in clean Chrome and Firefox profiles and upgrade from the previous release. Verify stored values, source history and profile synchronization. For native input changes, include a disposable desktop run.
4. After merging, tag the reviewed commit with `v` followed by the exact package version and push that tag. CI validates both archives and checks the tag against the package version.
5. When all jobs pass, CI downloads those same files, checks their digests and creates a **draft** GitHub release. Review the generated notes and artifacts before publishing. A failed run requires diagnosis before another attempt.

## Distribution boundaries

No browser store credentials are needed in Actions. The workflow never submits to a store or signs the Firefox package. Firefox signing is a separate maintainer operation through Mozilla. Keep credentials outside the checkout. Local `npm run release` stages a Chrome development directory and synchronizes workspace instructions. It does not create a tag or GitHub release.
