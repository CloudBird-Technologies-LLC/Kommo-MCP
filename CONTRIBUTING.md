# Contributing

Thanks for your interest in improving Kommo MCP Server!

## Before you start

- For large changes (new tools, architecture changes), open an **issue** first to discuss it.
- Vulnerabilities are reported privately: see [SECURITY.md](SECURITY.md).

## Development environment

```powershell
npm install
npm run typecheck
npm test
npm run dev
```

The tests use a simulated Kommo (`tests/fakeKommo.ts`), so **you do not need a Kommo account** to contribute.

## Project rules

1. **Never include real data**: tokens, subdomains, lead IDs, phone numbers or client names. Not in code, tests or issues.
2. **Strict validation first.** Every tool that writes to Kommo must:
   - resolve names by exact match (`resolveOne`) and suggest on error;
   - respect the account policy;
   - accept `dry_run` and, where it applies, the `expected_pipeline` / `expected_stage` guards;
   - write to the audit log.
3. **Respect Kommo's rate limit.** Every request goes through `KommoClient`; never call `fetch` directly (the only exception is the attachment download, which has its own SSRF protections).
4. **Actionable error messages**, in English: they must tell the AI which values are valid.
5. **Tests** for every behavior change. If you discover a real Kommo API behavior, mirror it in `tests/fakeKommo.ts`.
6. **English everywhere**: code, comments, messages and docs.

## Pull requests

- One branch per change, with a descriptive title.
- `npm run typecheck` and `npm test` must pass (CI runs them).
- Update the README or `docs/` if you change tools, configuration or behavior.
