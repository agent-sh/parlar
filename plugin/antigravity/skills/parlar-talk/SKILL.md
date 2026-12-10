---
name: parlar-talk
description: Start a voice conversation with this Antigravity session through parlar.
---

Run `parlar ctl state` to find this session's ID (matching your current working directory and `harness: "antigravity"`), then focus it and turn voice mode on:

```sh
parlar ctl talk --session "<session-id>" --harness antigravity
```

If `parlard` is not running, tell the user in two short sentences to start it with `parlard service`.

Otherwise voice mode is on and this session has voice focus. Greet the user out loud with the parlar `say` tool in one short sentence, write the same short greeting in text, and wait for them to speak.
