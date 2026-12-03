# Security policy

## Reporting a vulnerability

**Do not open a public issue** to report a vulnerability.

Use GitHub's private reporting: the repository's **Security → Report a vulnerability** tab. Include:

- A description of the problem and its impact.
- Steps to reproduce it (no real client data or tokens).
- The affected version or commit.

We answer within 7 days and let you know when the fix is published.

## Supported versions

| Version | Supported |
|---|---|
| Latest `main` | ✅ |
| Older versions | ❌ |

## Scope

We are especially interested in:

- Bypassing authentication (Kommo credentials, access keys, OAuth tokens, API keys) or toolsets.
- Using one connection's Kommo credentials or cached data from another connection.
- Escaping a lead-bound session (reading or changing other leads).
- Bypassing the account policy (fields, pipelines, bots or agents that are not allowed).
- Mixing messages between leads in the template queue.
- Fetching internal resources through attachment URLs (SSRF).
- Leaking Kommo tokens, keys or client data in logs, errors or responses.

Out of scope: issues that need access to the server or to `tenants.json` / `.env`, and missing limits when the operator disables them.

## Good practices for operators

- Never commit `.env`, `tenants.json`, `data/` or n8n flows with tokens (they are already in `.gitignore`).
- Expose the server over HTTPS only, with `TRUST_PROXY` set when it runs behind a proxy.
- Give each integration a key with the minimum toolsets it needs.
- If a Kommo token or a key leaks, revoke it and issue a new one right away.

More details in the README's [Security section](README.md#security).
