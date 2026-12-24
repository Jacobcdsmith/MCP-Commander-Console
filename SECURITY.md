# Security

## Scope and threat model

MCP Commander Console is an MCP server (stdio + HTTP) with a dashboard,
exposing dev/system tools to an LLM client. Any tool that can run commands,
touch the filesystem, or reach the network on the host is privileged by
design: whoever can call the tools effectively has the server process's
permissions. The security boundary is therefore **who can reach the server
and which tools they can invoke**, not the model in the loop.

Command execution: user-input tools run binaries with argument arrays
(`execFileSync`, no shell) or read files directly, so argument values cannot
break out into shell command syntax (PR #10, merged 2026-12-23, with
regression tests in `test/command-injection.test.js`). Remaining shell
strings in `server.js` are fixed, hard-coded commands only. There is no
path confinement (allowed-root pinning) yet — a caller who can invoke the
file tools can reach any path the server process can, which is why the
reachability boundary above matters.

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
