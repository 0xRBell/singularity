# Live scorecard

Opt-in live check for one installed ACP Driver. This is not part of `pnpm test` or CI.

```bash
mise exec -- pnpm build
mise exec -- pnpm scorecard
```

The runner boots `startDaemonServer` on a temp Workspace with the default Driver registry, then runs four short tasks:

1. Direct Chat write of `scorecard-ok`
2. Direct Chat read of `FACT=navy-otter-17`
3. Channel mention reply `pong`
4. Code Session edit of `answer.txt` to `right`

It records success, wall clock, and reported `tool_call` count. It does not record dollars or tokens.

If the chosen Driver is missing or unauthenticated, the run prints a skip message and exits 0. Set `SCORECARD_DRIVER` to pin one Driver (`agy`, `claude-acp`, `codex-acp`, `grok`, or `opencode`). The default is the first installed and authenticated built-in Driver.

Cheap tests that do not call a live model:

```bash
mise exec -- pnpm scorecard:test
```

The last run is written to `evals/.last-run.json` and `evals/.last-run.md`.
