---
name: connect-service
description: Connect an external service through an MCP server without storing secrets in files.
---
# Connect a service

## Inputs

- The service, what the task needs from it (read only, or actions too) and the account the user wants to use.

## Procedure

1. **Look:** check the configured MCP servers and their tools first; an existing connection may already cover the need. Read the project configuration (`phins.json`, `phins.jsonc` or `.phins/phins.json`).
2. Prefer an official or well-maintained MCP server for the service. Explain to the user what it can access.
3. Propose the configuration under `mcp.servers.<name>`:
   - local stdio server: `{ "type": "local", "command": ["<executable>", "<args>"], "environment": { ... } }`;
   - remote server: `{ "type": "remote", "url": "https://...", "headers": { ... } }`, with `oauth` when the server supports it.
   Reference credentials through environment variables the user sets; never write a secret value into a file.
4. Ask the user to review and apply the configuration and to provide the credentials themselves, then restart the agent so the new configuration loads.
5. Restrict access with permission rules so the agent can use only the MCP tools the task needs.
6. **Check:** call one read-only tool of the server and confirm the result is what the task needs.

## Done means

- [ ] The server is configured without any secret value in files.
- [ ] A read-only call succeeded.
- [ ] Permissions allow only the tools the task needs.

## Guard

- alone: read configuration, draft configuration snippets, call read-only MCP tools that are already permitted.
- asks first: adding or changing MCP configuration, installing a server, calling tools that change data in the external system.
- never: ask the user to paste secrets into the chat, store secrets in files, broaden permissions to finish a task.
