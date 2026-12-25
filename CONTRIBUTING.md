# Contributing to Pondping Relay

Thanks for your interest in Pondping Relay. Bug reports, fixes and improvements are
welcome.

## Bugs and ideas

Open an issue at
[github.com/pickysysadmin/Pondping-Relay/issues](https://github.com/pickysysadmin/Pondping-Relay/issues).
The bug report form asks for your ntfy server version and what you saw. If you'd rather
not use GitHub, email `eric@pickysysadmin.ca` with the same details.

For problems with the Pondping app itself, rather than with push delivery, see the app's
[support page](https://pondping.pickysysadmin.ca/support/).

## Pull requests

Pull requests are welcome on GitHub. For anything bigger than a small fix, please open an
issue first so we can agree on the approach before you put time into it.

The GitHub repository is a mirror. Accepted changes are merged into the main repository
and then pushed back to GitHub, which marks the pull request as merged. Your commits
keep your name.

Two rules shape every change (see [CLAUDE.md](CLAUDE.md) and
[docs/decisions.md](docs/decisions.md) for the detail):

- **The relay is content-blind.** It must never receive, store or log anything beyond
  what [docs/API.md](docs/API.md) and [docs/PRIVACY.md](docs/PRIVACY.md) describe, and
  never IP addresses.
- **Cloudflare is the host, not a dependency.** Core logic in `src/core/` uses only
  web-standard APIs, and reaches Cloudflare services only through the interfaces in
  `src/core/ports.ts`.

Before sending a pull request, run `npm test` and `npm run typecheck`. Both must pass.

Security problems are the exception: please report them privately, as described in
[SECURITY.md](SECURITY.md), and don't open a public issue.

## Licensing of contributions

Pondping Relay is licensed under the GNU General Public License, version 3 or (at your
option) any later version (see [LICENSE](LICENSE)).

By submitting a contribution to this project (a pull request, patch, or any other code,
documentation or assets), you agree that:

1. Your contribution is licensed under the GNU General Public License, version 3 or (at
   your option) any later version, the same as the rest of Pondping Relay.
2. You have the right to submit the contribution under these terms. If it includes work
   by anyone else, that work is under a license compatible with GPL version 3, and
   you've said where it came from.

You keep the copyright in your contribution.

## Name

The GPL covers the source code. It doesn't give permission to use the Pondping name or
logo. If you run a fork as a public service, please give it a different name so nobody
mistakes it for the official relay.
