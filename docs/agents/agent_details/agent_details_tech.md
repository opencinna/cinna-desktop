# Agent Details — Technical Details

## File Locations

Shared
- `src/shared/agentDetails.ts`: targets, the view, error codes, `AgentDetailsTheme` / `isAgentDetailsTheme`, `AGENT_DETAILS_CSP`, `AGENT_DETAILS_FRAME_SANDBOX`, `AGENT_DETAILS_FRAME_HOST_PREFIX` (`det-`), `MAX_AGENT_DETAILS_BYTES` (1 MiB), `AGENT_DETAILS_FILES` (HTML first), `agentDetailsTargetKey`.

Main (hub core, no Electron)
- `src/main/services/agentDetails/agentDetailsService.ts`: `createAgentDetailsService(deps)`, `parseAgentDetailsTarget`, `agentDetailsPath`, `parseAgentDetailsBody`.
- `src/main/services/agentDetails/agentDetails.ts`: the production wiring, and `installAgentDetailsLocalFiles(reader)` for the host's file reader (default: `unsupported`, so the plain-Node hub shows no folder Details).
- `src/main/services/htmlPreview/agentDetailsFrameServer.ts`: `createAgentDetailsFrameServer`, `stripMetaRefresh`, `retargetWebLinks`, `ensureViewportMeta`.
- `src/main/services/htmlPreview/agentDetailsTheme.ts`: the C6 theme transform, `applyDetailsTheme(html, theme)` → `{ html, colorScheme }`, `effectiveColorScheme`, `insertAtHeadStart` (shared with the viewport rule). Fixtures shared with core web and mobile in `htmlPreview/fixtures/agent-details-theme/` (README has the expected outcomes).
- `src/main/services/htmlPreview/htmlStartTags.ts`: `scanStartTags(html, { rawText? })`, `applyEdits`, `attributeValue`, the tokenizer every Details rewrite stands on (see The frame host).
- `src/main/services/agentFiles/agentFileService.ts:readReservedFile()`, with `pathIn` on `fileSource.ts`, `hostFolderSource.ts` and `vaultFileSource.ts`.
- `src/main/auth/cinna-oauth.ts`: `CinnaEndpoints.agent_details`.

Main (desktop host)
- `src/main/ipc/agent_details.ipc.ts`: the three handlers.
- `src/main/host/desktop/htmlPreview.ts`: `agentDetailsFrameServer`, host routing, the navigation handler.
- `src/main/host/desktop/htmlPreviewGuards.ts`: `isAgentDetailsUrl`, `detailsExit`, and the `det-` branches of `mainFrameNavigation` and `previewFrameNavigation`.
- `src/main/index.ts`: installs `agentFileService.readReservedFile` as the local reader.

Preload: `window.api.agentDetails` (`get`, `openFrame`, `releaseFrame`).

