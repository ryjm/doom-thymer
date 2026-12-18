# Doom Editing for Thymer

Vim motions, Emacs keys and Avy jumps for [Thymer Desktop](https://thymer.com/desktop) on Linux and macOS. No build step or Emacs installation required.

## Install once per workspace

Open **Settings → Plugins → Manage Plugins → Global Plugins**. If **Doom Editing** is already enabled, sign into the same workspace on the other computer. The plugin syncs with the workspace.

Otherwise, a workspace admin can install it for everyone:

- **From source:** choose **Add plugin → Create a plugin**. Paste [plugin.json](plugin.json) into **Configuration** and [plugin.js](plugin.js) into **Custom Code**. Leave **Custom CSS** empty. Choose **Preview**, then **Save**. To update, replace the code in that plugin.
- **From a public URL:** choose **Add plugin → Install from URL** and paste `https://github.com/ryjm/thymer-doom-editing`. Review the code before installing. Use **Check for updates** for later versions. Private repositories require the source method.

The optional [Linux keyboard profile](shortcuts.jsonc) changes app-wide shortcuts, including paste. Back up your shortcuts before applying it. Skip it on macOS.

## Try it

Click in a note and look for `NORMAL` in the status bar. Press `i` to type, `Esc` to stop typing, and `Ctrl+Z` to switch between Evil and Emacs editing. On a Mac, use Control for `Ctrl` and Option for `Alt`. Command shortcuts stay with Thymer.

| Keys | Action |
| --- | --- |
| `h j k l`, `w b e`, `gg`, `G` | Move by character, line, word, or document. `3j` moves down three lines. |
| `v`, `V`, `d`, `y`, `p`, `u`, `Ctrl+r` | Select text or lines, delete, copy, paste, undo, redo |
| `Ctrl+n/p`, `Ctrl+a/e`, `Alt+f/b` | Move by line, to line ends, or by word in Insert or Emacs mode |
| `Space n p` | Turn selected text on one line into a page |
| `Tab` or `za`, `zc`, `zo`, `zM`, `zR` | Toggle, close, open, close all, or open all folds |
| `Space w h`, `Space w l` | Move left or right between panels. Left at the edge enters the sidebar. |
| `j`, `k`, `Enter`, `Esc` in the sidebar | Browse without opening, open the highlighted entry, or return to the editor |

Pause after `Space`, `g s`, or `z` for the available keys. In Search, `Esc` moves from the query to the results. `/` returns to the query.

### Avy

Press `j` and `l` within 100 ms, in either order. Type a highlighted label to jump to that line. Use `jk` followed by a character, or `jw` followed by a word initial, to narrow the targets. Sidebar jumps select a row without opening it.

For sequential keys, type `g s s` and two characters, or `g s /` and a longer query. `Backspace` backs up one step. `Esc` cancels.

Quick chords work while typing, too. `jj` leaves Insert mode. If a letter pair triggers a command while you type, check `chordBindings` in [plugin.js](plugin.js).

## Compatibility and checks

The plugin uses Thymer's internal editor and sidebar APIs. If a desktop update breaks movement, turn off **Doom Editing** in **Global Plugins** and report the app version, OS, mode, and key sequence.

Run `node check.mjs` with Node.js 22+ and `curl` to validate the package and Linux profile. `--emacs` compares bindings with a running Doom server. `--hyprland FILE` checks a Hyprland Nix file instead of the live session.

To test a synced install, enable **Read & Write** for the workspace in [Thymer's MCP settings](https://thymer.com/docs/ai-agents-and-cli/connect-an-ai-agent-with-mcp). Connect in Tool Mode on the default port, close any dialogs, and keep Thymer visible. Supply your workspace and a writable collection:

```sh
node smoke.mjs "My workspace" "Notes"
```

The test checks the installed code against this checkout, runs keystrokes in a temporary preview, restores the original code and moves the test note to Trash. Don't type during the test. Disconnect MCP afterward if you enabled it only for this check.
