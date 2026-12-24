# Contributing

Thanks for looking. This is a small, single-maintainer project; small,
evidenced changes land fastest.

## Setup

- Node.js >= 18 (see `engines` in `package.json`).
- `npm install`, then `npm start` (`node server.js`); `npm run dev` for
  debug output.
- Copy `.env.example` to `.env` for local configuration. Never commit a
  real `.env` or any API key.

## Making a change

- One coherent change per pull request: what it does, why, and how you
  verified it.
- Run `npm test`, `npm run lint`, and `npm run format:check` before opening
  the PR (`npm run precommit` runs lint + format). `npm test` runs the
  command-injection regression tests; beyond that, say plainly in the PR
  what you ran by hand — which transport (stdio/HTTP), which tools you
  exercised, and the output you saw.
- Tool changes get extra scrutiny. Anything that executes commands, reads
  or writes files, or makes network calls from user/model input must not
  build shell strings from that input; use argument arrays / no-shell
  execution (see PR #10 for the pattern) and state the input-validation
  story in the PR description.
- Dashboard/UI changes: include a screenshot, with hostnames, keys, and
  personal data out of frame.
- Keep `package.json` metadata honest: if your change alters the tool
  count, transports, or requirements, update the description/README in the
  same PR.

## Reporting bugs

Open an issue with: Node version, OS, transport, exact command or client
action, what happened, what you expected, and the smallest redacted log
excerpt that shows it.

## License

ISC (see `LICENSE`). By contributing you agree your contribution is
licensed under the same terms.
