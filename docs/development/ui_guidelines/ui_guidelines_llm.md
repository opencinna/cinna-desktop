# UI Guidelines — LLM Reference

Project-specific UI conventions for the Cinna Desktop renderer. This is an LLM-targeted reference — concise patterns only, skip standard React/Tailwind knowledge.

This file is about what things look like. How a screen *behaves* — what may move while the user types, what goes above the fold, when a banner is allowed, how a destructive action confirms — is in [UX Rules](ux_rules.md), which the `cinna-desktop-ux-reviewer` agent enforces.

## Color System

All colors use CSS variables `var(--color-*)` defined in `src/renderer/src/assets/main.css` inside `@layer base`. Never hardcode color values.

| Variable | Usage |
|----------|-------|
| `--color-bg` | Page background |
| `--color-bg-secondary` | Card backgrounds |
| `--color-bg-tertiary` | Badges, table headers, active menu items |
| `--color-bg-hover` | Hover states |
| `--color-border` | Borders, dividers |
| `--color-text` | Primary text |
| `--color-text-secondary` | Secondary text, data values |
| `--color-text-muted` | Labels, placeholders, inactive elements |
| `--color-accent` / `--color-accent-hover` | Primary actions, links, active indicators |
| `--color-danger` | Destructive actions, errors |
| `--color-success` | Connected status, valid states |
| `--color-warning` | Default star, awaiting-auth status |
| `--color-send-queued` | The composer's Send while a turn runs (joins that turn or its queue); idle Send stays `--color-success` |

Custom CSS must go inside `@layer base` in `main.css` (otherwise it overrides Tailwind v4 utilities). The one exception is the brand overrides, which go in `@layer brand` (see "Brand layer" below).

A hand-written `backdrop-filter` lists `-webkit-backdrop-filter` **first** and the standard property after it. The build's CSS optimizer (lightningcss, run by `@tailwindcss/vite` on build only) keeps just the last of the pair, and Chromium ignores the prefixed one — so with the standard property first, every hand-written blur in `main.css` (`.app-sidebar`, `.app-popover-surface`, `.sidebar-tab`) shipped as no blur at all while looking right in `npm run dev`, and a menu showed the card under it sharp through its 10% alpha. Tailwind's `backdrop-blur-*` utilities are emitted correctly and need nothing.

### Brand layer

A Cinna server can publish a brand theme that recolours the app for every profile signed in to it. The cascade layer order is declared at the top of `main.css`, before Tailwind's import: `@layer theme, base, brand, components, utilities;`. The order:

- `base` holds the stock `--color-*` values and the stock mesh background.
- `brand` comes after `base`, so a brand beats the stock values.
- `components` and `utilities` come after `brand`, so a Tailwind utility still beats both.

The brand sheet is generated at runtime into `<style id="brand-theme">` (`utils/brandThemeCss.ts`, mapping from `shared/brandTheme/roleMap.ts`). Its rules key on `[data-brand]` on `<html>`, and both are removed when there is no brand. The built CSS hoists layers in order of first appearance, so the sheet's `@layer brand` lands in the declared slot.

- **A new `--color-*` variable must go into `roleMap.ts`**, either mapped from a role or on the derived list. `roleMap.test.ts` fails otherwise.
- **A literal colour that stands in for a surface needs a static `[data-brand]` override.** This covers a hand-written `rgba(…)` or `#…` in `main.css` that assumes the stock palette or mesh. Put the override in the `@layer brand` block at the end of `main.css`, taken from the roles (`color-mix(in srgb, var(--color-bg-secondary) 82%, transparent)`, `var(--color-border)`). Relative tints such as a low-alpha white or black overlay, and shadows, can stay as they are.
- **Under a brand the stock mesh never shows.** The sheet sets the body's `background-image` per mode to the brand's image, or to `none` (a flat `--color-bg`).

