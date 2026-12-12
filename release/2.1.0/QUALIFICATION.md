# Qualify EBO 2.1.0

Use Node.js 26.13.0 and npm 12.2.2 from a clean checkout of the release
source.

```sh
npm ci
npm run acceptance
```

The release gate checks the source digests in
[`reproducibility.json`](reproducibility.json), runs the deterministic
suite, checks documentation links, and scans two byte-identical npm
archives. It writes the acceptance receipt, archive, and `SHA256SUMS`
under `.ebo/releases/2.1.0/`.

The Claude runtime probe used a fresh study with an exact SDK 0.3.346
override and a Claude-only age exception. On macOS ARM64, the frozen
package passed installation and API probes, and its bundled binary reported
Claude Code 2.1.346. The Factory daemon tests use an owned IPC fixture.
Live model-provider tests require separate opt-in and credentials.
