# Gemini App2API for Magpie — tookdes fork

This is the fork-specific Magpie distribution. Install the **`magpie` branch**, not the repository root on `main`: Magpie recognizes the root Pi manifest first and otherwise skips OpenCode hooks (including quota retrieval).

```sh
magpie plugin add 'github:tookdes/gemini-app2api#magpie'
```

Or paste that exact spec into Plugins → Add a plugin. Choose the new installed plugin's **Use for …** if another plugin already serves `gemini-app`. Do not delete or log out the original provider first; confirm the account and quota cards on the replacement. A Git branch install can be updated from Magpie's Installed page, independent of the upstream npm package. Keep using only the selected provider, not parallel duplicates of the same subscription.

## Choose the provider

| Provider | Sign-in | Routing and customization |
|---|---|---|
| `gemini-app` (Direct HTTP/2) | Google OAuth in Magpie | Magpie owns its accounts and per-account quota cards. Native direct plugin from the fork; prefix cache defaults off here and auto cleanup follows fork defaults. |
| `gemini-app2api-gateway` (tookdes Gateway) | Your running fork's URL and a gateway `gsk_…` **API key**, not a Google token and not an admin password | The gateway owns every upstream account and its strict ordering, Web Agent/Robin, Native Tasks, per-account chat privacy, API-key allowlist, caching and recovery. Manage these settings in its existing Admin UI. Magpie sees one gateway account per key, with scoped pool quota summaries. |

Gateway mode intentionally connects to your existing v1.25.0+ fork instance. It does not start a daemon, access the gateway's state files, import Google credentials or expose a port. For a local gateway use its loopback URL; for a remote one use HTTPS. You can enter the base with or without `/v1`. Requests are sent only to the saved origin and the gateway's supported API routes; redirects are refused and keys are never sent in query strings. The gateway mode relays Chat Completions, Responses, Anthropic Messages and Gemini REST (mapped to `/v1beta`), including streaming. It does not add a second internal account selector; don't add extra Magpie accounts pointing to the same pool solely to change its order.

## Quota display

Direct mode uses the existing OAuth quota hook (`GetUsageInfo`). Gateway mode reads the existing authenticated `/mcp` `gemini_quota` snapshot. This is intentionally read-only: no generation, no upstream quota refresh, no admin key and no cross-key account details. It shows per-tier averages as informational cards, not as an aggregate limit that could prematurely block the gateway. Refresh actual pool snapshots in the gateway Admin UI. When MCP is disabled or there are no snapshots, the card reports that quota is unavailable; no guessed token or reset figures are displayed.

## Security and privacy

The direct package contains only the traced runtime dependency closure plus this connector. It does not package the CLI file tools, the Pi plugin entry or the full web gateway service. The separate Pi OAuth helper is shared code, not an independent plugin. No credentials are requested by the install itself. Sign-in can send prompts and code to Google and does not guarantee zero retention; review the direct provider's privacy notice. A restricted gateway API key is respected end-to-end. Read-only native quota data and the gateway's quota snapshot come from different sources and may have different refresh times.

## Build from the source branch

```sh
node scripts/build-magpie-package.mjs --out /tmp/tookdes-magpie
magpie plugin add /tmp/tookdes-magpie
node --test test/magpie-fork-plugin.test.mjs
```

The generated distribution has no Pi metadata and has both provider factories at `exports["./server"]`. It does not publish to npm. The source branch retains the original `main` gateway architecture and tests; the distribution branch contains only the necessary provider runtime.

When the source changes on the fork main branch, the dedicated `magpie-publish.yml` workflow verifies the provider and key-scope tests, builds only the curated package, then fast-forwards the `magpie` distribution branch. Nothing is published to npm/GHCR and the gateway is not deployed. The package manifest records `tookdesSourceRevision`.
