# Verified Publication: `@zhivex-ai/harness@1.8.2` and `@zhivex-ai/code@0.5.1`

- Date: `2026-12-08`
- Source commit: `49b38f6bbc5e6ec73796da448b5c1a357ec437e5`
- Machine-readable evidence: [publication-1.8.2-code-0.5.1-2026-12-08.json](./evidence/publication-1.8.2-code-0.5.1-2026-12-08.json)

## Releases

| Package | Version | `latest` | `next` | Tag | Integrity | Published At |
| --- | --- | --- | --- | --- | --- | --- |
| `@zhivex-ai/harness` | `1.8.2` | `1.8.2` | `1.4.0-rc.8` | `v1.8.2` | `sha512-CXFweOG2c+3hHW2g07cK1ZfDNVnlgADDtkv/2UDwXIt5FkEqmU6GOJXTLEHbmfZ48wSaoff7srGmklCOJ1ouqQ==` | `2026-12-08T13:29:30.282Z` |
| `@zhivex-ai/code` | `0.5.1` | `0.5.1` | `0.3.0-rc.8` | `code-v0.5.1` | `sha512-VdEdAB3urTdRDL1iwFW6BEXt3eARaUcwIAZbr9Q7DR8qKa91QRYuDkAy4rCPage8f92olYBDSu/5HL0zFpBoHA==` | `2026-12-08T14:38:31.770Z` |

## Protected Workflows & Verification

- Harness release workflow (`v1.8.2`, exact-artifact validation, OCI, six-provider live gates, 42/42 representative matrix): [run 48059362150](https://github.com/Zhivex/zhivex-harness/actions/runs/48059362150) (`success`, completed `2026-12-08T14:36:00Z`)
- Code release workflow (`code-v0.5.1`, pinned to `@zhivex-ai/harness@1.8.2`, installed acceptance): [run 48076090431](https://github.com/Zhivex/zhivex-harness/actions/runs/48076090431) (`success`, completed `2026-12-08T14:38:58Z`)
- Main push workflows on `49b38f6bbc5e6ec73796da448b5c1a357ec437e5`:
  - CI: [run 48055881968](https://github.com/Zhivex/zhivex-harness/actions/runs/48055881968)
  - CodeQL: [run 48055881986](https://github.com/Zhivex/zhivex-harness/actions/runs/48055881986)
  - Code Journeys: [run 48055881938](https://github.com/Zhivex/zhivex-harness/actions/runs/48055881938)
  - Assistant: [run 48055882035](https://github.com/Zhivex/zhivex-harness/actions/runs/48055882035)
- SLSA provenance verified on npm (`https://slsa.dev/provenance/v1`) for both packages.
- Superseded tag note: `v1.8.1` (`205aa9b5beaf365c0e1a879f93e2b667949592d2`) was never published due to `bun.lock` hardlink drift (`@root:` vs `link:.`) during Linux representative evidence generation; resolved in [PR #300](https://github.com/Zhivex/zhivex-harness/pull/300).