Renderer
- `src/renderer/src/hooks/useAgentDetails.ts`: the query, key `['agent-details', profileId, targetKey]`, refetched on every mount.
- `src/renderer/src/components/agents/AgentDetailsButton.tsx`, `AgentDetailsModal.tsx` (also `agentDetailsShown`, `AGENT_DETAILS_TEXT`).
- Placement: `CatalogItemViews.tsx` (`CatalogItemTile` footer, first in the row for agents and never for skills, keyed by item uuid with `overlayAttrs` marking its modal as catalog UI; detail header; version rows), `AgentPickerModal.tsx` (each catalog card's footer, left of Install), `ExternalAgentPage.tsx` (the `ExternalAgentHeader` component, immediately left of Settings / Start chat, only when `remoteTargetType === 'agent'` and `remoteTargetId` is set; the page keys the whole header once by profile and agent, so the button gets no key of its own — a second keyed sibling in the header collides with it and leaves a stale Details button after an agent switch; `ExternalAgentPage.header.test.tsx` pins one button per switch) and `local/LocalAgentPage.tsx` (header, folder and vault agents, `local` target keyed by agent id). The ⋯ menus (`ExternalAgentActionsMenu.tsx`, `local/AgentActionsMenu.tsx`) and the vault Description card (`VaultOverview.tsx`; `DescriptionCard` has no `extraActions` any more) carry no Details.
- Every placement mounts its own `useAgentDetails` through `AgentDetailsButton`, so each agent tile in a list is one `agent-details:get` on mount (the query is per target key and the main cache revalidates by ETag). The picker's outside-click handler ignores clicks inside `[data-agent-details-modal]`; the modal is portaled out of the picker's card.

## IPC Channels

| Channel | Direction | Payload | Result |
|---|---|---|---|
| `agent-details:get` | renderer → main | `AgentDetailsTarget` | `{ ok: true, details }` / `{ ok: false, code, message }`; `details` never holds HTML |
| `agent-details:open-frame` | renderer → main | `AgentDetailsTarget`, theme (`light`\|`dark`, the resolved app theme) | `{ ok: true, token, url, colorScheme }` / failure; any other theme value is `unavailable` |
| `agent-details:release-frame` | renderer → main | token | `{ success: true }` |

Failures are data (codes `unsupported`, `not_found`, `unavailable`); a thrown error would lose its code in transit. `get` and `open-frame` require user activation. The profile id is read once per call, so a switch mid-call cannot bind a page to the next profile.

## Services & Key Methods

- Remote reads: `GET /api/v1/catalog/items/<uuid>/details[?revision_number=N]` and `GET /api/v1/agents/<id>/details`, through `cinnaSend` for the profile. `revision_number` below 1 is never sent (core answers 422). Cache: per `profileId|path`, at most 64 (`MAX_AGENT_DETAILS_CACHE`), `If-None-Match` on repeat, a 304 reuses the entry, a 404 deletes it. The discovery document is asked per call (successes cached by `cinna-oauth`); a failed discovery means no button and is not remembered.
- `parseAgentDetailsBody`: strict; `generated` must be markdown, `etag` a non-empty string, anything else is `unavailable` and logged without content.
- Local reads: `getLocal` reads the two files through `readReservedFile(agentId, rel, maxBytes)`. `agent_not_found`, `unsupported` and `invalid_input` are `not_found`; `locked` is `unavailable` ("Unlock the vault…"); `not_found`, `not_a_file` and `credential_file` count as absent.
- `htmlFor(target, profileId)`: the HTML the last `get` read (at most 16, `MAX_AGENT_DETAILS_HTML`), else a fresh read; a non-HTML answer is `not_found`.
- `readReservedFile`: needs a source that previews and has `pathIn` (host folder, vault); requires the stat to be `inside` the agent folder, a file, not a credential file; reads whole; refuses a file that grew while read.

## The frame host

- `cinna-preview://det-<48 hex>/` serves one document and answers 404 for every other path, method other than GET/HEAD gets 405. At most 16 tokens (`MAX_AGENT_DETAILS_FRAME_TOKENS`), oldest dropped. A token requested under another profile is deleted.
- Headers on every response: the details CSP (`default-src 'none'; style-src 'unsafe-inline'; img-src data:; font-src data:; base-uri 'none'; form-action 'none'`), `Cache-Control: no-store`, `Referrer-Policy: no-referrer`, `nosniff`. Core also puts the policy in a meta tag; the header is the desktop's own, so a page cannot depend on it.
- Every rewrite finds tags with `scanStartTags` (`htmlStartTags.ts`), a linear pass over the browser tokenizer's start-tag rules: comments (closed by `-->` or `--!>`), `<!…>`/`<?…>`/`</`+non-letter bogus comments and end tags skipped; `script` (with its escape states)/`style`/`textarea`/`title`/`xmp`/`iframe`/`noembed`/`noframes` contents reported as a body, not markup; ASCII-only lower-casing, so indexes never drift; nothing after `<plaintext>`; a tag cut off by the end of the page is no tag; a quote inside a bare value (`content=it's`) and a `/` in one (`href=https://x/`) are value characters. No regular expression: tag patterns either backtracked exponentially on a tag that never closes (`<a a=b/a=b/…` froze main at register time) or read `it's` as a quoted run and swallowed the tags after it (a refresh let through, or the whole page deleted).
- `stripMetaRefresh` removes `<meta http-equiv="refresh">` at register time (and again after the theme step, whose meta removal could join text into one), tolerant of case, quoting, attribute order and numeric character references (the first `http-equiv` counts; out-of-range references read as U+FFFD). Three passes, union of what they find: `scanStartTags` with raw-text bodies, the same reading them as markup (inside `<svg>`/`<math>` a `title` or `style` is an ordinary element, so `<svg><title><meta http-equiv=refresh>` is live), and every literal `<meta` read on its own (`contextFreeMetaTags`: once bounded by the next `<meta`, once unbounded without overlap), for any context the scan misreads. A removed tag becomes `<!---->`, so `<<meta …>meta http-equiv=refresh …>` cannot re-form. It is a belt: the sandbox (no automatic features) and the navigation guard are the enforcement.
- Escape inside the frame (cross-origin, no script) never reaches the app's document: `guardPreviewFrames` watches `before-input-event` and, when `isDetailsFrameEscape` (a keyDown Escape while `webContents.focusedFrame` is a `det-` URL), sends `AGENT_DETAILS_ESCAPE_CHANNEL`; the modal subscribes through `window.api.agentDetails.onEscape`.
- A refused or failed load in any subframe is not a renderer failure: `isRendererLoadFailure` (`host/desktop/rendererFailure.ts`) counts the main frame only, so `did-fail-load` from a Details or preview frame is logged as `subframe-load-failed` (code and scheme, never the URL) with no dialog and no exit.
- A `_top` navigation from a Details page can never reach the app itself: `mainFrameNavigation` returns `open-external` for `https:` and blocks everything else, the app's own dev-server and `file://` URLs included (covered in `htmlPreviewGuards.test.ts`).
- `retargetWebLinks` then sets `target="_top"` on every `https:` `<a>`/`<area>` (replacing its own target). A subframe `https:` load is refused by the app window's CSP before `will-frame-navigate` fires, so a plain link would leave an error page; a `_top` navigation inside a click reaches `mainFrameNavigation`, which sends it to the browser. Fragment links stay in the frame.
- Theme (C6), applied last at register time (after the viewport tag for a folder agent's file): the page is dark-capable when `prefers-color-scheme`, `color-scheme` or `light-dark(` (any case) occurs in a `<style>`'s contents or a `style`/`media` value, or it has a `<meta name="color-scheme">` (amended 2026-11-27: body text, `href`s and comments outside a style do not count); it is decided on the final page text; else `effective = light`. In `<style>` contents and `media` attribute values, `(prefers-color-scheme: X)` becomes `(min-width: 0px)` for the effective scheme and `(max-width: 0px)` for the other (valid features, so `not` and lists still evaluate; the bare `(prefers-color-scheme)` stays). In `<style>` contents and `style` attributes a `color-scheme` declaration counts only after the start, `{`, `;`, whitespace or a comment's end, with a keyword-only value followed by `!`, `;`, `}` or the end (core's reference pattern, `SCHEME_DECLARATION`), so text in a CSS comment or string is never rewritten; a value naming both `light` and `dark` becomes the effective scheme, and a single-scheme value (`only light`) is the author's and stays. Every `<meta name="color-scheme">` is removed and one with the effective scheme goes in directly after the CSP meta (first in `<head>`, made if missing, without one). Only `media`/`style` values, `<style>` bodies and color-scheme metas of tags `scanStartTags` finds are edited, so text, comments, other raw-text bodies and other attributes keep their bytes; `<noscript>` is markup, since it renders in a frame without scripts. `register(..., { theme })` returns `colorScheme`; without a theme the page is served untransformed.
- Frame background: `DETAILS_FRAME_BACKGROUND` in `AgentDetailsModal.tsx` — `--color-html-page` (white) for a light page, `--color-bg` (the dark theme's page surface, `#0f0f0f`) for a dark one. The iframe also carries CSS `color-scheme: <scheme>` (and `data-color-scheme`): without it Chromium paints its own opaque canvas (#121212 for a dark page) over the element background when the schemes differ. The E2E `C6 local` test reads the composited pixel under fixture A (no background) and expects `--color-bg`.
- Theme change: `DetailsFrame` reads `useUIStore` `theme` and asks for a new frame on change (releasing the old token in the effect cleanup). Only a new target or a Retry drops the body to the loading state. On a theme change the new frame is mounted untitled, `aria-hidden`, `inert` and at `opacity-[0.01]` (Chromium may skip rendering an `opacity: 0` frame) over the current one; on its `load` (or after `DETAILS_FRAME_SWAP_FALLBACK_MS`, 2 s) it is drawn fully, and two animation frames later the current one is removed. Every frame is `absolute inset-0` in a `relative` body from mount to removal, and the pending element is rendered after the shown one, so promotion never moves (and reloads) it. Known: on about a third of swaps one compositor frame (~16 ms) shows the new frame's bare background as the old one is removed (measured by screencast; was a ~170 ms blank on every swap). A pending frame from an earlier theme is dropped when another change starts, since its token is released. A theme change that fails keeps the page shown, with no error. `nativeTheme.themeSource` is never set (a possible follow-up for the other HTML previews).
- Iframe sandbox: `allow-top-navigation-by-user-activation` only (no scripts, no same origin, no popups, no forms), `referrerpolicy="no-referrer"`, keyed by URL so a new page is a new frame.
- Routing: `handlePreviewRequest` sends `det-` hosts here, beside the file preview, `art-` and `dash-` hosts.
- Navigation: `previewFrameNavigation` returns `open-external` for `https:` and `block` otherwise once a frame is on a `det-` URL, and `block` for any frame under one; `mainFrameNavigation` does the same for a top navigation initiated from one (a plain `http:` link is blocked, unlike an ordinary preview's). The handler in `htmlPreview.ts` opens an `open-external` verdict through the same one-open-per-click gate as the file preview.

## Configuration

- Discovery flag `agent_details` (a number, at least 1) in the server's discovery document.
- No settings and no new env vars.

## Security

- The renderer never holds publisher HTML or core's content beyond markdown; frame tokens are random, profile-bound and bounded.
- A folder agent's file is read only inside its folder, never a credential file, never with a consent prompt.
- Logs carry the kind and status, never the content.

## Tests

- `agentDetailsService.test.ts`, `agentDetailsFrameServer.test.ts`, `htmlStartTags.test.ts`, `agentDetailsTheme.test.ts` (every C6 fixture A–F × light/dark, whole-output comparisons, plus edges), `htmlPreviewGuards.test.ts` (det- cases), `agentFileService.test.ts` and `vaultFileSource.test.ts` (reserved files), renderer `AgentDetailsModal.test.tsx` (theme sent, background per scheme, a theme change swaps frames without a spinner), `AgentPickerModal.test.tsx` (Details left of Install only for an item with a page; a click or Escape inside the modal closes only the modal), `CatalogBrowserModal.test.tsx` (tiles), `local/AgentActionsMenu.test.tsx` (the menu no longer offers it), and `utils/catalogItems.test.ts` (`catalogShownVersion`).
- E2E `e2e/specs/agent-details.spec.ts`: `C6 local` (fixtures A and C as folder agents' files, Dark → Light with the modal open; `CINNA_E2E_SHOTS_DIR=<dir>` saves screenshots) and a `C6 core` step in the core-backed test (publisher's page Dark then Light).
