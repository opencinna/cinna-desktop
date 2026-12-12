# External Controller API — LLM Reference

Protocol v1 (`PROTO_VERSION = 1`, `src/shared/externalController/protocol.ts`). Any controller that implements it works; no device is named in app copy or docs. Behaviour: [external_controller.md](external_controller.md). Files and mechanics: [external_controller_tech.md](external_controller_tech.md).

## Rules that are easy to break

- Desktop owns no gesture timing and sends no config. A new event name is added to `CONTROLLER_EVENTS` and to `decide()` together; unknown events, `t` values and fields are ignored in both directions.
- Off means absent: no permission grant, no listener, no `navigator.serial` touch (`status().serialEnabled` gates it), no discovery file.
- Never open a port outside `KNOWN_CONTROLLER_USB_IDS`. Never open a real port in a test.
- The loopback token is never logged and never reaches the renderer or `ExternalControllerStatus`.
- Every `hello` starts a fresh session on the same link; the device keeps no state. Do not cache handshake results across hellos.
- Only the primary link's events, scroll stream, mic state and audio are used.
- Scroll is a stream, not a finished event: `ev scroll` is not in `CONTROLLER_EVENTS`, is parsed separately (`v` clamped to −1..1; non-finite is dropped) and never reaches `decide()`.
- A dictation that ends without the controller's click is discarded, never sent.
- Pure parts stay pure: `protocol.ts`, `framing.ts`, `link.ts`, `router.ts:decide`, `publisher.ts:derive`.

## Framing

