# Changelog

## [Unreleased]

### Added
- Optional API speech: `[voice] engine = "openai"` and `[recognizer] engine = "openai"` move the
  voice, the recognizer or both to an OpenAI-compatible API. The defaults, picked by measurement,
  are `gpt-realtime-2.1-mini` (voice `marin`) and `gpt-transcribe`, both over Realtime sessions.
  The API voice plays through the same player as Kokoro, so echo cancellation and barge-in work
  the same; the API recognizer runs at the same pauses as Phonon-2 and gets the repo's names as
  keyword hints. On a failed call the local engine stands in for a minute. Every model, voice,
  style, format, endpoint, key source, timeout and fallback setting is in config.toml, and
  `parlard config` shows each value and where it came from.
- `parlard speak` and `parlard final` take `--engine local|openai` and print the time to first
  audio per sentence and the transcription time per file; `final` takes several files.

### Changed
- The recognizer runs on its own thread, so a slow transcription at a pause no longer holds up
  the mic loop, the level meter or barge-in.
- The npm package is now `@avifen/parlar`. `@agent-sh/parlar` stays at 0.1.10. Uninstall the old
  package before you install the new one (`npm uninstall -g @agent-sh/parlar`): both install the
  same commands. The plugin launchers find the native binary in either package.

## [0.1.10] - 2026-10-04

### Fixed
- Concurrent calls to `parlar-moonshine::Tts` now keep streaming chunks valid while their audio,
  text and metadata are copied into Rust-owned values. Each synthesizer serializes its native
  operations through the full copy. Public method signatures stay the same.

## [0.1.9] - 2026-10-02

### Added
- Claude Code: a voice strip above the prompt while someone is talking: the phase, a level meter,
  the end of the line being heard or spoken, and mute, voice, stop and pane buttons (ctrl+x tab,
  then the hotkey). It stays one line at any width. During a turn the voice mark and its buttons
  sit at the end of Claude's own spinner line instead; idle, the strip keeps its line. Works in
  any terminal, so KDE, macOS and SSH sessions get an indicator in the session itself.
- Claude Code: the spoken exchange draws in the transcript as "you ▸" and "parlar ▸" lines on the
  row that carried it, instead of "PostToolUse:... says" hook messages. parlar's own "Got it, I'm
  still on this step" during a long tool call is a dim note on that call's row. Hooks see
  `PARLAR_ROWS=1` from the module and leave those lines to it.
- Claude Code: `/parlar` (or the pane button) opens the voice pane: the conversation, newest line
  at the bottom, with mute, voice, stop or start and close on its status line, and "Talking to",
  "Mic" and "Speaker" lines that open on a click to switch session or device.
- Claude Code: toasts when parlard stops in the middle of a conversation, when it is back, when
  typing in another session moves the voice there, and when the mic overloads on parlar's voice.
