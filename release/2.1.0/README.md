# EBO 2.1.0

EBO 2.1.0 adds Factory Droid daemon capture and updates the harness versions
used in the development and conformance environment.

Install with `npm install -g engineering-behavior-observatory@2.1.0`.
Use Node.js 26.13.0.

## Factory Droid daemon

Factory-managed studies can freeze Droid SDK 0.12.0 and run an attempt-owned
daemon over private IPC. EBO retains native JSON-RPC frames before SDK
validation, binds completion to the originating session and prompt, and drains
the owned process on cancellation. The default Droid SDK is 0.11.0 over stdio,
including for Factory-credential-free BYOK. [Factory Droid setup](../../docs/harnesses/factory-droid.md)

The daemon checks cover captured frames, terminal identity, usage accounting,
interruption, and shutdown with deterministic fixtures. A vendor startup
probe reached the daemon authentication boundary. Capture with an authenticated
Factory-managed model remains to be qualified.

## Harness versions

The conformance updates include Claude Agent SDK 0.3.346 with Claude Code
2.1.346, Codex 0.177.0, Cursor 1.5.7, DeepSeek Harness 0.2.2-rc.5, Devin
3000.17.16, OpenHands Agent Server 1.68.0, Pi 1.9.1, and Factory Droid CLI
1.31.0. The Antigravity example records CLI 1.5.28. The Pi adapter carries
native Bash exit codes into retained tool results.

Study runtime locks determine the version used in captures. New freezes apply
a 24-hour minimum release age by default. A study can change that threshold
for an individual harness. [Study runtime policy](../../docs/reference/study-runtimes.md)

The project site includes the EBO tour and the Harness Leaderboard field
study. [EBO site](https://ebo.kumanday.ai/)

See the [release qualification](QUALIFICATION.md) for the reproducible checks.
