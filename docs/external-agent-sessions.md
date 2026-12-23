# External agent sessions on a shared Auditaria host

Start Auditaria in the folder you want as the default for new agents. In
PowerShell you can use the following command for a dedicated local host.

```powershell
Set-Location C:\dummy
auditaria --expose-mcp --trust-folder --no-web --mcp-port 19751
```

Use `--trust-folder` only in a directory whose contents you trust. It accepts
the launch folder for this run without saving a trust rule. Explicit denials
from your environment, IDE or saved folder rules still apply. Other projects and
the provider CLIs keep their own trust checks. Omit `--no-web` if you use the
web interface.

The listener binds to loopback. Local clients share access to the tools and
session list without per-client authentication. Use it only on a trusted
machine. Work sessions can run commands and change files with the host user's
permissions. A workspace selects a directory and does not sandbox a client.

## Connect without a bridge process per client

Use one connection per client. Replace any existing `auditaria-tools` entry. The
existing stdio bridge still works. Switching to Streamable HTTP lets multiple
clients use the same Auditaria process. Use the port Auditaria reports at
startup.

For Codex, add an entry to `config.toml`. The longer timeout accommodates
blocking `send` calls.

```toml
[mcp_servers.auditaria-tools]
url = "http://127.0.0.1:19751/mcp"
tool_timeout_sec = 3600
```

For Claude Code, merge this entry into your MCP configuration.

```json
{
  "mcpServers": {
    "auditaria-tools": {
      "type": "http",
      "url": "http://127.0.0.1:19751/mcp"
    }
  }
}
```

## Choose a project, model and effort

Call `external_agent_session` with the following arguments to start a session.

```json
{
  "action": "create",
  "provider": "codex",
  "workspace": "C:/projects/report",
  "model": "gpt-6.3-astra",
  "effort": "persistent",
  "description": "Check payroll totals against the ledger",
  "session_id": "review"
}
```

- The tool description shows the default workspace. Use an existing directory on
  the host. Relative paths resolve against the default. Nested agents inherit
  the parent project. A session keeps its workspace until killed.
- The CLI starts there so it can load the project's `AGENTS.md` or `CLAUDE.md`.
  Agents in another project use that project's artifact storage. Those artifacts
  have no link in the host's web viewer. Host services such as the knowledge
  index still use the launch project.
- The model menu and tool use the local Codex model catalog. Check the tool
  schema for the available models and their effort levels. `xhigh` means extra
  high. Omit `effort` or use `""` to keep the CLI default. You can also set
  effort on `resume`.

Each line below is a separate tool call.

```jsonl
{"action":"send","session_id":"review","message":"Review the latest changes."}
{"action":"get","session_id":"review"}
{"action":"list"}
{"action":"describe","session_id":"review","description":"Payroll review, waiting for May ledger"}
{"action":"create","provider":"claude","workspace":"C:/projects/report","effort":"high","description":"Review report citations"}
```

## Recover the roster after restarting Auditaria or the computer

Start the host again from the same launch folder, even if individual agents
worked in other directories. Call `list` to see live and saved agents, ordered
by last activity. Use the original local ID to continue. Listing, inspecting and
editing descriptions leave saved agents offline.

```jsonl
{"action":"list","mine":true}
{"action":"list","query":"payroll","workspace":"C:/projects/report","limit":10}
{"action":"get","session_id":"review"}
{"action":"send","session_id":"review","message":"Check which months are complete before continuing."}
```

- `send` reopens a saved agent on demand. You can also use
  `{"action":"resume","session_id":"review"}` to prepare it without sending
  anything. An agent that never received a message starts its first chat.
  Auditaria restores the workspace, model, effort, mode, delegation setting and
  custom instructions. Keep the original workspace and provider history
  available.
- An interrupted turn may have made changes. Inspect them before retrying.
  Auditaria never resends the interrupted message. Recovery needs a native ID
  from a resumable CLI. If none was captured or the provider cannot resume
  history, the entry stays visible with `cannot resume`. Try `discover` for
  Claude Code and Codex, including chats from before this feature was installed.
- `mine` matches the creating chat's provider and native ID, when available. It
  is a convenience filter on the shared host. If the caller ID changed or is
  unavailable, omit `mine`. Search with `query` across descriptions, local and
  native IDs, owner IDs and workspace paths. You can also filter by `provider`.
- Set a short `description` (up to 160 characters) on create or native resume.
  Use `describe` to change it as the task evolves. It is a label only.
- The roster is stored under `external-agents` in the user's Auditaria runtime
  directory, usually `~/.auditaria`. Descriptions and custom `system_context`
  are stored in plain text. Keep secrets out of both. Prompts and output
  previews stay in memory. The provider manages its own chat history.
- When finished, use `{"action":"kill","session_id":"review"}` to remove the
  live or saved entry. The provider's own transcript remains available according
  to its retention settings.

## Find and resume a chat

- `{"action":"current"}` asks for the calling chat's native ID. MCP clients must
  supply a Codex thread ID or Claude Code session ID in the call metadata. If
  unavailable, use `discover` to search stored chats.
- For a managed agent, `get` and `list` show `native_session_id` once the CLI
  provides it, usually after the first `send`. Use the local `session_id` for
  subsequent `send`, `get` and `kill` calls.
- Use the same provider and workspace to resume a stored chat. Replace the
  placeholder with the native ID returned by the tool.

```jsonl
{"action":"discover","provider":"codex","workspace":"C:/projects/report","query":"latest changes"}
{"action":"resume","provider":"codex","workspace":"C:/projects/report","native_session_id":"<native ID>","session_id":"review-again"}
```

## Free idle resources

Use `kill` when a session is finished. To release idle Claude Code terminals
while keeping their resumable sessions, set
`$env:AUDITARIA_AGENT_IDLE_MS = '300000'` before starting Auditaria for a
five-minute timeout. This is off by default because closing a terminal can
interrupt background jobs. Release requires a saved transcript and skips active
turns and pending dialogs. The next message resumes the chat.
