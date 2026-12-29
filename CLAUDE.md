- Run `npm run biome` to check and fix `src` with Biome.
- Install with `npm ci --ignore-scripts`, since no dependency needs an install script.
- Rebuild `data/mais365.json` with `npx tsc && node dist/scripts/mais365.js`; it needs ffmpeg and whisper-cli.
- Use absolute paths for external tools such as ffmpeg, not a PATH lookup.

## Agent skills

### Issue tracker

GitHub Issues, via the `gh` CLI. See `docs/agents/issue-tracker.md`.

### Triage labels

Default labels: `needs-triage`, `needs-info`, `ready-for-agent`, `ready-for-human`, `wontfix`. See `docs/agents/triage-labels.md`.

### Domain docs

Single-context: `GLOSSARY.md` and `docs/adr/` at the repo root. See `docs/agents/domain.md`.