- **The text caret is styled globally** (`caret-color` and the `caret-soft-fade` animation, guarded by reduced motion and Extra UI animation, in `main.css`; `utils/caretFade.ts` keeps it solid while typing). Do not set `caret-color` on an individual field, and do not add a `:focus` `animation` to a text field without knowing it replaces the caret's. CSS cannot change the caret's width in this Chromium. See [Appearance (tech)](../../ui/appearance/appearance_tech.md#renderer-components).

## Surface Materials

A flat fill on every surface reads as white on white in the light theme and as one grey slab in the dark one. Each surface takes one of four materials, decided by what it is, not by taste. All four live in `main.css`.

| Material | Where | Class |
|----------|-------|-------|
| **Glass scrim** | Behind every modal | `app-modal-scrim` on an `absolute inset-0` sibling *before* the panel |
| **Glass panel** | A modal's own frame: header, body padding, side panels, footer | `app-modal-panel` with `rounded-xl border` (it brings its own tint, border colour, highlight edge and shadow; add no `bg-*` or `shadow-*`) |
| **Solid** | What sits on a glass panel and is acted on or read closely: cards, buttons, inputs, badges, a terminal, an iframe | The `--color-bg*` tokens; `app-modal-well` for a solid content well with its border |
| **Ambient** | An inline block in the transcript that asks the user something: a question (`AskUserQuestionBlock`), a permission request (`PermissionRequestBlock`) | `ambient-block`, `data-tone="ask"` / `"permission"` while it waits (no tone once settled), `style={ambientMeshStyle(seed)}` |

- **A modal is glass by default.** Solid is the exception for what sits on it, the way the Agent Status overlay draws solid agent cards on a frosted frame. Run Script (terminal in an `app-modal-well`), File Preview, Artifact Preview and Answer Questions are built this way. Floating layers inside a modal, like File Preview's Contents panel over the body, take `app-popover-surface`.
- **The scrim is the panel's sibling, never its parent.** A parent with a `backdrop-filter`, `filter`, `opacity` below 1 or a mask becomes the panel's backdrop root, and the panel's blur then sees nothing.
- **Ambient is for blocks that ask, not for every block.** Tool rows, code blocks and message bubbles stay plain. A mesh on everything is noise, and the blocks that need the user stop standing out. `ambient-block` is static gradients (no blur, no animation) so it costs nothing while the chat streams. `ambientMeshStyle` (`components/ui/ambientMesh.ts`) only shifts the cloud positions from a stable seed (the question text, the request id), so two blocks in a row are not stamped copies. Keep the tone border on the block: the mesh sits behind the content and never replaces the border.
- **Older modals still use the solid shell** (`bg-black/25` scrim + `bg-[var(--color-bg-secondary)]` card). Move one to the glass materials when you next touch it; never build a new modal on the old shell.

## Typography — two scales, chosen by surface

Cinna has **two** type scales, and picking the wrong one is the most visible way a screen goes wrong: it renders a step or two smaller than the screen beside it and reads as a different application. The scale is decided by *where the surface lives*, never by how much content it has.

### Settings scale — every tab under Settings

Settings is a reading surface: the user arrives to decide something, reads a sentence, and acts once. It is set at a comfortable reading size.

| Class | Usage |
|-------|-------|
| `text-base font-semibold` | The page title (`SettingsPage`'s `h1`) |
| `text-[14px] font-semibold uppercase tracking-wider text-[var(--color-text-muted)]` | Section title (`SettingsSection`) |
| `text-[14px] font-medium` | Card title, setting label, the name of a listed item |
| `text-[13px]` | Descriptions, hints, sub-lines, status detail, button labels |
| `text-[12px]` | Monospace paths and values, chips, secondary metadata |
| `text-[11px]` | Badges (Home, Added folder, Guest, Active) |

**`text-xs`, `text-[10px]` and `text-[9px]` do not belong on a Settings surface.** They are the app-chrome scale below; a settings section written in them is the defect this table exists to prevent.

### App-chrome scale — sidebar, agent pages, chat, jobs, tray

These are density-first: many rows on screen at once, scanned rather than read.

| Class | Usage |
|-------|-------|
| `text-xs` / `text-[11px]` | Row titles, button labels |
| `text-[10px]` | Labels, status text, metadata, descriptions |
| `text-[9px]` | Badges |

### Dialogs built on `DialogShell` — the Settings scale

The sharing and publishing dialogs (`DialogShell` in `agents/local/sharing/ShareDialogs.tsx`: Share with the team, Share with a person, Publish a skill, Remove sharing, Publish to Cinna, Finish setup, Improvement request) are reading surfaces too, and one of them embeds the People list. They run at the Settings scale: title `text-base font-semibold`, body, labels, fields and buttons at 13, a heading inside the dialog at 14 medium, mono values at 12, badges at 11. Take the exported classes (`PRIMARY`, `SECONDARY`, `CANCEL`, `DANGER`, `FIELD_BASE`, `DIALOG_TEXT`, `DIALOG_LABEL`, `DIALOG_HEADING`, `DIALOG_NOTE`, `DIALOG_CODE`) rather than spelling sizes; `CHROME_PRIMARY` / `CHROME_SECONDARY` are for a chrome surface outside them (the Bring together banner).

### Reusable dialog parts

Build a sharing or publishing dialog from these rather than restating their rules (the rules they carry are in `ux_rules.md`):

- **`DialogFooter`** (`ShareDialogs.tsx`) — buttons right-aligned, then the error or notice under them at full width, rendered only when there is one. `DialogShell` pins a centred dialog's top once shown and caps its height with the body scrolling, so a refusal grows the dialog downward and moves nothing above it. `ErrorLine`'s `hint` follows the error in the same paragraph, for a way out only a refusal calls for.
- **`MakePublicButton`, `WhoCanUseHeading`, `useEveryoneFocusHandOff`, `ChosenPeopleList`** — the first-share audience: a **Make public** button (globe) in a "Who can use it" heading, then an Everyone row with an X at the top of the chosen list. The hook moves focus between the button and the X; the list ignores a second removal within 500 ms.
- **Field-variant `ManagedListPicker`** — a choice that sits among text fields (see Managed list).
- **`ManagedList role="radiogroup"` with `radio` rows** — a choice of one with descriptions.
- **`VisibilitySegments`** (`artifacts/VisibilitySegments.tsx`) — a short choice of audience as a bordered group of `aria-pressed` buttons with one muted line saying what the choice means. `scale="settings"` in dialogs, `"chrome"` in chat; `inert` (`aria-disabled`) while a change runs so focus stays on the clicked segment.
- **`usePopover` `aboveAnchorRef`** — opens a popover above a given element instead of over it (the artifact card's Share popover opens above the card).

### Which one am I writing?

If the file is under `src/renderer/src/components/settings/`, or renders inside `SettingsPage`, it is the Settings scale. A component shared by both — `AgentsRootGit` is one, rendered inside a settings row — takes the scale of the surface it renders *into*, and any reserved height it computes (`h-[2rem]` for two clamped lines) is written as a multiple of that scale's leading rather than as a measured pixel count, so the two cannot drift apart.

## Settings Section Pattern

**A settings tab is a stack of titled sections, not a stack of cards.** The section title is what a user scans for ("where do I set the engine path?"); a card is one setting, or one list, inside the answer. A tab of five unlabelled cards has no scannable structure and forces the user to read all of it to find one thing — that is the defect that produced this pattern.

Build a new tab from `src/renderer/src/components/settings/SettingsLayout.tsx`, and move an existing one over when you next touch it (Default → Agents, Features and Development are built on it and Local Development takes `SettingsInfoTip` on its own section titles; AI Credentials matches the scale and the shapes with its own markup):

| Export | What it is |
|--------|-----------|
| `SettingsSection` | `<section>` + uppercase muted title + optional section-wide `action`, wrapping `space-y-3` |
| `SettingsCard` | One setting: `rounded-lg border bg-[var(--color-bg)] p-4` |
| `SettingsRows` / `SettingsRow` | A card holding like rows, `divide-y`; `insetDividers` adds 16 px group insets and removes child horizontal padding. Features and Agents Runtime/Tasks use it; root lists retain full-width dividers |
| `SettingsLabel` / `SettingsInfoTip` | A control's label, with its explanation behind the (?) beside it (`info` prop; tip named `About <label>`, and a non-string label must pass `infoLabel`). `SettingsInfoTip` also works inside a modal `<dialog>`: it portals into the enclosing dialog, since one portaled to `<body>` would render behind the top layer, and its Escape closes the tip without closing the dialog |
| `SettingsToggleRow` / `SettingsSwitch` | `SettingsToggleRow` is one line in a `SettingsRows` list: label, (?) tip and switch; `id` is required so the label names the switch. `SettingsSwitch` is the bare switch (`role="switch"`, the Toggle Switch Pattern below) for a row you lay out yourself, such as the Run Script window's parameter form; give it an `id` and a `<label htmlFor>`. `SettingsInfoTip`'s popover carries `data-info-tip` so a modal built of plain elements can tell a press or Escape on it from its own |
| `SettingsHint` | One line of live value under a label (a path, what a choice resolves to) — never standing prose |
| `SettingsStatusRow` | A prerequisite as a dot + line + the one button that fixes it |
| `SettingsButton` / `SettingsAddButton` / `SettingsIconButton` / `SettingsBadge` | Bordered secondary action, dashed Add, icon-only row action, tag |
| `ManagedList` family (`components/ui/ManagedList.tsx`, not in `SettingsLayout`) | The compact list for a small working list inside a feature; see "Managed List Pattern" below |
| `settingsInputClass` | The shared input/select shell |
| `settingsDropdownRowClass` | Label left, compact select in the rightmost 33%; runtime credential, Open files with and task concurrency |
| `settingsControlRowClass` | Equal-width label/input columns; OpenCode Path |

Rules the primitives exist to enforce:

- **Name the sections after what the user came to change**, not after the data model: Agent Folders, Runtime and Tasks under Agents; Developer Tools under Local Development. Two or three per tab is normal; a tab needing seven is really two tabs.
- **A fact lives in the section that holds the control which changes it.** Developer Tools shows the resolved OpenCode version beside its path override; Agents Runtime keeps the selected-runtime status and retry beside its choice buttons.
- **The default-runtime choice buttons keep their arrangement.** Compact selects use the right-hand column; they do not replace the runtime buttons. Agent Folders uses a compact secondary Add an agents folder beside Rescan.
- **A section-wide verb (Rescan, Refresh) goes beside the section title**, as a labelled bordered button. It acts on everything in the section, so it belongs to the section, not to the first card; and a bare muted icon there is invisible until hovered (ux_rules rule 11).
- **Explanation behind the (?), status below the control, nothing reserved for nothing.** What a setting is for goes in the `SettingsInfoTip` beside its label, not in a paragraph under it. Under the control there is either a one-line status that is filled in every state (`min-h-[1lh]` on the element that carries the text size and leading, so slot and line cannot drift; copy that fits one line at 800px) or a message rendered only when it exists, last in the card. An empty `min-h` slot in the healthy state is wrong bottom padding, not a reservation (ux_rules rules 1 and 12). Rows that are only a label, a (?) and a switch go in one `SettingsRows` list, one line each.
- **`SettingsSection` and the Expandable Card Pattern compose.** A section whose content is a list of configurable items (AI Credentials, MCP Providers) puts expandable cards inside the section; the two are not alternatives.

## Managed List Pattern

For a **small working list inside a feature** — who has access to an item (People on a Sharing tab, a skill's Who can use), the people still being chosen in a Share or Publish dialog, a catalog item's versions. It is not for a top-level settings list of configurable items (AI Credentials, MCP Providers, Agents): those keep the Expandable Card Pattern, or `SettingsRows` when the rows are like and carry one control each. A managed list is rows of data you act on in place, not cards you open to configure; using cards there makes a ten-person list ten bordered boxes.

Anatomy (`ManagedList`, `ManagedListRow` and the parts beside them in `ui/ManagedList.tsx`; the look is `.managed-list*` in `main.css`):

- **One tinted surface** (`color-mix` of the text colour over whatever is behind it, so it reads on a page, in a card and on a glass dialog) with rows that have no borders of their own and a **hairline** between them. The hairline and its neighbour's go quiet around a hovered or confirming row so the tint is not cut in half.
- **Rows** are one or two lines: a leading column (`ManagedListAvatar` with initials, `ManagedListDot` for a state, or an icon), a title with muted `meta` after it (the meta truncates before the title), an optional muted second line (`sub`, mono if it is a path or id), and the row's controls at the end. A row is two-line by the props it is given, never by whether extra content is open now, so opening notes moves nothing beside them. A fixed value where others have a picker is a `ManagedListBadge`; `ManagedListSpacer` holds the control column where a row has none.
- **Controls are quiet until needed.** `ManagedListIconButton` is a borderless ghost button in `--color-text-secondary`; `ManagedListPicker` is the current value as text with a caret and no box, opening a menu whose options may carry a one-line description (what picking it means), opening on the current value, and described by the row's title for a screen reader; `ManagedListMenu` is the row's **⋯**, destructive item last in the danger tone. Menus are `ContextMenu` with `align="right"` so they hang from the trigger's right edge.
- **A destructive action asks in the row.** The row's `confirm` prop swaps its title and controls for the question, Cancel and the danger button: focus lands on Cancel, Escape is Cancel and goes no further (a dialog around the list stays open), the action button keeps its width while pending, and after Cancel focus returns to the ⋯ it came from. A removal where nothing has been sent yet (the people still being chosen) needs no confirm: its X removes at once.
- **Messages and the footer.** Loading, a failed read with its Retry and an empty list are one muted `ManagedListMessage` inside the same surface. A longer list is cut to a first few with `ManagedListFooterLink` (**Show all (n)** / **Show less**) under the surface. A list whose rows come and go inside a dialog takes a fixed-height scrolling `surfaceClassName` so nothing below it moves.
- **Two scales**, chosen by the surface the list renders into (see Typography): `settings` (the default: 14 title, 12 meta, 13 sub-lines and controls, 11 badges), which the sharing and publishing dialogs use too, and the denser `chrome` (11 / 10 / 10) for the Catalog dialog.
- **The picker has a field variant** (`variant="field"`, with a `label` as its accessible name): the same menu drawn as a bordered box the height of a text input, value left and caret right, for a choice beside other fields (Access in Share with a person, Start page in Publish). The field variant works outside a row and hangs its menu from the right edge. A list of choices of one is a `ManagedList role="radiogroup"` whose rows take `radio`: a ring mark that is filled when chosen (Publish as in the skill dialog). Rows take `titleMono` for a path or id, and the list and its confirm take `aria-busy` while a change runs.
- **Every button in a managed list's header carries an icon** (People: **Share** with a plus, **Make public** with a globe, whose spinner replaces the globe so the label never moves). The header is where a list's verbs sit beside its title, and a text-only button there reads as a caption.
- **The ghost icon button is a deliberate exception to `SettingsIconButton`'s bordered style.** A row of bordered icon buttons repeated ten times is noise. Rule 11 (a control must look like a control) is met by colour: the icon is secondary text against the muted meta beside it, tints under the pointer and while its menu is open, and always has a title and accessible name. Do not use it outside a managed list; a lone icon button on a settings card stays `SettingsIconButton`.

## Expandable Card Pattern

All settings cards (LLM providers, MCP providers, agents, chat modes, user accounts) follow the same structure.

### Card Container
```
rounded-lg border border-[var(--color-border)] bg-[var(--color-bg-secondary)] overflow-hidden
```

### Card Header (clickable)
- Entire header row is clickable to toggle expand/collapse
- `cursor-pointer hover:bg-[var(--color-bg-hover)] transition-colors`
- Layout: `flex items-center gap-2 px-4 py-2.5`
- Action buttons inside the header (toggle switch, delete, star) use `e.stopPropagation()` to prevent header click
- Chevron indicator: single `ChevronDown` icon with `transition-transform duration-200` and `rotate-180` when expanded (not two icons swapping)

### Animated Expand/Collapse
- Use `<AnimatedCollapse open={expanded}>` from `src/renderer/src/components/ui/AnimatedCollapse.tsx`
- Wraps the expanded content div
- Provides smooth 200ms height + opacity CSS transition
- Handles mount/unmount of children (only renders when visible)
- Ends its transition only on its own wrapper's `transitionend`: a child's transition (a row's hover colour) bubbles up and is ignored, else it would cut the expand/collapse short
- Never use conditional rendering `{expanded && (...)}` for card content — always use `AnimatedCollapse`

### Expanded Content
```
border-t border-[var(--color-border)] px-4 py-3 space-y-2.5
```
(or `space-y-3` for forms with more sections)

## Chat Collapsible Block Pattern

Used for expandable blocks inside the chat conversation (ThinkingBlock, ToolNarrationBlock) — distinct from the settings Expandable Card Pattern. Optimised for a lightweight, uncluttered chat interface.

### Key difference from settings cards
Settings cards always show border + background. Chat collapsible blocks are **visually flat when collapsed** — no border, no background — only a small header row. The card appearance fades in on expand and fades out on collapse.

### Outer container
```
rounded-lg border transition-colors duration-200
  collapsed: border-transparent bg-transparent
  expanded:  border-[var(--color-border)]/60 bg-[var(--color-bg-secondary)]/40
```

### Header (always visible)
- Button: `w-full flex items-center gap-1.5 px-2.5 py-1.5 text-[11px]`
- Text: `text-[var(--color-text-muted)] hover:text-[var(--color-text-secondary)]`
- Chevron: `ChevronRight` size 11, `transition-transform duration-150`, `rotate-90` when expanded
- Streaming indicator: pulsing `w-1 h-1` accent dot

### Body (conditional render)
- Content appears/disappears via `{expanded && (...)}` (not AnimatedCollapse — chat blocks use simple conditional render for minimal overhead)
- Markdown body at `opacity-80` (thinking) or `opacity-90` (tool narration)

### When to use
- Chat conversation blocks that should recede when not actively viewed
- Any expandable element in the message stream where visual noise should be minimised
- Do NOT use for settings cards — those use the Expandable Card Pattern with AnimatedCollapse

## Form Input Pattern

Standard input/select class across settings forms — `settingsInputClass` in `SettingsLayout.tsx`:
```
w-full rounded-md border border-[var(--color-border)] bg-[var(--color-bg-secondary)] px-2.5 py-1.5
text-[13px] text-[var(--color-text)] focus:border-[var(--color-accent)] focus:outline-none
```

The input's background is one step *up* from its card: on a `--color-bg` card use `bg-[var(--color-bg-secondary)]`; inside a `--color-bg-secondary` card (the expandable cards) use `bg-[var(--color-bg)]`. An input that matches its card has only its border to say it is an input.

Labels: `text-[14px] font-medium text-[var(--color-text)]` (`SettingsLabel`), with the explanation behind a `SettingsInfoTip` beside it and, where there is a live value to show, one line at `text-[13px] text-[var(--color-text-muted)]` (`SettingsHint`) under it. Inside a dense expandable card, a compact label — `block text-[12px] text-[var(--color-text-muted)] mb-0.5` — is the variant.

## Button Layout Rules

### Footer Buttons (forms and card actions)
- Always right-aligned: `flex justify-end gap-2`
- **Button order (left to right)**: least important to most important
  - Cancel / dismiss (text-only style)
  - Secondary actions like Test, Disconnect (bordered style)
  - Primary action like Save, Create, Connect (accent-filled style)
- The **most important action is always the rightmost** button

### Button Styles

| Type | Classes |
|------|---------|
| Primary | `bg-[var(--color-accent)] hover:bg-[var(--color-accent-hover)] text-white` |
| Secondary | `border border-[var(--color-border)] text-[var(--color-text-muted)] hover:text-[var(--color-text)]` |
| Cancel/text | `text-[var(--color-text-muted)] hover:text-[var(--color-text-secondary)]` |
| Destructive | `bg-red-500 hover:bg-red-600 text-white` |
| Link-style | `text-[var(--color-accent)] hover:text-[var(--color-accent-hover)] font-medium` |

All buttons: `px-3 py-1.5 rounded-md font-medium transition-colors`, at `text-[13px]` on a Settings surface and `text-xs` on the app-chrome scale.

Primary and destructive buttons use `text-white`, never `text-[var(--color-on-accent)]`: that token is **dark** in the light theme (`#1a1a1a`), so an accent-filled button styled with it comes out blue with dark text while every settings button is blue with white text. `--color-on-accent` is for the accent-tinted chips and popup highlights that use it today, not for filled buttons.

`ui/buttonClasses.ts` holds the header-size buttons for cards that act like the agent header (the Inbox message card, the message send-approval card): `HEADER_BUTTON` (secondary) and `HEADER_PRIMARY`, and the split button, `SPLIT_*` bordered and `SPLIT_PRIMARY_*` accent-filled, whose chevron opens the other steps as a menu (`MENU_ITEM_DISABLED`, `SEPARATOR`). They disable through `aria-disabled`, so a busy button keeps its focus and title. Use the primary split when one step is the point of the card and the rest must not sit beside it.

Disabled: `disabled:opacity-30 disabled:cursor-not-allowed` (or `disabled:opacity-50` for less critical)

### Inline Action Buttons (icon-only in card headers)
- `p-1 rounded transition-colors`
- Delete: `hover:bg-[var(--color-danger)]/20 text-[var(--color-text-muted)] hover:text-[var(--color-danger)]`

### Composer Notice Buttons
A composer notice row (`ComposerNoticePanel.tsx`) is one line, and its message keeps the width (ux_rules rule 20). Build its controls from the panel's own exports, not hand-drawn buttons:
- **`NoticeButton`** — the one labelled action: a verb and at most one short word, with a size-12 lucide icon in front. Long names go in the sentence or the `title`.
- **`NoticeSplitButton`** — when the row has an alternative: the primary half (`+ Add`, `Update to v3`) with a chevron half that opens the other choices as a menu below-right. The menu is opaque (`bg-secondary`, border, `shadow-xl`), not `app-popover-surface`, because it sits over the composer. The chevron's `moreLabel` must not be the name of a menu item.
- **The details toggle** — an icon-only chevron (`notice.detailsName` gives its `aria-label` and `title`, e.g. *Show 3 more findings*), styled as the ×. Never a text link on the line. Open, it shows the row's full sentence.

### Preview Modal Header Controls
- **Every control in a preview modal's header is 26 px tall with `rounded-lg` corners**, the height of the agent chip under the composer: labelled actions (Run…, Contents), icon buttons (Filter, Download, ⋯, Close) and segmented toggles (Tree / Table, Rendered / Source). The card-header `p-1` size above made them a step smaller than the chips the user just left.
- Build them from `src/renderer/src/components/ui/modalHeader.ts` — `MODAL_HEADER_ACTION`, `MODAL_HEADER_ICON` (14 px icon), `MODAL_HEADER_SEGMENTS` around `MODAL_HEADER_SEGMENT` buttons — and add only the colours. Used by File Preview, Artifact Preview and the file ⋯ menu's trigger.

### Activity Behind the Button

A button whose work is still going on behind it shows that, whether or not its surface is open: add `app-button-running` to the button (`main.css`). It fills the button with the accent, moves a lighter band across it and circles a white light around its border, on a 2.4 s loop, with `--color-on-accent` text. Under reduced motion only the filled accent stays.

- **Use it for** long-running work the user can walk away from, while it runs and only then. A chat turn behind the dashboard's Chat button is the first use (`DashboardView.tsx`).
- **Scope it to the button's own work.** The dashboard's Chat button answers for that dashboard's chats, not for any chat in the app. Pressing it opens the panel as usual, which may be on another of those chats.
- **It adds to the button; it replaces nothing.** The button keeps its label, size, name and click, and takes `aria-busy` while running. The style outranks the button's other states, so a pressed toggle looks the same while running; `aria-pressed` stays true.
- **It is a functional signal, not ambient decoration** (ux rule 16): it runs while the user is active and with Extra UI animation off.
- **Not for brief waits.** A save or a refresh is a spinner inside the button (ux rule 1).
- **Read the state without re-rendering the page.** Select only the answer from a polled list, as `useDashboardChatRunning` does: list rows hold dates, so every poll is a new list.

## Undo toast

A step that can be taken back whole (chat to Trash, job delete, message archive) calls `showUndoToast(message, undo)` from `stores/toast.store.ts` instead of opening a confirm; the rule is `ux_rules.md` §5. The toast's button is the composer action size (`h-7`, `rounded-lg`, `text-xs`), stays 8 s, pauses on hover and while it runs, and a failure of the step or of the undo is an error toast. Details in [App Shell tech](../../ui/app_shell/app_shell_tech.md).

## Toggle Switch Pattern

One switch visual in the app (ux_rules rule 14), defined once in `ui/SwitchTrack.tsx` in two sizes: `md` (36×20, the settings switch) and `sm` (28×16, the same switch scaled to a menu row or a compact line inside a modal). On is `--color-accent`, off is `--color-border`, the thumb is white. Never hand-draw a track and thumb.

- **`SettingsSwitch`** (`settings/SettingsLayout.tsx`) — the whole control: a `role="switch"` button named by a `<label htmlFor={id}>`. Use it, or `SettingsToggleRow`, whenever a label sits beside the switch.
- **`MenuSwitchItem`** (`ui/MenuSwitchItem.tsx`) — a boolean inside a menu: the whole row is the control (`role="menuitemcheckbox"`) with the `sm` switch at its right edge. Optional `icon` (a leading decorative glyph), `description` (a muted second line) and `status` (a glyph before the switch plus its sentence, read as part of the row's description, since the row is named by its label alone).
- **`switchTrackClass(checked, size)` / `switchThumbClass(checked, size)`** — the visual alone, for a button you keep yourself because it needs more than `SettingsSwitch` offers: an `aria-label` instead of a label (card headers, the schedule switch), `e.stopPropagation()` in a clickable header, a `title`, or an extra state such as `AgentCard`'s danger ring after a failed toggle. Add disabled styling (`disabled:opacity-50`) after the track class; never override its colour.
- **`<SwitchTrack checked size>`** — the visual as an `aria-hidden` decoration, for a row that is itself the control.

## Menus that cascade

`ui/ContextSubmenu.tsx` — `ContextSubmenuItem` is an item of a `ContextMenu` that opens a submenu beside it, as an OS menu does; the parent menu stays open. Use it for a list that would not fit as flat items (the agent chip's **Addons**), never a second menu opened from a button. It also works inside a `usePopover` menu (the agent page's ⋯ menu, whose **Open in** is one), because the submenu's surface stops `mousedown`, so a press inside it is not an outside click for the popover that holds the parent.

- **Placement** (`submenuPosition`, pure): right of the parent, lapping its edge by `SUBMENU_OVERLAP_PX` (4) so the two read as one cascade; flipped to the left, lapping the same, when the right has no room; top at the item's, clamped 8px inside the window.
- **Opening and closing.** A pointer rest of `SUBMENU_DELAY_MS` (150) over the item, a click, or ArrowRight / Enter / Space opens it (the keyboard puts focus on its first item; a hover does not). It closes when the pointer rests on another item of the parent for the same delay (a diagonal move toward the submenu does not close it), on ArrowLeft or Escape inside it (focus returns to the item) and with the parent. Escape inside a submenu closes that submenu only.
- **One menu tree.** `ContextMenu` provides `ContextMenuTreeContext`; a submenu registers its portaled surface, so a press, a key or a focus move inside it is not "outside" the menu and only a press outside the whole tree closes it. Build a nested menu on it rather than a second `ContextMenu`.
- **Roles.** The item is `menuitem` with `aria-haspopup="menu"` and `aria-expanded`; the submenu is `role="menu"` named by `label`. The chevron is the caller's, in `trigger`; `surfaceClassName` sets the submenu's own width (a menu does not resize while it is read, so fit it to its widest item).
- A step in it that needs an answer (the Addons switches' confirm) is asked in a dialog held **above** the menu, which closes first, so the dialog outlives the menu (ux_rules rule 5); a destructive-looking step undone in place uses `ConfirmDialog`'s `tone="neutral"`.

## Status Indicator Pattern

`Circle` icon (size 6) with `fill-current` and dynamic color class:
- Connected/enabled: `text-[var(--color-success)]`
- Disconnected/disabled: `text-[var(--color-text-muted)]`
- Error: `text-[var(--color-danger)]`
- Awaiting auth: `text-[var(--color-warning)]`

## Settings Page Structure

Settings page at `src/renderer/src/components/settings/SettingsPage.tsx`.

### Tabs (sidebar menu items)
Default group: `chats` | `llm` | `local-agents` | `local-dev` | `mcp` | `accounts` | `features` | `development` | `trash`.
Profile group: `profile-chats` | `profile-llm` | `profile-agents` | `profile-catalog` | `profile-sync`.
The `local-agents` tab is labeled Agents and configures local folders/runtime/tools; `profile-agents` is also labeled Agents and controls server visibility/sync. Direct connections use their agent pages. The authoritative list is `sectionTitles` in `SettingsPage.tsx`; each tab renders one `*SettingsSection` component.

### Two shapes of tab
1. **A list of configurable items** — AI Credentials, MCP Providers, Chat Modes, User Accounts. Expandable cards plus a dashed Add button that toggles an inline form.
2. **A set of unrelated settings** — Features, Default → Agents, Local Development. Titled `SettingsSection`s, each holding cards, toggles or a list.

Most tabs are one or the other; a tab that is both (Default → Agents: a folder list, an engine, a tool default) is the second shape with a list inside one of its sections.

### Add Button Style
`SettingsAddButton` in `SettingsLayout.tsx`:
```
flex w-full items-center justify-center gap-1.5 px-3 py-2.5 rounded-lg
border border-dashed border-[var(--color-border)] text-[13px] font-medium
text-[var(--color-text-muted)] hover:text-[var(--color-text-secondary)]
hover:border-[var(--color-text-muted)] transition-colors
```

## Key Files

- `src/renderer/src/assets/main.css` — CSS variables, theme definitions, custom styles
- `src/renderer/src/components/ui/AnimatedCollapse.tsx` — Animated expand/collapse wrapper
- `src/renderer/src/components/ui/ManagedList.tsx` — the managed list primitives (Managed List Pattern above); used by `PeopleSection`, the chosen-people list in `ShareDialogs.tsx` and `CatalogVersions`
- `src/renderer/src/components/ui/ContextMenu.tsx` — the shell of every right-click menu (Chats row `ChatRowMenu`, a sidebar folder-agent row's `AgentRowMenu`, a status card's `AgentStatusCardMenu`, agent chips in `AgentChip.tsx` — which a plain click opens too); build a new one on it rather than copying a menu. `ContextMenu` portals (`align="right"` takes `x` as the menu's right edge, for a trigger at the end of a row; Escape and a mousedown inside it stop at the menu, so a dialog or catalog behind it that closes on either stays open), opens at the pointer, keeps 8px inside the window, focuses the first enabled item once, on opening (a caller's inline `onClose` changes every render, and a later render must not pull the focus back from the item the user moved to), wraps ArrowUp/ArrowDown (over `menuitem`, `menuitemradio` and `menuitemcheckbox` rows alike — the voice input menu's microphone picks and its switch row), and closes on Escape, Tab, outside `pointerdown`, a scroll of an ancestor of `anchor` that moves the anchor more than 1px from where it was at open (not the streaming transcript; a late scroll event for a scroll that ended before the menu opened leaves the anchor in place and keeps it open), resize and blur. A menu that had to be pushed up to fit is pinned by its bottom edge and grows upward, with the `error` line *above* the items, so the item just clicked stays under the pointer; one that fits below the pointer shows the error last. Re-decided on every size change through a `ResizeObserver`. `useContextMenuAction(onClose).run(action, fallback)` runs one pick at a time, closes on success and keeps the menu open with the reason on failure (ux_rules §6). `CONTEXT_MENU_ITEM` / `CONTEXT_MENU_SURFACE` are `ui/menuClasses.ts`'s `MENU_ITEM` / `MENU_SURFACE` with a focus mark and a narrower `w-44`
- `src/renderer/src/components/settings/SettingsPage.tsx` — Settings shell, tab routing
- `src/renderer/src/components/settings/SettingsLayout.tsx` — the settings section/card/row/status primitives
- `src/renderer/src/components/ui/ContextSubmenu.tsx` — the cascading submenu primitive ([Menus that cascade](#menus-that-cascade)).
- `src/renderer/src/components/ui/SwitchTrack.tsx` — the one toggle switch visual (`SwitchTrack`, `switchTrackClass`, `switchThumbClass`; sizes `md` / `sm`); `SettingsSwitch` and `ui/MenuSwitchItem.tsx` are the ready-made controls built on it (Toggle Switch Pattern)
- `src/renderer/src/stores/ui.store.ts` — `activeView`, `settingsTab`, `theme`