- `parlard echo <far> <mic> <out>`: run a mic recording through the echo canceller, for tuning.
- GNOME indicator: "Close indicator" in the right-click menu, also when parlard is not running. It
  disables the extension, like the Windows and macOS overlays' item; `gnome-extensions enable
  parlar@avifenesh` brings it back.

### Fixed
- parlard no longer hears its own voice as the user on laptop speakers. Its echo there drives the
  mic past full scale, which no echo canceller can undo; while that happens, parlard ignores the
  mic for the rest of the line and its echo tail. The echo canceller also waits for the
  speaker's reported latency now.
- parlard no longer exits at startup when the conversation was saved as on and the mic cannot
  open. It keeps running, as `parlar ctl on` already did, and retries the mic every few seconds.

## [0.1.8] - 2026-10-01

### Added
- macOS floating indicator (`parlar-overlay`), the same swarm on AppKit, started at login by
  `parlard service`. Built and started on CI only; validation on a real Mac is tracked in
  agent-sh/parlar#26.
- A session that loses voice focus is told where the voice went, in its own transcript.

### Changed
- README: what Gatekeeper does with the unsigned macOS tarball, and how to clear the quarantine
  mark. CI now checks that a quarantined tarball runs, that the launchd agent loads, and that the
  plugin's launcher and MCP server work on macOS.

## [0.1.7] - 2026-10-01

### Added
- macOS (Apple silicon), first cut: builds with libmoonshine linked in and ONNX Runtime from
  Microsoft's release, process lookups through sysctl, a launchd user agent from
  `parlard service`, release builds and npm. Tested on CI only; the mic, the speaker and the
  plugin flow on a real Mac are not verified, and there is no floating indicator yet.

## [0.1.6] - 2026-10-01

### Added
- Windows floating indicator, `parlar-overlay`: the swarm above every window, with click, drag
  and a right-click menu for sessions, devices, mute and voice off. `parlard service` starts it at
  login, and the Windows release and npm package ship it.

### Fixed
- On Windows, a parlard started by `parlard service` from an SSH session or a terminal no longer
  dies with that session.

## [0.1.5] - 2026-10-01

### Added
- Windows x86_64: release builds and the npm package (with ONNX Runtime and the Visual C++
  runtime beside the binaries), a named pipe open only to its user, a login start through the
  per-user Run key (`parlard service`), and `.cmd` plugin launchers. Tested on Windows 11 with
  Claude Code: the say tool, hooks through Git Bash, voice and recognition. No floating
  indicator on Windows yet.

### Fixed
- The npm bins are Node launchers, so they work in any shell; the plugin launchers run the
  native binary inside the npm package, so hooks never start Node.
- The MCP server finds its harness past shells, so it shares one session with the hooks when the
  harness starts it through a shell.

## [0.1.4] - 2026-10-01

### Fixed
- `claude -p` and Agent SDK runs no longer hang while parlard is running. They wait for their
  background hooks before exiting, and parlar's voice waiters waited for speech for up to 23
  hours. The waiters now exit at once in headless runs (`CLAUDE_CODE_ENTRYPOINT=sdk-*`).

## [0.1.3] - 2026-10-01

### Added
- `config.toml` picks the language, the recognizer (Phonon-2, Parakeet TDT 0.6B v3 for 25
  European languages, or any onnx-asr TDT model directory), the encoder and the voice (any
  libmoonshine voice, or an external command). `parlard fetch` downloads what the settings need;
  `parlard config` prints them. Tested round trips in Spanish, French and German.
- Codex skills `$parlar:talk`, `$parlar:stop` and `$parlar:mute`. Codex plugins cannot ship slash
  commands, and the talk skill focuses its own session through `$CODEX_THREAD_ID`.
- The busy answer in Codex names short plain commands ("running cargo test").

### Changed
- Each pause transcribes only the speech since the previous pause, so the cost per pause stays
  flat however long you talk (about 200 ms against 300 to 640 ms over a 13 s turn), and turns
  longer than a minute keep their beginning.

### Fixed
- After Escape, speech wakes the session again. Claude Code runs no hook on an interrupt, so the
  session used to stay deaf until something was typed; parlard now reads the interrupt from the
  session transcript, and the background waiter stays parked during a turn instead of being
  dropped. Codex reports it through its Interrupt hook. The busy answer no longer outlives an
  interrupted step.
- Stopping or muting from the indicator (or `/parlar:stop`, `/parlar:mute`) now closes the mic
  device, not just the audio parlar reads from it. The system mic indicator goes out, and a
  Bluetooth headset can leave hands-free mode. Speech that was being heard is dropped instead of
  being transcribed from the queue.

## [0.1.2] - 2026-10-01

### Added
- Speech that arrives during a long tool call gets an answer from parlar itself, once per call:
  it names the step (from the agent's own description) and says your words go through when the
  step ends. A spoken "stop" is told to press Escape to stop the step now.
- npm package `@agent-sh/parlar`: installs the release binaries for your machine, sha256 checked.
- A staged demo GIF at the top of the README.

### Fixed
- After a parlard restart, a session gets its folder and harness back from the next hook, not only
  from the next typed prompt, so voice-only sessions keep the repo vocabulary.
- Codex: a parlard restart no longer ends a turn held open for voice; the Stop waiter reconnects
  like the Claude Code one does.
- Codex: the MCP server no longer reports the plugin's own folder as the session's folder.
- Codex: the SessionEnd hook timeout is 3 s, the most Codex allows.
- `parlar ctl hear` gets the same busy answer as speech from the mic.

## [0.1.1] - 2026-10-01

### Changed
- The repository moved to agent-sh/parlar.
- `parlard service` installs and starts the systemd user service for whichever parlard runs it,
  so `cargo install` users get the service too. `scripts/install.sh` uses it.
- Release builds for x86_64 and aarch64 are attached to each GitHub release.

## [0.1.0] - 2026-10-01

First release: voice conversation mode for Claude Code and Codex, with an MCP `say` tool, harness
hooks that push speech into idle and busy sessions, Phonon-2 recognition, Kokoro voice, and the
GNOME swarm indicator.
