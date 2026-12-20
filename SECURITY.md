# Security

## Scope and threat model

MCP Commander Console is an MCP server (stdio + HTTP) with a dashboard,
exposing dev/system tools to an LLM client. Any tool that can run commands,
touch the filesystem, or reach the network on the host is privileged by
design: whoever can call the tools effectively has the server process's
permissions. The security boundary is therefore **who can reach the server
and which tools they can invoke**, not the model in the loop.

Known open item: PR #10 (`fix/command-injection`) removes shell execution
from user-input tools. Until that merges, treat the current `main` as
carrying a known command-injection weakness in those tools and do not expose
it beyond a trusted local client. This file will be updated when #10 lands.

## Running it safely

- Prefer stdio transport for local clients. If you use the HTTP interface,
  bind it to localhost or a network you control; do not put it on the public
  internet without your own authenticated, TLS-terminating proxy in front.
- Run it as a least-privilege user, in a directory/container whose blast
  radius you accept. The Docker/compose setup in this repo is one way to
  bound it.
- Keep API keys and tokens in environment variables (see `.env.example`),
  never in committed files, dashboard screenshots, or issues. Rotate any
  key that has been pasted into a chat or log.
- Review the tool list before connecting a new client. A client that can
  call every tool can do everything the server can do.

## Reporting a concern

Open a GitHub issue describing the affected tool/file and the behavior,
with a minimal reproduction that contains no real credentials, hostnames,
or personal data. If a public issue is the wrong place for the details,
open a minimal issue ("security report, details on request") and the
maintainer will arrange a private channel.

## Supported versions

This is a small project without a formal support matrix. Security fixes
land on `main`; run a current checkout.
