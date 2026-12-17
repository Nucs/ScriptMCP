# Write a userscript

Save this as `Page heading.js` in `~/.scriptmcp/scripts/`. Reload [example.com](https://example.com/) and check the heading.

```js
// ==UserScript==
// @name         Page heading
// @namespace    https://example.org/scripts
// @version      1.0.0
// @match        https://example.com/*
// @run-at       document-end
// @noframes
// @grant        none
// ==/UserScript==

const heading = document.querySelector('h1');
if (heading) heading.textContent = 'ScriptMCP is running';
```

The host watches the scripts folder and its subfolders. Each UTF-8 `.js` file with a complete userscript header is an entry. Give each script a unique name and namespace pair. Invalid entries produce diagnostics and can stop running until you repair them. Removing a managed entry moves it to Trash. Restore the original file to recover its identity.

## Matching and execution

- Use `@match` or `@include` for allowed pages. Exclusions with `@exclude-match` and `@exclude` take precedence. Use `@noframes` to restrict execution to the top page.
- Choose `document-start`, `document-body`, `document-end` or `document-idle` (default) with `@run-at`.
- With `@grant none`, the script shares the page's JavaScript environment. Privileged scripts run in a dedicated userscript world. Declare only the APIs you use.
- `unsafeWindow` bridges page objects into privileged scripts. Validate every argument from the page before invoking a privileged operation.

## Shared code and resources

Try the [multi-file greeting](../examples/workspace). Helpers have no userscript header. The host bundles static local JS and MJS imports, including top-level await. JSON imports become values. CSS, HTML and text imports become strings.

Use `./` or `../` relative to the referring file. A single leading `/` resolves from the script folder. Give explicit filenames and stay inside the folder. Symlinks, junctions, drive paths, bare packages and dynamic module loading are unsupported.

- `@require` runs classic JavaScript in header order before the entry.
- `@resource name path` records text or binary bytes for the script.
- Remote dependencies are fetched into snapshots. Pin a trusted file with a URL fragment such as `#sha256=<hex digest>`. Unchanged URLs can reuse their snapshots.

## Granted APIs

| Capability | Examples |
| --- | --- |
| Information and diagnostics | `GM.info`, `GM.log` |
| Stored values | `GM.getValue`, `GM.getValues`, `GM.listValues`, `GM.setValue`, `GM.setValues`, `GM.deleteValue`, `GM.deleteValues` |
| Change callbacks | `GM.addValueChangeListener`, `GM.removeValueChangeListener` |
| Network | `GM.xmlHttpRequest` with matching `@connect` rules |
| DOM and assets | `GM.addStyle`, `GM.addElement`, `GM.getResourceText`, `GM.getResourceUrl` |
| Popup commands | `GM.registerMenuCommand`, `GM.unregisterMenuCommand` |
| Tab management | `GM.openInTab`, `GM.getTab`, `GM.saveTab`, `GM.getTabs` |
| Unload the script's own background tab | `GM.discardTab` |
| Browser services | `GM.setClipboard`, `GM.download`, `GM.notification`, `GM.cookie` |

Legacy forms such as `GM_getValue`, `GM_setValue` and `GM_xmlhttpRequest` are also supported. Legacy reads use a local snapshot. Await modern writes when you need a persistence acknowledgment. Store JSON-compatible values.

## Recovery

When Git is available the host records saved sources, local dependencies and identity metadata in a separate bare repository under `~/.scriptmcp/history.git`. History stays local. Restoring source creates a new version. Values and unsaved drafts are outside source history. Keep a separate private backup of values and the complete workspace.
