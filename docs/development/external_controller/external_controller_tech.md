# External Controller API — Technical Details

## File Locations

**Shared (pure, no DOM/Node/Electron)** — `src/shared/externalController/`
- `protocol.ts` — message types, `PROTO_VERSION`, event list, `SERIAL_BAUD_RATE`, the known-USB-id table, `parseDeviceMessage()`.
- `framing.ts` — `SerialDecoder`, `encodeLine()`, `encodeAudioFrame()`, `crc8()`, `encodeWsAudio()`, `decodeWsBinary()`.
- `link.ts` — main ↔ renderer shapes: `ExternalControllerStatus`, link messages, `EXTERNAL_CONTROLLER_LINK_CHANNEL`, `EXTERNAL_CONTROLLER_SERIAL_ENV`.
- `src/shared/appSettings.ts` — the `experimentalControllerApi` field.

**Main** — `src/main/host/desktop/externalController/` (desktop UI input, not Hub core)
- `index.ts` — setting sync, serial permission install, status, renderer-ready gate, link relay over `MessageChannelMain`.
- `loopbackServer.ts` — `ExternalControllerLoopbackServer`, the discovery file.
- `serialPermission.ts` — `decideDevicePermission()`, `serialEnabledFromEnv()`.
- `rendererReadiness.ts` — `RendererReadiness`.
- `src/main/ipc/external_controller.ipc.ts` — `external-controller:status`, `external-controller:ready`.
- `src/main/ipc/settings.ipc.ts` — calls `syncExternalControllerFromSettings()` on a write of the setting.
- `src/main/index.ts` — installs the permission handler and renderer watch in `createWindow()`, syncs at startup, `stopExternalControllerForQuit()` on quit.
- `src/main/db/appSettings.ts` — default `false`.

**Preload** — `src/preload/index.ts`: `window.api.externalController.{status, onLink}`.

