# Prompt: Verify an entry

Use before citing, or when an entry is stale (`research-vault verify --stale`).

1. Compute `last_verified` := the latest `verifications[].date` whose `result` is `confirmed` or `changed-trivially`; check `volatility`.
2. Decide if verification is needed (volatile → always; fast >90d; slow >365d; stable >1095d or specific cue).
3. Pick a method: `refetched-source`, `cross-referenced`, `existence-check` (weak), `human-spot-check`, `inferred-stable` (only stable + durable book/paper/talk), or `tool-probe` (preferred when a `meta/probe-manifests/<tool>.md` matches the entry's series/topics; follow `probe-tool.md` — same-version only). (`captured` is the creation-time seed only; `verify` rejects it.)
4. For `confirmed` or `changed-trivially`, update in place and bump `updated`. For `outdated`, mark the entry superseded. Add `--superseded-by <id>` once a replacement has been captured. For `inconclusive`, record the check without confirming it.
5. Fast path: `research-vault verify --id <id> --method <m> --result <r> --by-id <agent>`. Leave out `--by-id` only when a person made the check.
6. Offline: only `inferred-stable`, `human-spot-check`, and `tool-probe` are valid; prefix stale-dependent answers with `"unverified-offline"`.

Anti-patterns: re-reading an entry is NOT verification; never mutate the body on `outdated` (supersede); never store `last_verified`.
