# doom-thymer

Vim motions, Emacs keys and Avy jumps for [Thymer in desktop browsers](https://login.thymer.com/) and the [Linux and macOS apps](https://thymer.com/desktop). No build step or Emacs installation required.

<p align="center">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="media/perseid-dark.webp">
    <img src="media/perseid-light.webp" width="536" alt="Avy labels beside each line of a meteor-watching checklist after pressing j and l together.">
  </picture>
</p>

## Install once per workspace

Open **Settings → Plugins → Manage Plugins → Global Plugins**. If **doom-thymer** is already enabled, open the same workspace in your desktop browser or app. When Thymer switches to touch mode, it takes over editing. Switch back to desktop mode to start in `NORMAL`.

Otherwise, a workspace admin can install it for everyone:

- **From source:** choose **Add plugin → Create a plugin**. Paste [plugin.json](plugin.json) into **Configuration** and [plugin.js](plugin.js) into **Custom Code**. Leave **Custom CSS** empty. Choose **Preview**, then **Save**. To update, replace the code in that plugin.
- **From GitHub:** choose **Add plugin → Install from URL** and paste `https://github.com/ryjm/doom-thymer`. Review the code before installing. Use **Check for updates** for later versions.

The optional [Linux desktop profile](shortcuts.jsonc) changes app-wide shortcuts, including paste. Back up your shortcuts before applying it. Skip it in a browser or on macOS.

## Try it

Click in a note and look for `NORMAL` in the status bar. Press `i` to type, `Esc` to stop typing, and `Ctrl+Z` to switch between Evil and Emacs editing. On a Mac, use Control for `Ctrl` and Option for `Alt`. Command shortcuts stay with Thymer.

<p align="center">
  <img src="media/editing-modes.gif" width="536" alt="Press Alt+f twice to move forward two words in Insert mode. Esc returns to Normal mode, then w v e selects the word headlamp.">
</p>

| Keys | Action |
| --- | --- |
| `h j k l`, `w b e`, `gg`, `G` | Move by character, line, word, or document. `3j` moves down three lines. |
| `Enter` in Normal mode | Follow a page link in the current panel, open a web link, or move down on plain text |
| `Ctrl+o` in Normal mode | Go back to the previous page in the current panel |
| `v`, `V`, `d`, `y`, `p`, `u`, `Ctrl+r` | Select text or lines, delete, copy, paste, undo, redo |
| `Ctrl+n/p`, `Ctrl+a/e`, `Alt+f/b` | Move by line, to line ends, or by word in Insert or Emacs mode |
| `Space n p` | Turn selected text on one line into a page |
| `Tab` or `za`, `zc`, `zo`, `zM`, `zR` | Toggle, close, open, close all, or open all folds |
| `h` / `l` on a folded note block | Move between the preview’s edges. `Enter` or `zo` opens the block at its first line. |
| `Space w h`, `Space w l` | Move left or right between panels. Left at the edge enters the sidebar. |
| `j`, `k`, `Enter`, `Esc` in the sidebar | Browse without opening, open the highlighted entry, or return to the editor |
| `h` / `l`, `j` / `k` on page properties | Move between pills or rows. `k` above the top row reaches the title. `j` below the last row returns to the note. |

Browsers can reserve shortcuts before Thymer sees them. Use `Space w` instead of `Ctrl+w` for panels and the arrow keys if `Ctrl+n` opens a new window. If your keyboard reports `AltGraph`, the plugin leaves that keystroke to Thymer.

Pause after `Space`, `g s`, or `z` for the available keys. In Search, `Esc` moves from the query to the results. `/` returns to the query.

Read-only pages such as the changelog use the same shortcuts for navigation, selection, copying, folding and panel commands. Commands that would change the page stay disabled.

From the title, properties, or backlinks, `gg` and `G` jump to the first and last lines of the note. On a property or title, `i` starts editing. In Tasks, `j` and `k` move between rows in Normal mode instead of scheduling a task.

<details>
<summary>Pause after <code>z</code> to find the fold commands</summary>

<img src="media/folding.gif" width="536" alt="4j moves to Observation log. Pausing after z shows the fold commands. Pressing a hides the entries, and za brings them back.">

</details>

### Collections

Press `Esc` if the sidebar still has focus. Use `gt` and `gT` to switch views. Press `/` to filter and `Esc` to return to the results. `Space` previews a record. Follow it with `w` for panel commands, `;` for the command palette, or another `Space` for Jump To.

| Keys | Action |
| --- | --- |
| `j` / `k`, `3j`, `gg` / `G` | Move down or up, skip three rows, or jump to the first or last item |
| `h` / `l` | Move between table columns, board columns or gallery cards |
| `jl`, `jk`, `jw` | Jump to a visible record, or narrow by a character or word initial in its title |
| `o`, `i` | Open a record or edit a cell or card title |
| `Tab`, `za`, `zc` / `zo`, `zM` / `zR` | Toggle a list group, close or open it, or fold or unfold all groups. `j` and `k` also reach collapsed groups. |

<details>
<summary>Switch from a table to a board and jump to a card</summary>

<img src="media/collection-navigation.gif" width="640" alt="3j moves down three rows in the shot list. gt switches to the board, where j and l move between cards. The jl chord shows Avy labels, k selects First light, and gT returns to the table.">

</details>

In calendars, `h` and `l` move by day, `j` and `k` by week, and `Ctrl+d` and `Ctrl+u` by month. `t` returns to today. `o` opens the day's first record.

### Avy

Press `j` and `l` within 100 ms, in either order. Type a highlighted label to jump to that line. Use `jk` followed by a character, or `jw` followed by a word initial, to narrow the targets. Sidebar jumps select a row without opening it.

<details>
<summary>Jump to a task with <code>jl</code> and its label</summary>

<img src="media/avy-jump.gif" width="536" alt="After the jl chord, s narrows the labels to two tasks. A second s jumps to the last task. Another jl followed by aa returns to the first heading.">

</details>

For sequential keys, type `g s s` and two characters, or `g s /` and a longer query. `Backspace` backs up one step. `Esc` cancels.

Quick chords work while typing, too. `jj` leaves Insert mode. If a letter pair triggers a command while you type, check `chordBindings` in [plugin.js](plugin.js).

## Compatibility and checks

The plugin checks Thymer’s editor when a page opens. If the status bar says **Doom off: incompatible editor**, native typing stays available. Check for a plugin update. If the warning persists, report its tooltip, your OS and the key sequence.

Run `node check.mjs` with Node.js 22+ and `curl` to validate the package and Linux profile. `--emacs` compares bindings with a running Doom server. `--hyprland FILE` checks a Hyprland Nix file instead of the live session.

To test in a browser, click the first line of a note with several lines. Press `j` to move down without typing, then `jl` together to show jump labels. Press `Esc` to cancel.

To test the desktop app, enable **Read & Write** for the workspace in [Thymer's MCP settings](https://thymer.com/docs/ai-agents-and-cli/connect-an-ai-agent-with-mcp). Connect in Tool Mode on the default port, close any dialogs, and keep Thymer visible. Supply your workspace and a writable collection:

```sh
node smoke.mjs "My workspace" "Notes"
```

The test checks the installed code against this checkout, runs keystrokes in a temporary preview, follows a link between two test notes, restores the original code and moves both notes to Trash. Don't type during the test. Disconnect MCP afterward if you enabled it only for this check.