**Renderer** — `src/renderer/src/externalController/`
- `bootstrap.ts` — `startExternalController()`, wires loopback links and the serial probe.
- `useExternalController.ts` — mounts the bootstrap while the setting is on (`App.tsx`).
- `serialTransport.ts` — `SerialPortTransport`, `startSerialProbe()`.
- `wsTransport.ts` — the relayed socket as a transport.
- `transports.ts` — `ControllerTransport` interface, `Listeners`.
- `session.ts` — `ControllerLink`: handshake, ping, events.
- `store.ts` — links, primary selection, the primary-only listener API.
- `router.ts` — `decide()` (pure) and `startControllerRouter()`.
- `publisher.ts` — `derive()` (pure) and `createPublisher()`.
- `quickNavModel.ts` — column data (Recent sessions, Tasks; at most 20 rows each).
- `useQuickNavController.ts` — hooks the router, publisher and test hook to the app's state.
- `QuickNavOverlay.tsx` — the overlay (dialog "Quick Navigation", listboxes per column).
- `ControllerStatusButton.tsx` — the sidebar icon and the "External controllers" dialog (`Sidebar.tsx` footer).
- `scrollDriver.ts` — `createScrollDriver()` (frames, clock and timers injectable), `useControllerScrollStore` (the gauge's `position`), `transcriptPosition()`.
- `components/chat/transcriptScroller.ts` — registry of the mounted transcript's scroll element by chat id; `MessageStream` registers it. `hooks/useStickToBottom.ts` — `suspendStick`, `BOTTOM_THRESHOLD_PX`.
- `voiceBridge.ts` — the voice target registry, voice phase store, recording meter.
- Voice side: `components/chat/voice/useVoiceRecorder.ts` (`startFrom`, `PcmSource`, `appendPcmBytes`), `VoiceInputButton.tsx` (registers the target), `dictationSpan.ts` (`insertionPads`, `removeDictated`), `liveDictation.store.ts` (`discard`); `ChatInput.tsx` prop `controllerVoice`, set by `ChatWorkspace.tsx` only for the main view.
- `stores/ui.store.ts` — `quickNavOpen/Column/Index`, never persisted. `DevelopmentSettingsSection.tsx` — the switch.

**Tests** — beside each module (`*.test.ts`) for framing, protocol, session, serial transport, router, publisher, store, voice bridge, loopback server, serial permission, renderer readiness, overlay, status button, Development switch and the voice changes; E2E `e2e/specs/external-controller.spec.ts`.

## Database Schema

None. One app setting, `experimentalControllerApi` (boolean, default false), in the `appSettings` store.

## IPC Channels

- `external-controller:status` (invoke) — `ExternalControllerStatus`: `enabled`, `serialEnabled`, `loopback` (`{ port }` or null), `hostVersion`. Requires an activated user. The loopback token is never in it.
- `external-controller:ready` (invoke, `boolean`) — the renderer's `onLink` subscription went live or away. Only the main window's sender counts.
- `external-controller:link` (main → renderer, `webContents.postMessage` with one port) — meta `{ transport: 'ws', label }` plus a `MessagePort` per authorised socket. Link messages on the port: `text` (JSON), `binary` (`type` + payload), `close`.
- The preload wraps the port into `ExternalControllerLinkPort` because a port cannot cross the context bridge.

## Services & Key Methods

- `index.ts:syncExternalControllerFromSettings()` — on at startup and every write of the setting: start the loopback server when on; stop it (`bye off`) and remove the discovery file when off (also a stale file from a crash).
- `index.ts:installExternalControllerSerialPermission()` — `setDevicePermissionHandler` once per session, read live. `requestPort` and `select-serial-port` are not used: Web Serial lists granted ports through `getPorts()`, so no user gesture is needed.
- `serialPermission.ts:decideDevicePermission()` — grants only `deviceType: 'serial'`, setting on, serial not disabled by env, origin not `null`, and a USB id in the known table. HID and USB are always refused.
- `loopbackServer.ts` — listens on 127.0.0.1 port 0 (HTTP 426 for anything but an upgrade); a token of 32 random bytes compared in constant time; `ws` payload cap 64 KB; each authorised socket becomes a relayed link labelled `Loopback N`; `stop('off' | 'quit')` sends `bye`, closes every socket and port, removes the discovery file.
- `rendererReadiness.ts` — cleared on main-frame navigation or renderer death, because the subscription died with the page. Sockets arriving while it is not ready are closed with 1013 "host not ready" rather than posted to a renderer that would drop them silently.
- `session.ts:ControllerLink` — see the handshake in [the LLM reference](external_controller_llm.md#lifecycle). Every hello starts a fresh session synchronously (welcome, mode, both screens) and restarts the ping timer. Audio frames are accepted only for type 1 and only while the status is `ok`.
- `serialTransport.ts:startSerialProbe()` — enumeration never opens a port; the probe opens only known ids, once, at 2 000 000, waits 3 s for a hello and hands the hello to the session as `replay`. `scan()` runs every 2 s and on the serial `connect` event. A port with no hello is closed and recorded as probed until re-plugged (a re-plugged device is a new object, and `disconnect` clears the mark). An open that fails with `InvalidStateError` (our own previous session still closing) is not marked, so the next scan retries; any other failure is.
- `framing.ts:SerialDecoder` — the serial transport passes `isHello`, so binary framing starts only at the first hello (see [Framing](external_controller_llm.md#framing)). Without it a noise `0x00` with a plausible header would hold back up to 4 KB, which is longer than the probe window of hellos. Each opened port gets a new decoder. A controller that resets while the port stays open is read with framing on, so its boot noise can hold hellos back until the ping timeout closes the port.
- `store.ts` — `registerControllerLink()`, `getPrimaryControllerLink()`, `onPrimaryController{Event,Mic,Change}`, `subscribePrimaryControllerPcm()` (shaped as a `PcmSource`), `sendToPrimaryController()`, `setControllerFreshSessionState()`.
- `router.ts:decide()` — the interaction map as a pure function; `decideMic()`, `decideLinkLost()`, `decideDictationEnded()`. The runner waits up to 2 s for a session opened from Quick Navigation to register its composer, and up to 500 ms after `mic stop` for the device's `mic off` before sending.
- `publisher.ts:derive()` — mode and both screens from app state; `createPublisher()` sends only what changed since the last send to the primary, and a fresh session's handshake records what it sent. Eye 1 carries the list, the session title or the recording meter; eye 2 the focused item's status or a short word.
- `voiceBridge.ts` — `registerControllerVoiceTarget()` (last registered wins), `waitForControllerVoiceTarget()`, `useControllerVoiceStore` (`idle | starting | recording | sending`, seconds, level, notice).
- `router.ts:inScrollContext()` — chat view, an active chat, Quick Navigation closed; the one definition shared by `decide()` (up/down become `scroll-step` in any voice phase, ahead of the phase rules), the publisher's `scroll` flag and the driver's target.
- `store.ts:onPrimaryControllerScroll()` / `primaryControllerCanScroll()` — the primary's scroll stream and its announced capability. `session.ts` parses `caps.events` into `meta.canScroll` on every hello and routes `ev scroll` to `onScroll`, never to the event listeners.
- `publisher.ts` — `derive()` adds `scroll` (the context flag) and eye 2's gauge; `createPublisher(send, canScroll)` sends `scroll` on a change, only to a primary that can; for any other it counts as sent. `reset()` (new primary) forgets it, so the current value is re-sent.
- `useQuickNavController.ts` — owns the driver: speed goes to it only while a target exists, else `halt()`; `halt()` also on a primary change, a context change and an active-chat change.
- `useVoiceRecorder.ts:startFrom(source)` — records from a PCM source with no microphone and no audio graph; streaming only, so it returns false without live dictation or `speech.stream`, or while a dictation runs. An odd trailing byte waits for the next chunk. A continuation (the cloud offer) only replays; it never opens the microphone for a sourced session.

## Renderer Components

- `QuickNavOverlay` — null while the setting is off (and closes an open overlay when it turns off); fades in and out; moves focus into itself and returns it on close; keys captured ahead of the composer (arrows, Enter = click, Esc = long click), except from a modal opened above it; rows are clickable.
- `ControllerStatusButton` — a Gamepad icon labelled "Controller Active", shown while a link said hello; `ControllerLinksDialog` lists the links (`data-testid="controller-link"`).

## Scrolling the open session

- **Speed.** `v` (−1..1, positive = towards older) times `SCROLL_MAX_PX_PER_S` (3000) times the frame time, integrated per animation frame with the sub-pixel remainder carried. A frame is counted as at most 50 ms, so a stalled or throttled window does not jump.
- **Watchdog.** Every speed update re-arms a 250 ms timer; when it fires, or on `v: 0`, motion stops.
- **Edge cue.** At the top (going up) or bottom (going down) the driver sends `snd edge` once and keeps waiting; it re-arms on `v: 0`, a change of direction or the watchdog.
- **Follow-latest.** An upward frame calls `leaveBottom` once the view is past the 64 px bottom band and `suspendStick` inside it (see [scroll following](../../chat/conversation_ui/scroll_following_tech.md)). Reaching the bottom is the hook's own scroll handler re-pinning.
- **Compat step.** A controller without the capability steps 120 px, smooth, per up or down (`suspendStick` first when going up), also during voice phases. At an end it sends the edge cue.
- **Gauge.** `transcriptPosition()` is 0–100, 100 at the latest message (also when nothing scrolls). Reported at most every 200 ms (the last value always delivered, including the settling of a smooth step) and lingering 1.5 s after the last movement. The publisher puts it on eye 2 as `status` with `value`, `unit: "%"`; voice screens and a notice ("Sent", "Voice unavailable") win over it.
- **Halts.** Link change of primary, leaving the context (a session no longer open or Quick Navigation opening), a different active chat, unmount: speed 0, no frame, no watchdog, gauge cleared.

## Configuration

- Setting `experimentalControllerApi` — Settings → Development → Testing → Enable experimental API.
- `CINNA_EXTERNAL_CONTROLLER_SERIAL=0` — no serial permission is granted and the renderer never touches Web Serial (the loopback still works). For E2E and CI; a developer's real controller may be plugged into the test machine.
- Discovery file `<userData>/external-controller.json` — `{ url, token, pid }`, mode 0600 (re-chmodded, since a stale file keeps its old mode), written when the server listens, removed on stop.
- Logger scope `external-controller` in main and renderer: sync, loopback listening/refused/open/close, probe results, session start, controller `log` messages, protocol refusals, ping timeouts.

## Security

- The loopback binds 127.0.0.1 only and needs the token (`Authorization: Bearer <token>` or `?token=`); a wrong or missing token gets HTTP 401 before any upgrade. The token lives only in the discovery file and in main's memory (zeroed on stop); it is never logged and never sent to the renderer.
- Serial grants are a closed list of USB ids, valid only while the setting is on, and never for an opaque origin. Nothing outside the table is ever opened.
- The link port accepts only validated link messages; `parseDeviceMessage()` drops every unknown or malformed line.
- Anything a controller can do is limited to what the keyboard could do: open a session or task, go to the dashboard, dictate and send into the open session.

## Testing

- Unit tests sit beside the modules; the voice-side ones are in `components/chat/voice/`. Run the whole group with `npx vitest run src/shared/externalController src/main/host/desktop/externalController src/renderer/src/externalController`.
- **Never open a real serial port in a test.** The serial code takes `SerialLike`/`SerialPortLike`, so tests pass fakes; the E2E suite sets `CINNA_EXTERNAL_CONTROLLER_SERIAL=0`.
- E2E: `make e2e-one SPEC=e2e/specs/external-controller.spec.ts` (build first). A fake controller on the loopback socket covers off by default, token refusal, handshake, icon and modal, Quick Navigation by events and keys, dashboard, dictation send and discard, unknown messages, protocol mismatch and switching off. It does not cover Web Serial, real timing, real speech or the ping timeout. Writing rules: [e2e_llm.md](../e2e/e2e_llm.md).
- **Manual, real device:** build and start the app, enable the switch, plug the controller in. Watch the logger overlay for scope `external-controller` ("no controller hello on port" means a known id answered nothing). Check the port really is open or closed with `lsof -c Cinna | grep usbmodem` (on macOS the device appears as a `usbmodem` node): with the switch off it must be empty, with it on and a controller linked it shows the port. Unplug and re-plug to check the icon leaves and returns.

## Known limits

- **Web Serial against a real device and real speech have not been verified.** Everything on serial is tested against fakes.
- **Opening the port resets the board.** The device side reports that opening a port resets it and closing does not. The host therefore opens once and never reopens to change anything; the reopen after a ping timeout resets it again, and the session starts from the fresh hello.
- The probe's no-hello opens also reset a board; accepted for an experimental, off-by-default switch.
- **Scroll for a non-primary link.** A scroll-capable link that is not primary is sent `scroll on` at its own handshake (the fresh-session state is global, not per primary); it is corrected only when it becomes primary and the publisher resets. Its stream is ignored meanwhile.
- Several controllers: the modal lists all, only the primary drives.