- **Serial** is one byte stream. Control: one JSON object per `\n`-terminated UTF-8 line, under 1 KB (`MAX_LINE_BYTES`; a longer line is discarded to its `\n`). Audio: `0x00 type:u8 len:u16le payload crc8`; payload at most 4096 (`MAX_FRAME_PAYLOAD`); CRC-8 poly 0x07, init 0, no reflection, no final xor, over type + len + payload. Type 1 = PCM s16le mono 16 kHz (about 100 ms = 3200 B).
- Outside a frame, bytes that cannot occur in a UTF-8 line (control bytes, DEL, 0xC0, 0xC1, 0xF5–0xFF: the boot 0xFF) are dropped, and lines that are not JSON are dropped (boot banners share the port). A bad CRC, type 0 or an oversize length abandons the frame and resyncs on the bytes after its `0x00`.
- **Serial rate**: fixed 2 000 000 baud 8N1 from the start (`SERIAL_BAUD_RATE`). There is no rate negotiation and no reopen; audio needs 32 KB/s. A `{"t":"baud"}` from a device is an unknown `t`.
- **Before the first hello** on a port the decoder reads text only (`SerialDecoder`'s `isHello`), because boot text sent at another rate reads as noise that may contain `0x00`: no frame is opened, noise glued to the front of a line is cut at the last `{"t":`, and a line over the cap keeps its latest 1 KB instead of being discarded. Frames and the cap apply as above from the first hello until the port is closed; a later hello does not go back.
- **WebSocket**: a text message is one JSON object; a binary message is `type:u8` + payload. No framing, no serial rate.
- The host sends no binary frames in v1.

## Events (device → host `ev`)

`up`, `down`, `left`, `right` (optional `rep: true` for a held direction's auto-repeat, still a move), `click`, `double-click` (fires on the second press), `long-click`.

## Device → host

| `t` | Fields | Notes |
|---|---|---|
| `hello` | `proto` int, `dev`, `fw`, `id` strings (required), `caps?` (`events`, `screens[{w,h,round?}]`, `mic{rate,fmt,ch}`, `speaker`, `clock`) | Repeated by the device until a `welcome`; each one restarts the session. `caps.events` containing `"scroll"` marks a scroll-capable controller (`controllerCanScroll`, re-read on every hello); `caps.kinds` (string list) names the screen kinds it draws, absent = `list status rec text` (`controllerScreenKinds`, re-read on every hello); `caps.clock: true` marks a controller whose clock the host sets (`controllerHasClock`, re-read on every hello); the rest of `caps` is parsed but not acted on. |
| `ev` | `ev`, `rep?` | Ignored unless the session is live. |
| `mic` | `state: on \| off \| error`, `msg?` | `error` while recording discards the dictation and plays the error cue. `off` releases the wait after `mic stop`. |
| `ev` (scroll) | `ev: "scroll"`, `v` −1..1 | Streamed speed, `v > 0` towards older messages, about 30 Hz while non-zero, then one `v: 0`. Only while the host has scroll on; dropped on a non-primary link. |
| `pong` | `n` | Any pong resets the missed count. |
| `log` | `lvl`, `msg` | Written to the renderer logger. |
| anything else (`dbg`, …) | | Ignored. |

## Host → device

| `t` | Fields | When |
|---|---|---|
| `welcome` | `proto: 1`, `host: "desktop"`, `ver` (app version) | First answer to a hello. |
| `bye` | `reason: off \| proto \| quit` | `off`: switch turned off; `proto`: unsupported protocol; `quit`: app or window going away. |
| `mode` | `mode: idle \| quicknav \| recording \| sending` | In every fresh session and on every change. |
| `scr` | `eye: 1 \| 2` plus `kind` fields | In every fresh session and on every change. |
| `mic` | `cmd: start \| stop \| cancel` | The device never records on its own. `start` is sent when dictation began; `stop` on click; `cancel` on long click, a mic error or a dictation ended elsewhere. |
| `snd` | `cue: done \| error \| attention \| cancel \| edge` | `edge` at a list end, `done`/`error` after a send, `cancel` after a cancel, `error` for voice unavailable, `attention` when a session starts waiting (below). |
| `scroll` | `on: true \| false` | Only to a link whose latest hello caps include `scroll`. `on` when a session is open and Quick Navigation closed (voice phases and an unfocused window included), `off` on leaving; `on` again after every welcome (the device resets to off on `welcome` and `bye`); re-sent to a new primary. |
| `time` | `epoch` (whole Unix seconds, UTC), `tz` (current UTC offset in minutes **east**, DST included, within ±840) | Only to a link whose latest hello has `caps.clock: true`: after every welcome, once more on that session's first pong (a starting controller can be slow to take the first), then every 60 min. Both are computed at each send. Cleared whenever the link closes; a new hello restarts it. Not re-sent on wake from sleep. |
| `ping` | `n` | Every 2 s while live. |

`scr` kinds (`eye` is named from the device's point of view; eye 1 is on the viewer's right). v1 puts the list or main view on eye 1 and the status on eye 2:
- `list` — `title`, `items` (at most 5, a window around the focus), `sel` (index within the shown items).
- `status` — `title`, `sub?`, `value?` (0–100), `unit?`, `state?` (`running | held | idle | error`). The host sets `title`, `sub`, `state` only.
- `rec` — `secs`, `level` (0–1), updated at most once a second.
- `text` — `title`, `sub?`.
- `gauge` (eye 1, only to a controller whose `caps.kinds` has it) — `rings` (`{id: "week" | "5h", v, st: ok | warn | limit | stale, dim?, p?}` for plan usage, e.g. `{"id":"5h","v":41,"st":"ok","p":63}`; `{id: "ctx", v, bands?: [eco, mid]}` for the session's context; `v` 0–100 or `null` = unknown, draw dim and dotted; `bands` are percent of the window; `p` 0–100 is how much of a plan window's period has gone by, see "Plan usage" below), `act` (the activity token, or `status` for an open, seen session and for an empty rotation), `sev?` (agent status severity, with `act: "status"`), `title?` (the agent's name on a warning or error). Empty rotation: only `week` and `5h`, `dim: true`.
- `where` (eye 2, only to a controller whose `caps.kinds` has it) — `title` (session name, empty when none), `sub?` (agent), `dots` (`run | input | unseen | idle`, one per session of the rotation, at most 12; `idle` is the open session when it is neither active nor unseen, drawn filled grey), `cur` (index of the shown dot, `null` only when the rotation is empty).
- Activity tokens (`act`): `thinking typing bash read edit search web agent compact input limit error done work`; draw an unknown one as `work`. The device owns the glyphs and a hold of at least 400 ms so quick tool calls do not flicker.
- A controller that does not list `gauge` / `where` is sent `status` instead (eye 1: activity word, highest known ring as `value` with `unit: "%"`; eye 2: session name, `sub` "N active"), and nothing while no session is live; this fallback rotates the active sessions only. Live screens are sent at most 5 times a second, both eyes together; the host rotates the shown session every 5 s (display pacing, not input timing).

## Lifecycle

1. **hello** → proto check: a different `proto` gets `bye proto` and the link is listed `unsupported`, nothing else is sent.
2. **welcome** (`proto`, `host`, `ver`).
3. **mode**, then **scr** eye 1 and eye 2 (the publisher's current state), then `scroll on` if wanted and announced. Status becomes `ok`; the primary may change. `time` follows when `caps.clock` is true (every link, primary or not).
4. **ping** every 2 s; the host drops the link when three pings went unanswered and a fourth tick arrives (about 8 s of silence). On serial the port is then closed and probed again.
5. A link lost while recording discards the dictation and sends nothing.
6. Switch off → `bye off` on every link (loopback: main; serial: renderer), ports closed. App or window quit → `bye quit`.

## Interaction map

| Context | up/down/left/right | click | double-click | long-click |
|---|---|---|---|---|
| Idle, no overlay | session open: up/down scroll the transcript (compat step 120 px without the cap); left/right, and every direction with no session open: nothing | nothing | open session: start voice in it; no open session: dashboard view | open Quick Navigation |
| Quick Navigation open | up/down within a column, left/right between columns; `edge` cue at the ends and toward an empty column | open the focused session or task, close the overlay (empty column: just close) | open the focused session and start voice (a task: open, no voice) | close the overlay |
| Recording | session open: up/down scroll; others nothing | stop and send once | nothing | cancel: remove only this dictation's words (text typed before it stays), send nothing |
| Starting / sending voice | session open: up/down scroll; others nothing | nothing | nothing | nothing |

Scroll context = chat view, an active chat, Quick Navigation closed; the up/down rule applies first, in every voice phase. A scroll-capable controller scrolls by streamed speed (host: 3000 px/s at |v| = 1 per animation frame; 250 ms watchdog without an update; halt on a link or primary change and on leaving the context; one `edge` cue per push, re-armed by `v: 0`, a change of direction or the watchdog). Moving up inside the 64 px bottom band only suspends sticking like an upward wheel; past it, it leaves the bottom; reaching the bottom re-pins. Eye 2 shows `status` with `value` 0–100 (100 = latest), `unit: "%"`, at most 5 Hz, lingering 1.5 s; voice screens and notices win.

"Open session" means the chat view with an active chat. Quick Navigation opens with focus on the first recent session; Recent sessions are Chats-list chats (hidden ones excluded), latest first; Tasks are root tasks, latest first; at most 20 rows each, tasks refreshed every 5 s while the overlay is open.

## The `attention` cue
- Sent once per wait: a live session turns `waiting`, or a chat gets a new `needs_input` result (open or not, read or not, desktop in front or not). It ignores the rotation's 12 cut and `activeOnly`, so every controller gets it.
- **One wait per chat.** It opens on the first of the two signals and the other joins it (the 3 s hold, or the session being absent in between, changes nothing). It closes when the session is seen working again, or a newer result of another status arrives while it is not waiting. A second `needs_input` result in an unclosed wait is a new question.
- Waits starting within 1 s sound once. While voice is not idle the cue is dropped, not deferred.
- **Silent baseline:** whatever waits when a controller connects or reconnects, a link becomes primary, or the sessions and chats are first read (also after a profile switch). Opening or reading a chat never cues.
- A chat kept out of the Chats list cues only while it is open.
- While a controller is connected the chat list keeps polling behind a hidden window, so a run that ends asking is still heard.

## Live session eyes

- **Eye precedence while idle (no Quick Navigation, no voice phase):** a notice ("Sent", "Voice unavailable") > the transcript scroll gauge (eye 2) > the live screens > the session title and status. Quick Navigation and recording own both eyes.
- **Live** = a turn running (a follow-up, a subagent), or an ask waiting for the user; an ended turn stays 3 s as `done`/`error`/`limit`. Only chats in the Chats list; main computes it (`liveSessionsService`), the renderer adds names, the unseen sessions (a finished run whose result the user has not opened, the chat list's unread tick) and the open one.
- **Rotation set** = active (oldest first) ∪ finished-unseen (latest first) ∪ the chat open in the chat view, run or not; each once, at most 12, the open and active ones cut last. Rotate every 5 s, both eyes together, held while Quick Navigation, scrolling or voice is active. The shown one stays through any change it survives; when the open chat was shown and left the set because another was opened, that one is shown.
- **A session that is not running** has its own three rings at full brightness, from its stored session telemetry (survives a restart); none yet = `v: null`, not `dim`. `act`: unseen = `done`, `error`, `limit` or `input` by its run result (`limit` only if the controller feed saw it end so, else `error`); open and seen = `status` with `sev` (and `title` on a warning or error; see "Agent status" below). A vault chat has no plan rings here either.
- **Empty set** (nothing open, active or unseen): `act: "status"`, only `week` and `5h`, `dim: true`, `dots: []`, `cur: null`.
- **Agent status** (`sev`, with `act: "status"`): an error anywhere, else a warning, else the open chat's agent. Muted agents count like any other: the status-report mute applies to Cinna's status UI only. The list holds only agents that reported, so no entry, or a report without a state, is `ok` (also with no open agent). `unknown` only when the list has not been read, when it was read in part (or its last refresh failed) and the open agent has no entry and is a server agent (or is not in the agents list yet), or when the agent's own state is `unknown`.
- **Plan usage:** Claude subscription only; any other login, an API key, an unknown login or a vault chat draws `v: null`. `week` = the fullest of the weekly window and the model-scoped weekly window for the session's model. Older than 30 min = `stale`; reset time passed = 0; `rejected` = 100 and `limit`. Sources: pushed `_claude/rateLimit` reports (`unifiedWindows` fraction, `resetsAt` epoch seconds) and the pulled `_cinna/planUsage` (percent, ISO), merged per window, newer wins. `p` = `round(100 × (now − (resetsAt − len)) / len)` clamped to 0–100, `len` 5 h or 7 d, `resetsAt` that of the window the ring shows (the picked weekly one); omitted when `v` is null or the reset is unknown or passed; on running and idle rings alike; re-sent when the rounded value changes (the feed's 30 s clock tick is enough, no new report needed). Additive: `proto` stays 1 and a device that does not know `p` ignores it. The pull is the SDK `get_usage` control request; the CLI answers it from `GET /api/oauth/usage` on the login's token, no model request, absent for an API key. Asked on connect, 10 s after a turn ends (cancelled by new work) and every 5 min; an actual ask at most once a minute per profile.
- Never run a live session to test this; see the tech doc.

## Transports

**Web Serial (renderer).** `setDevicePermissionHandler` in main auto-grants serial devices whose USB id is known (no gesture; `requestPort` is not used). Known ids: `1a86:55d3` (the USB-serial bridge used by the reference controller). The renderer probe:
- enumerates with `getPorts()` every 2 s and on the serial `connect` event; enumeration never opens a port;
- opens a known port once at 2 000 000 and waits 3 s for a hello; none → close, and not probed again until re-plugged (`disconnect` clears the mark) or the app restarts; a busy or vanished port is likewise not retried; `InvalidStateError` is not marked and is retried next scan;
- passes the hello to the session as a replay; closing sends `bye` first, with up to 200 ms for the write to flush.

**Loopback (main).** 127.0.0.1, port 0 (OS-picked), only while the setting is on. Discovery `<userData>/external-controller.json` `{ url, token, pid }`, mode 0600. Client sends `Authorization: Bearer <token>` or `?token=`; a bad token gets 401. Each socket is relayed to the main window over its own `MessageChannelMain`, wrapped by the preload; a socket arriving before the renderer subscribed (or with no window) is closed 1013 "host not ready". Labels `Loopback 1`, `Loopback 2`, …; serial labels `Serial 1`, ….

## Dictation path

Router → `ControllerVoiceTarget` registered by `VoiceInputButton` of the main chat view's composer (`ChatInput controllerVoice`) → `useVoiceRecorder.startFrom({ subscribe: subscribePrimaryControllerPcm })`. Same live-dictation path as the microphone, so engine choice, cloud mark and relay offer are unchanged. `send()` resolves whether a message went out; `discard()` removes only this dictation's confirmed text and the spaces around it, keeps the text typed before it, and sends nothing.

## Testing

- Env `CINNA_EXTERNAL_CONTROLLER_SERIAL=0` for any launched app. Unit tests beside modules; E2E `e2e/specs/external-controller.spec.ts`; hook `window.__cinnaExternalController.openQuickNav()`.
- Real-device recipe, logger scope and `lsof -c Cinna | grep usbmodem`: [tech doc, Testing](external_controller_tech.md#testing).

## Not verified

Web Serial with a real device (opening the port resets the controller), the noise before a hello as a real device produces it, real speech through the controller, the ping timeout end to end.
