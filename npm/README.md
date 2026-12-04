# @avifen/parlar

npm package for [parlar](https://github.com/agent-sh/parlar): a voice conversation mode for Claude
Code, Codex and Muse. Install it, and parlar and parlard come from the matching GitHub release,
checked by sha256.

```
npm install -g @avifen/parlar
parlard fetch      # speech models and libmoonshine, about 800 MB, once
parlard service    # start parlard at login (systemd, launchd, or the Run key on Windows)
```

Then, in Claude Code:

```
/plugin marketplace add agent-sh/parlar
/plugin install parlar@parlar
```

If your npm blocks install scripts, add `--allow-scripts=@avifen/parlar`; without the script
the package has no binaries.

Versions up to 0.1.10 are on npm as `@agent-sh/parlar`, which stays at 0.1.10. If you have it
installed, run `npm uninstall -g @agent-sh/parlar` first: both packages install the same commands,
and npm refuses to overwrite them.

Builds: Linux x64 and arm64, Windows x64, macOS arm64 (in progress). The full documentation is
in the [repository README](https://github.com/agent-sh/parlar#readme).

Environment variables for the installer:

| Variable | Effect |
|---|---|
| `PARLAR_NPM_SKIP_DOWNLOAD=1` | install no binaries |
| `PARLAR_NPM_LOCAL_DIR=<dir>` | copy `parlar` and `parlard` from a local build instead |
| `PARLAR_NPM_DOWNLOAD_BASE=<url>` | download the release assets from a mirror |
