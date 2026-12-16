---
name: changes
description: Renders an interactive Git changes file card via show_files_inline for the active workspace or a specified Git commit range without bloating conversation context.
---

# /changes

Display Git repository changes directly in an interactive `win-explorer` file card.

## Workflow

1. **Resolve target repository and optional range**:
   - Use the active workspace root as `git` by default, or use the repository path explicitly specified by the user.
   - If the user provides an optional comparison base or range (such as `HEAD~3`, `HEAD~1`, `main`, or `main...HEAD`), pass it as `gitBase`; otherwise omit `gitBase` to inspect the current working tree.
2. **Summarize and render in the same turn**:
   - Output a brief 1-line summary (for example, the repository and working tree or comparison base) before calling the tool — never invoke `show_files_inline` with an empty response body.
   - Call `show_files_inline` with `{ "git": "<repoRoot>" }` (adding `"gitBase": "<base>"` when specified).
3. **Close concisely**:
   - Once the card renders, close with one brief line (for example, `改动见上方卡片。`) — do not return an empty reply (which triggers a host retry error) and do not repeat the file list below the card.
