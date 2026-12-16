---
name: explore
description: Opens the interactive Windows file browser panel via open_explorer_browser for a local directory, WSL path, or recent Antigravity artifacts.
---

# /explore

Open the interactive `win-explorer` file browser panel for local folders, WSL paths, or Antigravity artifacts.

## Workflow

1. **Parse optional user target**:
   - If the user asks for `artifacts` or `产出` (for example, `/explore artifacts`), set `mode: "artifacts"` and omit `path`.
   - Otherwise, set `mode: "directory"` and set `path` to the user-specified Windows/WSL directory or file path (a file path opens its parent folder and highlights the file), defaulting to the active workspace root when omitted.
2. **Open the browser panel**:
   - Invoke the lazy MCP tool `open_explorer_browser` on server `win-explorer_explorer` via `call_mcp_tool`:
     - Directory mode: `call_mcp_tool({ ServerName: "win-explorer_explorer", ToolName: "open_explorer_browser", Arguments: { mode: "directory", path: "<targetPath>" } })`
     - Artifacts mode: `call_mcp_tool({ ServerName: "win-explorer_explorer", ToolName: "open_explorer_browser", Arguments: { mode: "artifacts" } })`
3. **Keep reply concise**:
   - Confirm the panel has opened for the requested target without dumping a redundant directory listing into chat.
