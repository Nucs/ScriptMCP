# Dashboard and settings

Choose **Open library** in the extension popup. Use **Ctrl+K** for commands or a script name. On small screens the menu button opens the navigation drawer.

## Find and edit a script

- Search **Scripts** by name, filename, site or URL. Filter the results and sort by name, last run, change date or retained runs. The switch changes whether a saved script is enabled. Pages that already ran the script may need a reload.
- Select a name to review its details. Open the editor to read the source, or use the pencil to edit directly. Source and stored values have separate save and conflict checks. Returning to the list keeps the current draft. The split view keeps the resizable script list next to the editor.
- **Source history** compares an earlier Git revision with the saved script. Restoring creates a new revision and leaves stored values alone. If Git is unavailable, download a copy of the draft before discarding changes.
- Select rows to apply a batch action. Check the result for any scripts that changed in the meantime. Undo uses the revision sent to Trash. Permanent deletion requires confirmation.

## Understand reports

**Activity** shows recent execution reports and logs for the current profile. Counts and the seven-day chart cover retained reports only. A missing report does not prove a script never ran. Check the report state, time and page when diagnosing a problem.

**Connections** shows host synchronization and current tab claims. Use the sync action for this profile after resolving permission or file errors. Turning off MCP access applies across profiles. Scripts and folder synchronization continue to work.

## Choose what to save

**General** and **Editor** store appearance, size, motion and wrapping preferences in the current browser profile. Resetting appearance leaves host permissions unchanged.

Use **Settings → Backups** to export a portable file or save a local snapshot. A profile retains the last eight snapshots. Both formats contain saved source and stored values. Save unsaved drafts separately. Back up shared files, local modules and assets from disk. Uninstalling the extension can remove local snapshots.

To recover, open a snapshot or import a file and compare changes. Start with an empty selection, check the source and value differences, then select the entries to restore. If the saved library has changed, review the current revisions again.

## Allow desktop input

On Windows x64, **Settings → Native input** controls the whole host. Native input starts off. With MCP access on, enable only the input devices you want. Keyboard and mouse are preselected. Touch requires its own switch. The policy check sends no input.

By default, open the extension popup on the requested page and approve each action within 25 seconds. Check the site and target. **Stop** cancels the pending or active request and disables native input across profiles. An action may already have changed the page by the time you stop it. Inspect the result before retrying. See the [interaction API](../API.md) for delivery and verification details.
