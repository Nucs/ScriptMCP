# ScriptMCP

[![CI](https://github.com/Nucs/ScriptMCP/actions/workflows/ci.yml/badge.svg?branch=main)](https://github.com/Nucs/ScriptMCP/actions/workflows/ci.yml)
[![License: MIT](https://img.shields.io/badge/license-MIT-blue.svg)](LICENSE)
[![Chrome 138+](https://img.shields.io/badge/Chrome-138%2B-1967d2)](#chrome)
[![Firefox 153+](https://img.shields.io/badge/Firefox-153%2B-c64300)](#firefox)

**One folder of userscripts for Chrome and Firefox.** Edit a file in your IDE or in the browser, then run it in both. Connect Codex, Claude Code or another Model Context Protocol (MCP) client to inspect a page, try a fix and save a script.

[Quick start](#quick-start) · [Example script](examples/workspace) · [MCP tools](docs/tools.md) · [Permissions](PRIVACY.md) · [Contributing](CONTRIBUTING.md)

![ScriptMCP dashboard with nine example scripts in Chrome](docs/dashboard.png)

## What you can do

- **Work in plain JavaScript.** Keep scripts in folders, share modules, import CSS and use local resources. The host watches for changes.
- **Manage scripts from the [dashboard](docs/dashboard.md).** Search by name or URL, check reported runs, apply bulk changes and review backups. Use Ctrl+K to jump to a script or setting.
- **Review before changing a page.** Find scripts by site, inspect their grants, edit source or stored values, and restore earlier versions from local Git history.
- **Check what happened.** Inspect the active document, review execution records and verify a click or text change against the resulting page state.
- **Share the library across profiles.** Chrome and Firefox connect to the same host. Tab claims let multiple MCP sessions work without silently taking over each other's tabs.

## Quick start

Use **Windows**, **Node.js 22+**, npm and one of the browsers below. Install Git for source history. This is a source installation. The Windows host and Firefox native companion remain tied to your checkout.

```powershell
git clone https://github.com/Nucs/ScriptMCP.git
cd ScriptMCP
npm ci
npm run build
```

### Start the host

For a temporary Chrome trial, run `npm run host` and leave the terminal open. For a persistent setup or Firefox, run the following command instead.

```powershell
npm run install:host -- -NoRegister
```

This creates a per-user sign-in task, starts the host, adds the `scriptmcp` command to your user PATH and registers the Firefox native companion. `-NoRegister` leaves your MCP client configuration alone. See [setup and removal](docs/setup.md) for details.

> [!IMPORTANT]
> A new host enables MCP access by default. Trusted clients can read and change scripts and operate signed-in browser tabs. Review [permissions and data handling](PRIVACY.md) before using your everyday profile. Turn **MCP access** off in the popup to keep using scripts without agent control.

### Chrome

1. Go to `chrome://extensions`, turn on **Developer mode** and choose **Load unpacked**.
2. Select `dist/extension` in the checkout.
3. Open ScriptMCP's **Details** and turn on **Allow User Scripts**.

### Firefox

1. With the persistent host installed, open `about:debugging#/runtime/this-firefox`.
2. Choose **Load Temporary Add-on** and select `dist/firefox/manifest.json`.
3. Open ScriptMCP and choose **Enable user scripts**. Accept Firefox's permission prompt.

The Firefox development package is unsigned. Load it again after restarting Firefox.

### Try a script

Open the extension popup and choose **Open library**. Copy the `Greeting` and `core` folders from the [workspace example](examples/workspace) into `%USERPROFILE%\.scriptmcp\scripts`. Open or reload [example.com](https://example.com/) and look for a dismissible greeting in the lower right. Disable **Workspace greeting** and reload to verify the difference.

### Connect an MCP client

For automatic registration, run `npm run install:host` without the flag. This also updates the existing Codex configuration and the Claude Code user registration when available. Restart your client. For manual configuration use [these stdio settings](docs/setup.md#connect-manually).

Try asking your client to do this on the example page.

> Check the ScriptMCP connection. Find my example.com tab, report its browser and list the scripts that match it. Leave the page unchanged.

## Development

```powershell
npm test
npm run test:browser
```

[Contributing](CONTRIBUTING.md) covers both-browser tests, geckodriver and the desktop input boundary. [CI](.github/workflows/ci.yml) builds on Linux and Windows, checks both extensions and uploads a Chrome ZIP, an unsigned Firefox XPI and SHA-256 checksums. [Release procedure](RELEASE.md)

| Guide | Contents |
| --- | --- |
| [Dashboard and settings](docs/dashboard.md) | Editing, activity, recovery and native input |
| [Userscripts](docs/userscripts.md) | Metadata, grants, local imports and history |
| [MCP tool guide](docs/tools.md) | Common workflows and revision checks |
| [Browser API](API.md) | Parameters, results, input verification and errors |
| [Architecture](ARCHITECTURE.md) | Host, extension, storage and trust boundaries |
| [Security](SECURITY.md) | Private vulnerability reporting |

## License

[MIT](LICENSE). Both browser packages include notices for Acorn, CodeMirror and its dependencies, and GitHub Primer.
