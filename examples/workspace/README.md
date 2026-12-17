# Script folder example

This example installs one userscript, **Workspace greeting**, for `https://example.com/*`. It combines
JavaScript imports, top-level `await`, a classic local `@require` and a CSS `@resource`.

Copy **both `Greeting` and `core`** into your ScriptMCP scripts root, preserving this layout:

```text
~/.scriptmcp/scripts/
  Greeting/
    main.js
    message.js
  core/
    dom.js
    legacy.js
    theme.css
```

On Windows the default root is `%USERPROFILE%\.scriptmcp\scripts`. If those folders already contain your files, merge only
the example's missing files or choose new names and update the references in `Greeting/main.js`.

Keep the local ScriptMCP host running and Chrome's userscript execution enabled. The watcher installs
`Greeting/main.js` automatically because it has a userscript header. The other files have no such header
and are dependencies, not independent installed scripts. Open or reload `https://example.com/` to see a
dismissible notice at the lower right. The example makes no privileged network request.

| File/reference | Purpose |
|---|---|
| `Greeting/main.js` | Declares page scope and grants; imports helpers, applies CSS and appends the notice. |
| `import … from './message.js'` | Loads the entry's sibling module and awaits its message. |
| `import … from '../core/dom.js'` | Reuses a module from the shared sibling folder. |
| `@require /core/legacy.js` | Runs classic JavaScript first, providing `workspaceLegacy.prefix`. |
| `@resource theme /core/theme.css` | Captures CSS text; the entry explicitly applies it with `GM_addStyle`. |

A leading `/` in these dependency references means the ScriptMCP scripts root. `core` has no special
status; any supported folder inside that root can hold shared code. Keep a userscript header only on
files you intend to install as entries. Relative references are resolved from their declaring file, so
moving an entry to another folder can change what it imports.

Edit `Greeting/message.js` or `core/theme.css`, wait for the watcher to refresh the dependent entry, then
reload the page. Missing or invalid dependencies disable future injection and appear in file diagnostics;
repairing them restores the prior enabled preference. Existing page effects require a reload to clear.

To remove the example, delete `Greeting/main.js` or move its installed record to Trash. Headerless
helpers can remain without executing independently. Remove the example's other files only when you
are no longer using them from another entry.

See the [workspace rules and limits](../../README.md#script-folders-and-shared-code) for supported imports,
resources, backups and path restrictions. Local Git archives include referenced helper/resource bytes,
but **Source history restore restores only the entry source against current shared files**.
