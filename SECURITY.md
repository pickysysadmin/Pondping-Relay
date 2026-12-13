# Security Policy

## Scope

This repository is a personal hobby project maintained by one person in their spare time.
It is provided as-is under the GPL, without warranty. That said, I take security reports
seriously and will do my best to address genuine vulnerabilities promptly.

This policy covers Pondping Relay, the push relay for the Pondping ntfy client: this
source code and the hosted relay at `pondping-relay.pickysysadmin.ca`. Problems in the
Pondping app itself go to the app's own repository.

## Reporting a Vulnerability

Please contact me privately so I have a chance to investigate and release a fix before
the issue is disclosed publicly. Please don't open a public issue for a security problem.

**GitHub:** use [Report a vulnerability](https://github.com/pickysysadmin/Pondping-Relay/security/advisories/new)
on the repository's Security tab. Only you and I can see the report, and we can discuss
it and agree on a fix there.

**Email:** `eric@pickysysadmin.ca`, if you'd rather not use GitHub.

I use [Proton Mail](https://proton.me), so if you also have a Proton Mail account,
your message will be end-to-end encrypted automatically. Otherwise, you can use my
PGP public key below to encrypt your report before sending if you'd like.

### PGP Public Key

Fingerprint: `7e939b9d996f2c55011f054d9e5623939b09aa50`

```
-----BEGIN PGP PUBLIC KEY BLOCK-----

xjMEZkkOiRYJKwYBBAHaRw8BAQdAU5FcJKQyiXiPxa8ha56xJYaxGFYKIJ7E
vhf9ZWFSgzrNLWVyaWNAcGlja3lzeXNhZG1pbi5jYSA8ZXJpY0BwaWNreXN5
c2FkbWluLmNhPsKMBBAWCgA+BYJmSQ6JBAsJBwgJkJ5WI5ObCapQAxUICgQW
AAIBAhkBApsDAh4BFiEEfpObnZlvLFUBHwVNnlYjk5sJqlAAACA3AP9rx5Ke
Dpj9FTB5iObHDJJwb+fcz4as7sdgZnSwfkrvzQEAp7a+mit1ieGOVcK8lsiE
K5BPBo37Quv6w7m4ChttjwbOOARmSQ6JEgorBgEEAZdVAQUBAQdAufcj3pDQ
AYZb+CxM5QxbHO142tcrV8fzyJ1fSphpKlIDAQgHwngEGBYKACoFgmZJDokJ
kJ5WI5ObCapQApsMFiEEfpObnZlvLFUBHwVNnlYjk5sJqlAAAKeVAPoCf5Bl
qSjqWWfflwT3odGatLAiNXPwdiBqSKccP/fjdQEAhoOe+sepRobB7JCQEY++
f0GoJfcdCrqX6j5xVw6QOAE=
=/oT/
-----END PGP PUBLIC KEY BLOCK-----
```

Please include in your report:
- A description of the vulnerability and its potential impact
- Steps to reproduce or a proof-of-concept (if possible)
- The commit or date you tested against, and your ntfy server version if it's involved
- Any suggested mitigations you have in mind

I will acknowledge your report within **7 days**, though as a solo developer
with a day job, a faster reply is not always possible. I'll keep you updated as I work
through the issue.

## What to Expect

- I'll confirm whether I can reproduce the issue and consider it a valid vulnerability.
- I'll work on a fix in a private branch and release it as soon as I reasonably can.
  A fix to the hosted relay is live as soon as it's deployed; nothing needs updating on
  your side.
- I'm happy to credit you in the release notes / changelog if you'd like — just let me
  know your preferred name or handle.
- I follow a **90-day disclosure timeline**: if a fix isn't ready within 90 days, I'll
  let you know and we can agree on next steps together.

## Out of Scope

Given the nature of this project, the following are generally not considered
in-scope vulnerabilities:

- Vulnerabilities in dependencies — please report those upstream. That includes
  [ntfy](https://github.com/binwiederhier/ntfy), Cloudflare Workers and Apple's APNs
- Volumetric denial of service against the hosted relay (see the accepted risks below)
- Theoretical vulnerabilities with no practical attack vector
- Issues in older, unsupported versions (check the latest release / `main` branch)

## Supported Versions

I only maintain the latest version. If you're running an older version,
please update before reporting.

## Public Disclosure

I follow a coordinated disclosure approach. Once a fix is released, I'm happy for you to
publish your own write-up. Please give me at least 30 days after the fix is
out before doing so.

---

## Known Limitations / Accepted Risks

The following are known security trade-offs that have been evaluated and accepted for this
project. [THREAT-MODEL.md](THREAT-MODEL.md) lists them all, with the reasoning for each.

- **Anyone who knows a topic hash can trigger pushes to its devices:** the relay doesn't
  authenticate the ntfy server yet, so a caller who knows a hash can make its devices
  show a "New message" alert, up to a per-IP rate limit. The alert carries no content, and
  the app fetches the real message from your ntfy server. A random topic name makes the
  hash infeasible to guess. Authenticating the upstream server is planned.

- **Replaying a poll re-alerts the devices:** the relay doesn't de-duplicate poll IDs,
  matching ntfy's own behaviour.

- **Cloudflare and Apple see metadata:** they see topic hashes, timing and device tokens,
  never message content. [docs/PRIVACY.md](docs/PRIVACY.md) describes exactly what the
  relay sees and stores.

- **Daily quotas can be spent by a flood:** the hosted relay runs on Cloudflare's free
  plan, so enough traffic can exhaust the daily request or database budget and stop
  pushes or new registrations until 00:00 UTC. Budgets keep registrations from starving
  push delivery, but a large enough flood can still take the relay down for the day.

- **The preview relay's test-push endpoint has no rate limit:** it is protected by a
  256-bit secret instead, and exists only on the preview deployment.

- **`/health` says whether an APNs key is configured:** judged low-sensitivity.

---

*This policy was last updated: 2026-12-13*
