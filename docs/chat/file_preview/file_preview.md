# File Preview

## Purpose

One read-only modal for looking at a file **in place**, reached from several places (attachments, agent files, composer files, and files of a received message).

**An attachment badge or thumbnail in a chat message.**
- **What previews:** `txt`, `csv`, `md`, `json`, JSON Lines (`jsonl`, `ndjson`), `yaml`/`yml`, Python (`py`/`pyi`), diffs (`diff`, `patch`), XML and its dialects (`xml`, `xsd`, `xsl`/`xslt`, `plist`, `rss`, `atom`, `kml`, `gpx`, `csproj`, `xaml`), HTML (`html`, `htm`, `xhtml`), and images (`png`, `jpg`/`jpeg`, `gif`, `webp`, `bmp`, `svg`). These open the modal instead of the save dialog; a `.diff` or `.patch` attachment used to download. An image attachment shows in the transcript as a 64×64 thumbnail rather than a badge ([File Attachments](../file_attachments/file_attachments.md#thumbnails)).
- **Download stays:** the modal header keeps a **Download** button, so previewing never replaces saving the file. An HTML attachment also gets **Open in browser** beside it.
- **Everything else downloads:** PDF, HEIC, TIFF, Office binaries, archives and the rest still go straight to the save dialog. Preview is an extra shortcut, not a new gate.
- **Both directions of attachment:**
  - **User attachments** under a sent user message ([File Attachments](../file_attachments/file_attachments.md)), `cinna` or `local` source.
  - **Agent attachments** under an assistant reply ([Agent Attachments](../agent_attachments/agent_attachments.md)), always `cinna` source.

**A [file reference](../file_references/file_references.md) in a folder agent's chat.** This is an inline code span, or a markdown link's destination, that names a real file.
- **Open instead of Download:** the file is already on disk, so the header's **⋯** menu offers **Open** and **Open folder**, **Copy content**, and **Publish** under a separator when the file can be published ([Artifacts](../artifacts/artifacts.md)).
- **More types:** other code and config preview as plain text as well; Python is highlighted, as it is for an attachment.
- **Not images.** A file on this computer is read as text, so an image it names opens in its system app. A file in an Agent Vault is the exception: its images preview (read whole, shown from a `data:` URL, never written to disk), since there is no system app to open it in.
- **In a vault agent's chat** the ⋯ menu has **Download** first (the helper's export prompt, then a save dialog; the menu stays open while it waits and shows a refusal under the item) and Copy content, and no Open, Open folder or Publish. HTML shows as source (no frame). A locked vault shows its own body with **Unlock** and reads the file once it opens. A credential file gets no menu at all. See [File References](../file_references/file_references.md#in-a-vault-agents-chat).

**A file still in the composer**, not sent yet: a thumbnail or a previewable badge above the text box. It opens the same modal with **no Download** — the file is the user's own. A new chat's files are read from their path on disk, since no chat exists to hold them yet.

**A long markdown file**, from either way in, also gets a **Contents** panel: its headings, beside the body or over its right edge, so the user can jump to a section and see where they are. **A Python file** with more than one definition gets the same panel as an outline: top-level functions and classes, and under each class its own methods (no nested functions, nested classes or constants). **An XML file** gets it as the document's sections: the elements that hold other elements, down to four levels below the root. **A diff** touching several files gets it as the list of those files.

**A diff** (`.diff`, `.patch`) is read as a diff, not as a wall of `+` and `-` lines; see [Diffs](#diffs).

**An HTML file** is shown the way a browser would show it, scripts and remote content included, inside a sandboxed frame that cannot reach the app; a **Rendered / Source** toggle switches to its highlighted markup. **Open in browser** hands it to the user's default web browser.

## Core Concepts

- **Previewable type**: a filename or MIME type the modal knows how to render.
  - `previewKindFor(filename, mimeType)` (`src/shared/filePreview.ts`) maps it to a `PreviewRenderKind` (`markdown`, `json`, `jsonl`, `csv`, `python`, `diff`, `xml`, `html`, `image` or `text`), or `null` when it is not previewable and should download. The extension wins over the MIME type, because the stores' MIME type is only a best guess.
  - Agent files use `agentFilePreviewKindFor`, which adds other code and config as `text`, drops `image` (agent files are read as text), and leaves attachment behaviour unchanged. A `.py` file resolves to `python` through `previewKindFor` first, so it is highlighted in both places.
- **Preview read path**: the IPC call that reads a file's bytes into memory and returns decoded UTF-8 plus a `truncated` flag.
  - Attachments use `files:read-preview`, and agent files use `agent-files:read-preview`.
  - Both are **capped at `MAX_PREVIEW_BYTES` (25 MB)** in main and use the same truncation-safe decode.
  - The preview read is separate from `files:download`, which writes the *full* file to a path the user chooses.
  - An image is read whole instead, as a `data:` URL: `files:read-image`, refused above 25 MB rather than cut. The thumbnails use `files:read-thumbnail`, a scaled-down copy.
  - A composer file not sent yet is read by path: `files:read-preview-path` for text, `files:read-image` with `{ path }` for an image, only for a path the user picked, dropped or pasted this session.
- **Preview target**: what is open — an `attachment` (marked `composer` when opened from the composer), an `agentFile` (an agent id plus the resolved reference), a `path` (a new chat's composer file), or a `messageFile` (a file chip on an Inbox [user message](../user_messages/user_messages.md), or a file of a draft waiting for its owner: `holder` says which, with the holder's id and the file id, read from core through `messages:read-file-preview` or `messages:read-draft-file-preview`, which returns text capped at `MAX_PREVIEW_BYTES` or an image as a `data:` URL refused above `MAX_IMAGE_PREVIEW_BYTES`). A message file gets an icon-only Download in the header (`messages:save-file`, or `messages:save-draft-file` for a draft; a refusal stays with the preview) and no Copy content, ⋯ menu or Publish; its HTML shows as source, there being no frame to serve it.
- **Single global modal**: one `FilePreviewModal` mounted at the app root, driven by `useFilePreviewStore`. Its card motion (entrance and exit) is shared with the [Run Script window](../run_commands/run_commands.md), a sibling modal; a preview opened from that window's ⋯ menu sits over it and takes Escape and outside presses first.
  - Opening a second preview replaces the first.
  - A monotonic `requestId` discards a stale fetch that finishes after the user opened another file or closed the modal.
  - `openSeq` changes on every open, so the entrance plays again.
- **Render kinds**:
  - `markdown` renders through the shared `react-markdown` stack, the same one used by chat bubbles and the note preview.
    A leading YAML frontmatter block is lifted out and shown as a key/value card above the body; see [Frontmatter](#frontmatter).
    A body over the [highlight limit](#large-text) is shown as written instead, in a `<pre>`.
  - `json` is a collapsible tree, falling back to raw text if it does not parse; see [JSON tree](#json-tree).
  - `jsonl` (`jsonl`/`ndjson`; MIME `application/jsonl`, `application/x-jsonlines`, `application/x-ndjson`) is a tree of records or a table, with a Tree/Table toggle; see [JSON Lines](#json-lines). A `.jsonl` attachment used to download; it now previews.
  - `csv`/`tsv` renders as a table: quoted fields are honoured (loosely following RFC 4180) and the first 500 rows are shown.
  - `python` is a wrapped `<pre>` highlighted by lowlight, the engine behind the chat's `rehype-highlight`, so a `.py` file is tokenised and coloured exactly like a fenced `python` block in a message (the same `.hljs-*` palette). If highlighting throws, it shows the plain text, so a file cut at the cap still previews. Over the [highlight limit](#large-text) it is plain from the start.
  - `diff` (`diff`/`patch`; MIME `text/x-diff`, `text/x-patch`) is a reading of the diff: a card per file, tinted rows, word marks; see [Diffs](#diffs).
  - `xml` is a collapsible tree, falling back to highlighted source when it does not parse; see [XML tree](#xml-tree).
  - `html` is the page rendered in a sandboxed frame, or its highlighted source; see [HTML pages](#html-pages).
  - `image` is the picture, fitted inside the card and centred; see [Images](#images).
  - `text` (including yaml) is a wrapped `<pre>`.
- **Preview frame**: the `<iframe>` an HTML page renders in. Main serves it over the app's own `cinna-preview:` scheme, under a **token** issued for that one file and released when the preview closes.
- **Notice**: a body that is a sentence rather than content. For agent files it is either "Preview is off for credential files." or "No preview for this file type."
- **Header actions**:
  - Attachments get an icon-only Download, except one opened from the composer. An HTML attachment also gets an icon-only **Open in browser** (a globe) before it.
  - An attachment or a composer file (not an image) gets an icon-only **Copy content** (a copy icon) before Download; an agent file has the same action in its ⋯ menu. See [Copy content](#copy-content).
  - Any preview that has content to show gets an icon-only **Fill the window** (a maximize icon) as the first control of the header; see [Filling the window](#filling-the-window).
  - An agent file inside the agent's folder, other than a credential file, also gets **Publish** as the last item of the **⋯** menu, below a separator, while the active profile can publish [artifacts](../artifacts/artifacts.md). It closes the preview and opens the Publish dialog, so the card lands in the chat; a file outside the folder never offers it. It was a header button until it became as occasional as Open. The item carries no ellipsis because a menu's items name their action, not what follows it ([UX rule 8](../../development/ui_guidelines/ux_rules.md)); the transcript's right-click menu still says **Publish…**.
  - A script file gets a **Run…** button (a terminal icon and the word) before **⋯**. It closes the preview and opens the [Run Script window](../run_commands/run_commands.md) on the command Cinna chose for the file; nothing runs until Run is pressed there. See *Running a script* below
  - Agent files get an icon-only **⋯** button ("More file actions"). Its menu holds, for a folder agent's file, **Pin file** / **Unpin file** first above a separator ([Pinned Files](../pinned_files/pinned_files.md)), then **Open**, then **Open in browser** for an HTML file, then **Open folder**, then **Copy content**, then **Publish** when offered.
  - For `csv`, and for a JSON Lines file while its Table is showing, a **Filter** toggle reveals per-column controls. It is hidden while a notice shows. It sits left of the Tree/Table toggle so it appearing never moves the toggle under the pointer.
  - A JSON Lines file of records gets a **Tree / Table** icon toggle (`ListTree`, `Table2`) after it; see [JSON Lines](#json-lines).
  - Every header control is 26 px tall, the height of the agent chip under the composer; see [Header controls](#header-controls).
  - For `html` only, a **Rendered / Source** segmented toggle. It is hidden while the body is an error or a notice.
  - For a long markdown file, a Python file with several definitions, an XML file with several sections, or a diff of several files, a labelled **Contents** toggle, at the app-chrome type scale, shows and hides the Contents panel.
- **Contents panel**: a 240 px column listing a markdown file's H1–H4 headings, a Python file's functions and classes (`name()` for a function or method, the bare name for a class) with methods one level in, an XML file's sections (`tag · name`), or a diff's files (file name first, folder after), indented by depth, with the current section in the accent colour. See [The Contents panel](#the-contents-panel).
- **Note entry**: a muted, italic Contents line such as "… 12 more `<item>`" that stands for entries left out. It is text, not a link.
- **Entrance**: the card expands from the point the user clicked.
- **Exit**: closing plays the entrance backwards, towards the same point.
- **Remembered place**: where the user last stopped scrolling in a file, kept until the app restarts; see [Remembered place](#remembered-place).
- **Header path**: an agent file's display path, beside its name. A click copies it.
- **CSV filter & sort**: when the filter toggle is on, two controls appear.
  - Each column header becomes a click-to-sort control. It cycles none → ascending → descending, and sorts numerically when the values are numbers.
  - A second header row adds a substring filter input per column.

  Filters combine with AND, and sorting applies after filtering. Both are view state in the renderer over the parsed rows; the file itself is never modified.

## User Stories / Flows

### Previewing a previewable attachment
1. The user clicks a `txt` / `csv` / `md` / `json` / `yaml` / `py` badge under any message, their own or an agent's.
2. `useAttachmentOpen` gets a non-null `previewKindFor` result, so it calls `useFilePreviewStore.openPreview(attachment, kind)` instead of downloading.
3. The store fetches `files:read-preview`. The modal expands from the badge and shows the rendered content.
4. The user clicks the **Download** icon in the header to save the full file. This is the standard `files:download` save-as flow, through the shared `useFileDownloadStore`, so the spinner and reveal behave exactly as a badge download does.

### Viewing an image
1. The user clicks an image thumbnail under a message, their own or an agent's.
2. The store reads the whole image as a `data:` URL (`files:read-image`) and decodes it before the modal counts as loaded, so the card appears at its final size.
3. The image sits centred, scaled down to fit the card and never enlarged. The title icon is an image.
4. **Download** in the header saves the original file.
5. An image over 25 MB is not shown: the body reads "Couldn't load preview: Image too large to preview." Bytes that are not an image the preview can show, or do not decode, say so the same way: a data URL the browser then fails to paint shows "The image could not be shown." instead of an empty body.

### Previewing a file still in the composer
1. The user clicks a thumbnail or a previewable badge above the composer.
2. The modal opens as it would for a sent file, without Download. A cut text file says "Preview truncated at 25 MB." rather than pointing at a download that is not there.
3. On the new-chat screen the file is read from its path. An HTML file there shows its highlighted source only: there is no attachment for the preview frame to serve yet. Once a file is ingested into an open chat, it previews as the attachment it is, HTML rendered.
4. A path the user surfaced more than an hour ago is no longer readable: "This file is no longer available to preview. Attach it again."

### Previewing a file an agent named
1. The user clicks a file reference in a folder agent's chat, and main authorizes the path. See [File References](../file_references/file_references.md).
2. The modal expands from the click. Its header shows the file name, its display path, the **⋯** button and Close. The content comes from `agent-files:read-preview`.
3. The user opens the **⋯** menu and picks **Open** or **Open folder**, which hand the file to the operating system. The menu closes, and the **⋯** icon spins until the action returns. A failure appears in a row under the header.
4. Clicking the path beside the file name copies it. A hint under the path says "Copied".

### Finding a section in a long markdown file
1. The user opens a markdown file with several H1s or several H2s. The header shows **Contents**, and the panel is open unless the user closed it last time.
2. In a wide window the card has widened to hold the panel and stays centred. In a narrow one the panel lies over the body's right edge.
3. Clicking an entry scrolls the body so that heading sits just under the body's top edge. The entry turns accent.
4. Scrolling the body moves the accent to whichever section is now at the top.
5. Resting the pointer on an entry that is cut off shows its full text under it after a quarter of a second.
6. Clicking **Contents** hides the panel, and the card narrows back. The choice holds for the next preview and the next launch.

### Filtering & sorting a CSV preview
1. In a `csv`/`tsv` preview, the user clicks the **Filter** icon in the header. A sortable header and a row of filter inputs appear.
2. Typing in a column's input keeps only rows whose cell contains that text, ignoring case. Several column filters combine with AND.
3. Clicking a column header cycles its sort: none → ascending → descending. A column whose cells are all numbers sorts numerically; otherwise it sorts as locale strings.
4. Toggling the Filter icon off restores the raw row order. The controls reset when a different file is previewed.

### Reading a JSON preview
1. The user opens a `json` badge or agent file. The modal shows a coloured tree, fully unfolded, or with only the top level unfolded when the file is large.
2. Clicking a chevron folds that object or array to `{ … }` / `[ … ]` with its size beside it ("3 keys", "12 items"); clicking the chevron or the braces unfolds it. Alt-click folds or unfolds the whole branch under it.
3. A URL inside a string opens in the browser.

### Reading an XML preview
1. The user opens an `xml` (or `plist`, `rss`, `csproj`, …) badge or agent file. The modal shows a coloured tree of tags, attributes and text, with an element holding one short line of text shown on one row, `<title>Report</title>`.
2. Clicking a chevron folds an element to `<tag …>…</tag>` with its size beside it ("3 children"). Alt-click folds or unfolds the whole branch.
3. With several sections, the header shows **Contents**. Clicking an entry unfolds whatever hides that element and scrolls to it.
4. A file that does not parse, or was cut at 25 MB, shows its highlighted source under a line saying which: "This XML could not be parsed, so it is shown as source." or "The preview is cut at 25 MB, so it is shown as source."

### Viewing an HTML page
1. The user opens an `html` badge or agent file. The card opens wider and at a fixed height, and the page loads inside it as it would in a browser: its scripts run, remote images, fonts and styles load, and an agent file's relative `style.css` or `img/chart.png` beside it load too.
2. Clicking a web link in the page opens it in the user's browser. The page itself stays put.
3. **Source** in the header shows the markup, highlighted. **Rendered** goes back to the page as it was left, without reloading it.
4. **Open in browser** (the globe button for an attachment, the **⋯** menu for an agent file) opens the file in the default web browser. A failure appears in the row under the header: "Couldn't open it in the browser: …", or "No browser could open this file."

### Running a script from the preview
1. The user opens `scripts/report.py` from a file reference in a folder agent's chat. The header shows **Run…**
2. Clicking it asks main for the command (`userCommands:commandForFile`). The preview closes and the Run Script window grows from the click, on `python3 scripts/report.py` (or `uv run …`), with the script's Parameters form when it has one. Nothing has run
3. If main refuses, the preview stays open and the header's error row says why ("Cinna doesn't know how to run this file as a script."; for a `#!` script that only lacks the execute bit, "This script isn't executable. Make it executable (chmod +x) to run it here."). Nothing closes

- **When Run… shows**: an agent file that is a regular file inside the agent's folder, is not a credential file, and is a script — `.py`, `.sh`, or a first line starting `#!` **in a file that has an extension** (`tool.pl`). An extensionless `#!` file (`bin/tool`) is deliberately left out: a name with no extension is more often something to read than to launch, and the user chose to offer Run… only where the file says what it is. The `#!` check waits for the text to load
- **Which agent**: the message the reference was in, else the active chat when that chat's own agent is the file's agent. A file previewed from another agent's chat, or with no chat open, has no Run…. Main checks the agent again; the preview's idea of it is never trusted
- **The command is main's choice**, not the renderer's: `.py` is `uv run <path>` when the agent's folder has a `pyproject.toml`, else `python3 <path>`; `.sh` is `bash <path>`; an executable `#!` file is `./<path>`; a non-executable one runs by the shell or Python its shebang names, when that is all it names. The path is relative to the folder and quoted, and a name that starts with `-` gets `./` so an interpreter does not read it as an option. Details in [Run Commands](../run_commands/run_commands.md)
- **It does not run anything.** Run… is a shortcut to the window the user would otherwise reach by typing the command; consent is pressing Run there, as for a clicked command
- **A command already starting** in the window blocks it: "A command is starting. Try again once it has." in the error row, since opening the window would open nothing
- **The button spins while main answers** and the header does not move ([UX rule 1](../../development/ui_guidelines/ux_rules.md)); the ⋯ menu's trigger does not borrow that spinner

### Clicking a non-previewable attachment
1. The user clicks a `pdf` / `heic` / `zip` / … badge.
2. `previewKindFor` returns `null`, so `useAttachmentOpen` falls through to `download(attachment)`: the existing save dialog, unchanged.

### Large or non-UTF-8 file
1. **Large files:** a previewable file larger than 25 MB shows its first 25 MB, plus a notice under the content.
   - For an attachment: "Preview truncated — download the file to see the full content."
   - For an agent file: "…open the file to see the full content."
   - For a composer file: "Preview truncated at 25 MB."
   - An image is never cut: over 25 MB it is refused (see [Images](#images)).
2. **Invalid bytes:** invalid byte sequences decode to the replacement character instead of failing, so the modal always shows *something*. Download or Open still gets the exact bytes.

### Closing
1. Escape, the X button, or a press outside the card closes the modal, also while it fills the window: Escape does not first step back to the smaller card. A press outside within 500 ms of opening, or of a Contents or Fill-the-window toggle, is ignored. While the **⋯** menu is open, Escape or a press outside closes only the menu. While focus is inside an HTML page, Escape goes to the page and closes nothing.
2. The card shrinks back towards where it opened while it and the backdrop fade out, as fast as they came in. The page under it takes clicks at once.
3. **Focus:** after a keyboard open, focus returns to whatever held it before, once the fade has ended. After a click open, focus is released and not returned.

## Business Rules

- **Only the attachment click decides preview versus download.** `useAttachmentOpen` is the one place that branches.
  - The composer's `useComposerAttachmentOpen` never downloads: it previews, and a composer badge the preview cannot show is not clickable at all.
  - The shared badge component (`AttachmentBadge`) does not route clicks. It only names them: a list whose click goes through `useAttachmentOpen` (or the composer's) passes `previewsOnClick`, and then a previewable badge's tooltip and accessible name say "Preview *name*" while the rest say "Download *name*" ([UX rule 10](../../development/ui_guidelines/ux_rules.md)).
  - Without the flag every badge says "Download", which keeps correct the badges used elsewhere that always download, such as cinna task attachments.
- **Preview never modifies anything.** It is read-only: no write-back and no re-upload.
- **The byte cap is enforced in main.** The renderer cannot request more than `MAX_PREVIEW_BYTES`.
  - For attachments, the cap is applied in `fileService.readTextPreview` / `cinnaFileService.readBytes`.
  - For agent files, it is applied in `agentFileService.readPreview`.
- **Attachments have the same access control as download.**
  - `local` requires `chatFileRepo.getOwned`.
  - `cinna` calls `GET /api/v1/files/{id}/download` with the user's OAuth bearer.

  Preview shows no file the user could not already download. Agent files follow main's containment, consent and credential rules instead. A composer file read by path must be in the [path guard](../file_attachments/file_attachments.md#path-guard-allowlist): the user picked, dropped or pasted it in the last hour. See [File References](../file_references/file_references.md).
- **A slow fetch never replaces a newer preview.**
  - `requestId` changes on every open and on close. A finished fetch whose id no longer matches is dropped, so a slow load for file A cannot overwrite the modal now showing file B.
  - An agent-file open that is still waiting on its consent dialog is dropped too, when a newer open of either kind happens. An attachment opened after it is never replaced.

### The entrance
- **It expands from the click.**
  - The card scales from 0.92 to 1 while fading in, over 170 ms, with `transform-origin` at the click point relative to the card. The backdrop fades in with it.
  - A keyboard open grows from the centre.
  - Under reduced motion it only fades.
- **The origin is measured on the card the user will see.** The loading card is a fraction of the size of the loaded one, and an origin measured on it was wrong once the content landed.
  - So a new open keeps the card and backdrop invisible until the first settled state: content, a notice or an error. Only opacity changes; the layout is already final.
  - Then it measures the card and animates.
  - A load slower than 150 ms animates the loading card instead of leaving nothing on screen.
- **Attachments share the entrance.** A badge's click handler has no event to hand over, so the store records the last pointer-down anywhere in the window.
  - A pointer-down within the last second is used as the origin.
  - An older one means the open came from the keyboard.

### The exit
- **Closing plays the entrance backwards.**
  - The card scales from 1 to 0.92 towards the point it expanded from, fading out as it goes, and the backdrop fades with it.
  - It uses the entrance's 170 ms and easing, short enough never to be waited on, so closing is no slower than opening.
  - Under reduced motion it only fades.
- **The store closes at once; the modal holds a snapshot.** `close()` resets the store straight away, so a fetch still in flight is dropped and nothing reads a half-closed preview. The modal keeps rendering the last open preview until the fade ends, then unmounts.
- **A fading preview is already closed.** Clicks pass through it to the page, and Escape and outside presses no longer act on it.
- **A new open during the fade cancels the fade**, and the new preview plays its own entrance.
- **Focus comes back when the fade ends**, not at the press, and still only after a keyboard open.

### The card is pinned to the top
- **It sits a tenth of the viewport down**, at most 80% of the viewport tall, rather than centred.
- **Why:** the card only grows downward, so content landing, a notice or an error row appearing never moves the button the user just pressed. This applies to attachments and agent files alike.

### Focus
- **Focus moves into the card** once the entrance starts, so Tab reaches its buttons.
- **The scrolling body can be tabbed to**, and shows the accent focus ring rather than Chromium's default.
- **Focus goes back only after a keyboard open.** Once the close has faded out, it returns to the element that had it before the first open, as long as that element is still in the document. Replacing a preview keeps the original element.
- **After a click open, focus is released.** A link given focus back would show its focus-visible ring once the user closed with Escape, so the card's focus is simply released instead.
- **A backdrop press cannot take focus.** Its default is prevented, so closing does not pull focus onto the page after it was handed back.

### Outside presses straight after an open
- **Ignored for 500 ms after every open**, including an open in an error state. Such a press neither closes the modal nor moves focus.
- **Why:** the second press of a double-click on a link lands on the overlay the first click just opened, and closed it again.
- **The cost:** it also swallows a deliberate dismiss in that half-second, which is accepted.

### Agent-file states
- **The body** shows one of: loading, content, a notice (credential or unsupported), or an error.
- **Error copy:**
  - a failed read: "Couldn't load preview: …";
  - a file that has gone: "That file is no longer there.";
  - a folder that has gone: "That folder is no longer there.";
  - a failed folder reveal: "Couldn't show it in its folder: …", or main's own sentence when that already names the action.
- **A folder reaches the modal only when showing it failed.** It shows a folder icon, its name and path, and no file actions.
- **Open, Open folder and Publish are disabled while the body says the file has gone.** They could only fail, and their error would repeat the body, so a click would look like it did nothing. The **⋯** button itself stays enabled, so the user can still see what is unavailable.
- **A failed header action** is named in a row under the header: "Couldn't open it: …", "Couldn't show it in its folder: …", or main's own sentence when that names the action already.
  - It closes nothing ([UX rule 6](../../development/ui_guidelines/ux_rules.md)).
  - The row is hidden when the body already shows the same failure.

### The ⋯ menu
- **Open, Open folder, Copy content and Publish live in a menu, not the header.** They used to be labelled header buttons. The header now holds the Contents toggle, and these actions are occasional.
- **Publish is last, after a separator**, because it leaves the machine where the others only hand the file to the OS. Artifact Preview's own **Share…** stays in its header: that modal has no ⋯ menu.
- **The trigger never disables.** Its items do, while an action runs or the file has gone. A disabled trigger would hide what exists.
- **The trigger shows the running action.** The menu has closed by the time an action runs, so the **⋯** icon becomes a spinner in place. After a copy it becomes a check mark for a moment, the same way. Nothing moves ([UX rule 1](../../development/ui_guidelines/ux_rules.md)).
- **The menu is portaled out of the card**, like every menu ([UX rule 8](../../development/ui_guidelines/ux_rules.md)). A press on it still counts as inside the card, so picking an item never closes the preview.
- **The menu takes the first dismissal.** While it is open, Escape, Tab or a press outside the card closes the menu and leaves the preview up. Only the next Escape or press closes the preview. Escape and Tab also return focus to the trigger.
- **The keyboard reaches the items.** Opening the menu focuses the first enabled item. The arrow keys, Home and End move between enabled items. With none enabled, focus stays on the trigger.
- **The menu closes with the preview.** A preview that starts fading out takes an open menu with it.
- **Only agent files have it.** An attachment keeps its Download button and its own Copy content icon, and a folder that failed to show has no file actions at all.

### Copy content
- **It copies the text the preview read, exactly as decoded**, not what the view shows. A diff whose page fragments are shown rejoined copies the fragments as written; a JSON file copies its source, not the tree; a CSV its rows with their quotes. A user pasting it elsewhere gets the file.
- **Where it is:** an icon in the header for an attachment or a composer file, **Copy content** in the ⋯ menu for an agent file (the menu has closed by the time the copy lands, so its trigger shows the check mark). An image has none: there is no text to copy.
- **It is there but disabled while there is nothing to copy**: still loading, an error, or an empty file; a control that appeared once the file loaded would move the header ([UX rule 1](../../development/ui_guidelines/ux_rules.md)). The header icon is left out for a notice (a sentence, not content); the ⋯ item is disabled for one.
- **It stays clickable while a menu action runs**, since it touches nothing the action does.
- **A copy says so with a check mark for about a second**, in place of the icon; screen readers get "Copied".
- **What a mark cannot say gets a row under the header.** A file cut at the 25 MB cap copies the cut text and says so ("Copied the first 25 MB: the file is larger than the preview reads."), because the clipboard would otherwise hold a file that looks whole. A refused clipboard says "Couldn't copy the content: the clipboard refused it." The rows belong to that open and go with it.
- **It never reads the file again.** Only the preview's own text is copied; a file past the cap is not fetched whole to be copied.

### Filling the window
- **A button, first in the header, makes the card fill the window** and back. It exists so a wide table, a long diff or a page can use the room the window has, where the card is a centred column.
- **One choice for every preview**, the file preview and the [Artifact Preview](../artifacts/artifacts.md) alike, kept until the app restarts. It starts as the smaller card on every launch.
- **The card is solid.** With no surround left, the card's glass would only blur the app's shapes behind the text.
- **The header takes the place of the window's drag strip**, so the window can still be moved by it, and it starts clear of the traffic lights on macOS, which stay on top of everything. The buttons in it remain clickable.
- **Prose keeps the card's measure.** A markdown file stays as wide as the card was, centred, because lines of 150 characters are hard to read; tables, code, diffs, trees and pages take the room. An image fits the window's height instead of 80%.
- **With Contents open it sits at the window's right edge** and the body takes what is left; the card does not widen, as there is nothing to widen into.
- **Not offered for a notice or an error**, which are a sentence with nothing to fill the window with. Loading keeps the button, so it does not appear a moment later.
- **The place in the file is kept by share across the change.** The text rewraps at the new width, so a pixel offset would land elsewhere; the share of the way down is kept.
- **A second press where the button was does not close the preview.** The button moves with the card's size. A double press would land on whatever now sits there, or on the backdrop. For half a second after a toggle a pointer press elsewhere on the card is swallowed, and an outside press is ignored. A keyboard press always goes through: it was aimed.
- **Escape closes the preview**, as always; it does not first step back to the smaller card.

### Remembered place
- **Reopening a file goes back to where the user left it**, until the app restarts. In memory only; nothing is stored, and only numbers are kept, under the preview's key (an attachment, a composer path, or an agent file). At most 200 files; the least recently touched is forgotten first.
- **Exact at the same width, proportional otherwise.** The pixel offset is kept with the body's width. If the width differs (the card now fills the window, or the window was resized) the text has rewrapped and the share of the way down is used instead.
- **A rendered HTML page is not remembered.** It scrolls inside its own frame, out of reach, and the body must not move. Its Source view is not remembered either: every open starts on Rendered.
- **A file with nothing remembered starts at the top.** The body element outlives the file in it, so it is reset rather than left where the previous file was.
- **Folds, filters and sorts are not remembered**, so on reopen the content can be shorter and the place lands elsewhere. That clamped landing is not saved as the new place: the browser's own scroll event from the restore is ignored, because saving it would lose where the user really was for good.

### Diffs
- **A `.diff` or `.patch` is read, not listed.** A diff full of `+` and `-` is hard to take in line by line; the preview shows which files changed, what was removed, and what replaced it.
- **Two shapes are understood.** A unified diff (`git diff`, `diff -u`, a `format-patch` mail, a Python `difflib` output), and a bare list of changes where every line starts with `+`, `-` or a space and there are no headers at all. A hunk is counted by its `@@` header, so a removed line reading `-- x` is not taken for the next file's header. Anything else is not a diff.
- **A file card per file**: its name (`old → new` when the diff compares two names), a label for a new, deleted, renamed, copied, binary or mode-only file, and its `+N` and `−N` counts; with several files, a summary line above all of them. A binary or contentless file says so instead of showing rows.
- **Rows are tinted**: removals in the danger colour, additions in the success colour. Inside a removal and the line that replaced it, the words that actually changed are marked, but only when the two lines are alike enough for marks to help, and not past a size limit of the comparison. A hunk's heading line (the function it is in) shows when the diff names one; otherwise a gap between hunks is a `⋯` row.
- **The line number is the new file's.** A removed line has no number: the old file's number placed among the new file's would point at the wrong line. Numbers and signs cannot be selected, so a selection copies the text alone.
- **Text around the diff is kept**: a commit message or note before a file, and the text after it, shows as plain prose. A patch mail's `From <sha> Mon Sep 17` line and its `---` rule are dropped, as they say nothing to a reader.
- **Flowing text mode.** Some tools diff the text nodes of a page, not its lines, so one sentence arrives as several rows (`+Traffic in 7 days: `, `+/sellers.json`, `+ 7,404 hits, `). Read row by row, that is unreadable. A diff in which a notable share of rows start or end in a single space, at least one row starts with one, and some neighbouring rows carry a sentence on, gets its fragments joined back into sentences and its HTML entities (`&amp;`, `&#8217;`) decoded. Any indented row rules it out: that is code, whose leading space means something. Copying the file still gets the bytes as written. The case that made it: Confluence page diffs.
- **Contents lists the files**, name first and folder after, when the diff touches two or more. A long shared folder would otherwise cut every entry to the same words.
- **Over 1M characters, or not a diff, it is text under a note.** Over the [highlight limit](#large-text): "This file is too large to format, so it is shown as plain text." Not parseable: "This doesn't read as a diff, so it is shown as text." An empty diff says "This diff is empty." A file cut at the 25 MB cap is always over the limit, so it shows as text.
- **Artifact Preview shows diffs too**, with the same reader, and without a Contents panel (it has none).
- **It does not apply anything.** A diff is read-only here like every preview.

### The Contents panel
- **A markdown file offers it only when it is long.** It must have more than one H1 or more than one H2. A short note gets no panel, because a list of one or two headings is not worth the width it takes. Frontmatter is not counted: the headings are read from exactly the body the preview renders.
  - **A body over the highlight limit offers none.** It is shown as written, so there are no rendered headings to scroll to. A Python file over the limit keeps its panel: its outline is a line scan, and the plain text still carries the line markers.
- **An XML file offers it with at least two sections.** A section is an element that holds other elements, from the root's children down to four levels below the root; the root itself is one per file and is not listed. A leaf such as `<title>`, `<price>` or an empty `<entry id="a"/>` is content, not a section, and listing it would turn the panel into a second copy of the tree.
  - **An entry is named by its tag and the first thing that identifies it**: an `id`, `name`, `key` or `title` attribute, else the short text of a `<name>` or `<title>` child, cut at 60 characters. Without one it is the bare tag.
  - **At most 50 entries per parent.** The rest become one note entry, "… N more", with the tag in mono when they all share one (`<item>`). A feed of ten thousand items would otherwise be a panel of ten thousand rows.
  - **A note entry is not a link.** Nothing scrolls to it and it is never marked current.
  - **A click reaches an element the tree is hiding.** The tree unfolds every folded ancestor and pages far enough down each long child list before the body scrolls, so a click on a section inside a folded branch still lands on it.
- **A diff offers it with at least two files**, each by its card; a click scrolls to that file's card. A diff over the highlight limit is not parsed, so it offers none.
- **An HTML file never offers it.** The page scrolls inside its own frame, where the panel cannot see or move it.
- **It is not offered until the preview has loaded.** While loading, or when the body is an error or a notice, the header has no Contents button.
- **Entries are H1 to H4.** H5 and H6 are left out. A lone H1 is the document's title, so it is left out too, and its H2s become the top level. Several H1s are all listed.
- **Indentation follows depth, starting from the shallowest level listed.** Top-level entries are in the text colour and deeper ones are secondary. The current one is accent.
- **Headings are found the way the preview renders them.** A `#` inside a code fence is not a heading, while a setext heading (`===` / `---` underline) is. Inline markup is flattened, so `*(mandatory)*` lists as "(mandatory)".
- **Entries point at source lines, not slugs.** Headings repeat, such as an "Edge Cases" under every section, and a line number cannot. The rendered headings keep the tags the preview already gave them; they only gain the line they came from.
- **A click scrolls only the body.** The window and the page are never scrolled. The heading lands 8 px below the body's top edge. The scroll is smooth, or instant under reduced motion.
- **The current section is the last heading at or above the body's top edge**, or the first entry when none is. It is recomputed once a frame while the body scrolls. The panel scrolls itself to keep the current entry in view.
- **A clicked entry stays current until the user scrolls by hand**, with the wheel, a touch, a key or a press in the body. A heading near the end of the file cannot reach the top, and without the hold the accent would land on an earlier section than the one the user picked.
- **A cut-off entry shows its full text after 250 ms.** The hint appears under the entry and floats over everything else. It replaces the native `title`, which waits about a second and cannot be made faster. An entry that fits shows no hint. Screen readers already get the full text from the button.
- **Whether it is open is remembered**, across previews and launches. It starts open, because only long files offer it.

### Where the Contents panel goes
- **The body never changes width.** It keeps the closed card's width whether the panel is open or not, so its text never reflows when the panel toggles.
- **In a wide enough window the card widens, and the panel sits beside the body.** That happens when the closed width plus 240 px fits within the window minus the overlay's padding, which is from about 1,040 px at the default font size.
  - **The widened card stays centred**, so toggling Contents moves the body 120 px (half the panel), animated with the width. It used to grow to the right only, keeping the body still; in any window without room for the whole panel on the right that left the card visibly off-centre, and the user preferred centred.
- **In a narrower window the panel lies over the body's right side**, with a shadow. The card keeps its width.
- **A preview whose load took longer than the entrance wait (150 ms) uses the overlay**, until the user toggles Contents. The entrance ran on the narrow loading card, and widening it when the content landed would move the header's buttons under a pointer that may be on its way to them.
- **Only the Contents button animates the width**, over the entrance's 170 ms. A preview that opens with the panel already open appears at its final width, and a window resize is followed without animating. Under reduced motion nothing animates.
- **Closing a side-by-side panel keeps it drawn while the card narrows**, so the card clips it away rather than leaving an empty strip.
- **A press outside the card is ignored for 500 ms after a toggle.** Toggling moves the card's edge from under the pointer. A second press on the same spot would otherwise land on the backdrop and close the preview.

### The header path
- **The display path** next to the file name is left out when it equals the name, as it does for a file at the top of the agent folder. The name and the path each have a tooltip for when they are cut off.
- **A click copies the path exactly as shown**: agent-relative inside the agent folder, `~/…` or absolute outside it. Only an agent file has a path; an attachment's header shows none.
- **A hint under the path says what a click does.**
  - Hovering or focusing the path shows "Click to copy".
  - A click turns it into "Copied", or "Couldn't copy" when the clipboard refuses. It fades out 1.2 s later.
- **After a copy, the hint stays hidden until the pointer leaves** or focus moves away. It would otherwise flip straight back to "Click to copy" under a pointer that has not moved. Its words hold while it fades.
- **The hint floats.** It is absolutely positioned under the path, over whatever is below, so showing it moves nothing ([UX rule 1](../../development/ui_guidelines/ux_rules.md)).

### Tables
- **Preview tables have zebra rows.** A CSV table, and any table inside a previewed markdown file, shade every other body row a step darker than the card, starting with the first row. Chat tables are not striped.
- **The stripes follow the rows on screen**, not their order in the file, so filtering or sorting a CSV keeps them alternating.
- **Header rows are not striped**, the CSV filter row included.

### Frontmatter
- **A markdown file's frontmatter is a key/value card above the body, not part of it.** `react-markdown` knows nothing about frontmatter: the opening `---` became a rule and the closing one turned every `key: value` line into one setext heading, so a spec file opened as a paragraph of bold run-on text.
- **The card is its own bordered, tinted box**, so it reads as the file's metadata rather than the document's first table. In this modal it sits outside the markdown body and is not zebra-striped.
- **The same card renders frontmatter in chat messages and notes.** A reply that quotes a file whole, or a pasted spec, would otherwise open with the same rule-and-bold-heading. There it sits inside the Markdown body, which is why it is a definition list and not a table: the body's table, `pre` and `code` rules would restyle a table. See [Conversation UI](../conversation_ui/conversation_ui.md) and [Notes](../../notes/notes/notes.md).
- **Only a block made of `key:` lines counts.** It starts on the first line, closes with `---`/`...`, its first non-blank line is a `key:` line (a `#` comment first does not count), and every other top-level line is one too; keys are identifiers (`name`, `multi_company`, `og:title`), never prose like `**Summary**:`. Anything else is not frontmatter and renders as the document's own markdown. The rule is strict because chat replies open with a `---` separator often enough: a looser match turned a reply's first section into a monospace block.
- **Values are shown by shape:** plain text; a list (`- item`, `[a, b]`, or a spaceless `a,b,c` scalar) as chips; `http(s)` URLs as links that open in the browser, like markdown links.
- **It is a reader, not a YAML parser, and it never drops content.** A nested map or list of maps is shown as its source text inside the card. An empty block renders no card.

### JSON tree
- **A JSON file is a tree the user folds, not a wall of pretty-printed text.** An export or API dump is read by finding one branch; folding the rest away is how.
- **It uses the code-block palette** (`.hljs-*`, both themes): keys in the red of an XML tag, strings green, numbers and `true`/`false`/`null` orange, punctuation in the secondary text colour. It is deliberately not the chat code block's JSON colouring, which paints keys the same orange as numbers: keys stand apart from values here, the way tag names do in XML.
- **A fold never moves the row that was clicked.** Folding near the end of a scrolled preview would shorten the content past the scroll position, and the browser would pull every row above it — the clicked chevron included — down under the pointer. The tree keeps just enough height for the scroll position to survive and scrolls any remaining shift away before paint.
- **A long string wraps with a hanging indent**, so its continuation lines sit inside the row instead of at the key's edge, where they read as more rows.
- **A folded node keeps its size in view** ("N keys" / "N items"), so the user knows what is behind it before opening it.
- **A huge object or array shows 200 members at a time**, with a "Show N more of M" row, so a file that is one enormous list stays usable. Anything nested deeper than 32 levels also starts folded, whatever the file's size.
- **A large file opens with only the root unfolded.** Above 2,000 values every object and array below the top level starts folded: one row per top-level member. Fully expanded, a 500 KB export is tens of thousands of rows to scroll past. Folding from the second level instead is not enough, because a top-level array of records would still show every record unfolded.
- **URLs in strings are links**, `http(s)` only, like frontmatter and markdown links.
- **Text that does not parse shows as plain text.** That includes a file cut at the 25 MB cap, so a large JSON file previews as its raw first 25 MB rather than an error.
- **Another file starts from its own fold state.** Fold state is keyed by path; carried over, it would fold paths that mean something else in the new file.

### JSON Lines
- **One record per line, so a line is the unit.** A log or export is read record by record; the tree shows each line as its own JSON tree with the line number beside it, 200 lines at a time ("Show N more of M").
- **Every record folds above 2,000 values.** Counted over the whole file, like [JSON tree](#json-tree): a thousand unfolded records would be the wall of text the tree exists to avoid.
- **A line that is not JSON stays in the file as text**, marked "not JSON", rather than failing the preview. A last line cut at the 25 MB cap is marked "cut at the preview limit" instead: the cut, not the file, made it unparseable.
- **The Table has a column per value path** (`user.name`, `tags.0`) in first-seen order, and a `#` column with the record's line. Records of one shape line up; records that differ leave blanks.
  - An empty object or array is its own cell (`{}`, `[]`); a record that is not an object or array is a `value` column cell.
  - A value nested deeper than 32 levels is one JSON cell, not more columns. If the nesting is deeper than `JSON.stringify` survives, the cell reads `[ … ]` or `{ … }`: `JSON.parse` accepts depth that stringify throws on, and a line of 20,000 nested arrays once blanked the window out of render.
  - At most 500 records and 200 columns, each with a note under the table ("Showing the first 500 records.", "Showing 200 of N columns."), and a note for lines that are not JSON and have no row.
  - Filter and sort are the CSV table's own, shared component; for a JSON Lines file the Filter button shows only in the Table view.
- **The toggle is offered only for a file of records.** A pretty-printed `.jsonl` (one document across lines) shows as a JSON tree, and text with no JSON line as raw text; neither has a toggle, because it would change nothing. Every open starts on Tree.
- **Both views stay mounted after the Table is first shown**, one hidden, so switching keeps the tree's folds and the table's filters and sort. Until the Table is first asked for, it is not built.
- **Artifact Preview shows the tree only**: it passes no view and no filters.

### Header controls
- **Every control in a preview modal's header is 26 px tall**, the agent chip's height, so labelled actions, icon buttons and segmented toggles read as one row. The shared sizes are in `components/ui/modalHeader.ts` and used by File Preview, Artifact Preview and the ⋯ trigger; see [UI guidelines](../../development/ui_guidelines/ui_guidelines_llm.md).

### XML tree
- **An XML file is a tree the user folds, built like the JSON tree.** The same fold that never moves the clicked row, Alt-click for a branch, 200 children at a time with "Show N more of M", and every element deeper than 32 levels folded at the start.
- **A large file opens with only the root's children listed.** Above 2,000 nodes every element below the root starts folded, for the same reason as JSON: a feed's thousand items, each unfolded, is a wall.
- **Short text stays on the element's row.** An element whose only content is one line of text up to 80 characters reads `<title>Report</title>`, with no chevron. Anything longer gets its own rows.
- **Everything in the file is shown**: the XML declaration, a doctype, comments, CDATA and processing instructions, namespace prefixes and declarations as written. A preview that dropped them would misreport the file.
- **It uses the code-block palette**, as the JSON tree and a fenced `xml` block do: tag names, attribute names, values and comments each in their `.hljs-*` colour, punctuation secondary.
- **What does not parse is shown as highlighted source (plain over the [highlight limit](#large-text)), and says why.** A malformed file reads "This XML could not be parsed, so it is shown as source." A file cut at the 25 MB cap no longer parses either, but it is not broken, so it says the preview was cut instead of calling the file malformed.
- **The parser fetches nothing.** Chromium's XML parser does not load external entities or DTDs, so a previewed file cannot reach the network or the disk through its doctype.

### HTML pages
- **A page is rendered the way a browser would render it.** Its scripts run, and it loads remote images, styles, fonts and data. An agent's report is usually a page built to be looked at, often with a chart library from a CDN; a preview that stripped scripts or remote content would show an empty page. This was the user's decision, and it carries the risks listed [below](#known-limits-and-accepted-risks).
- **An agent file's relative assets load; an attachment's do not.** A page in the agent folder gets the files beside it, in its own folder and below: its `style.css`, `img/chart.png`, `data.json`. An attachment is one file with nothing beside it, so its relative references are not found.
- **The page cannot reach the app.** It runs in a sandboxed frame with no origin of its own, gets no permission (camera, microphone, notifications, location, clipboard) and cannot download, open a window, or take the app window elsewhere. See [Security](file_preview_tech.md#html-preview-frame).
- **A web link opens in the browser, on a click.** Clicking an `http(s)` link sends it to the user's browser; the page and the app stay where they were. A page cannot do this on its own: a script with no click behind it is stopped, and one click opens one tab. A link to a page beside the document, or to a `#section`, stays inside the frame, and still works on that page.
- **Rendered first, every time.** Every open starts on **Rendered**. **Source** shows the markup highlighted (with its `<style>` and `<script>` in CSS and JavaScript colours; plain over the [highlight limit](#large-text)), read under the same 25 MB cap as every other preview. The frame stays loaded while Source shows, so switching back does not reload the page.
- **The whole page renders, up to 25 MB.** The frame is served the file whole, by its own request, and refuses rather than cuts: a page over 25 MB is refused, and the frame says "This file is too large to show." Source reads with the same 25 MB cap, so a page that renders is never shown cut on Source; only a refused page's Source carries the truncation notice.
- **The card is wider and of a fixed height.** It opens up to 72 rem wide instead of 48, and at 80% of the window tall, whatever the page holds, so nothing resizes while the frame loads. The page sits on white in both themes, as a browser's default canvas does, so a page that sets no background reads as it would there.
- **A page main refuses says so in the body**: "Couldn't render the page: …".
- **Opening an `.html` attachment previews it.** It used to download. It now runs the page's scripts and loads its remote content; Download is still in the header.

### Open in browser
- **It goes to the default web browser, not the `.html` default app.** On many machines that app is an editor. The browser is the `https:` handler: `open -a` on macOS, its executable on Windows, `xdg-open` on Linux, with the system's default app for the file as the last resort.
- **An agent file opens where it is**, so its relative assets load in the browser too. Its path is re-checked right before the launch, as **Open** does.
- **An attachment is copied first**, because a browser needs a file. The copy goes to a folder of the app's own data that only the user may enter, one per attachment (a second Open in browser replaces it), and every copy is removed at the next start. A tab still showing one keeps working until then.
- **Only HTML is offered it**: `.html`, `.htm` and `.xhtml`. It is also in the transcript's right-click menu on an HTML [file reference](../file_references/file_references.md).

### Images
- **The formats are the ones Chromium draws everywhere**: PNG, JPEG, GIF (animated too), WebP, BMP and SVG. HEIC and TIFF are not previewable and download: Chromium has no decoder for either, and main's sniff does not recognise them.
- **An SVG is a picture, not XML.** `.svg` and `image/svg+xml` resolve to `image`, and it renders through an `<img>`, where its scripts do not run and it loads nothing.
- **The bytes decide the type.** Main sniffs the first bytes (and an SVG root element) and builds the `data:` URL from that, never from the name or the renderer; a `.png` that is not an image is refused, "This file is not an image the preview can show."
- **Refused above 25 MB, never cut.** Half an image is not a preview. The refusal points at Download.
- **The card settles after the decode.** The store decodes the image before it clears loading, and the `<img>` gets the natural width and height, so the entrance measures the final card and nothing grows under the pointer.
- **It fits, it never enlarges.** The image is at most the body's width and the card's 80% height less its header, centred on both axes.
- **Full images are cached too**, the last 20 in the session, so opening the same image twice reads it once.

### Large text
- **Over 1M characters (`MAX_HIGHLIGHT_CHARS`), code is shown plain, not highlighted.** That covers Python, a diff (shown as written under the "format" note), an XML file shown as source (malformed or cut), an HTML file's Source view, and an HTML file previewed from the composer. A muted line above it says "This file is too large to highlight, so it is shown as plain text." An XML file shown as source already has its own line (cut, or could not be parsed), and shows only that one. Highlighting builds every token in one synchronous pass; once the read cap rose to 25 MB, a multi-MB file stalled the window for seconds and tens of MB ran it out of memory.
- **A Python file over the limit keeps its Contents panel.** The plain text still gets a marker at the start of each listed definition's line, so a click lands where it did when highlighted.
- **Markdown over the limit is shown as written.** Its frontmatter card stays on top, then "This file is too large to format, so it is shown as plain text.", then the raw body in a `<pre>`, with no Contents panel. Rendering markdown costs more than highlighting, so the limit is the same one, measured on the body after the frontmatter.
- **A CSV stops parsing at the row cap.** The parser reads only as far as the 501st non-blank record, which is enough to know the table is clipped; a 25 MB file is not split into millions of cells to show 500 rows. Blank lines are skipped as they are read, so they never count towards the cap.
- **JSON and an XML file that parses are not affected.** Their trees fold a large file down to its top level and page long lists instead; see [JSON tree](#json-tree) and [XML tree](#xml-tree).

### Known limits and accepted risks
Allowing full remote content was a deliberate choice. These follow from it and are accepted, not open bugs:
- **The page shares the app's cookie jar.** Its remote requests are made from the app's default session, so they carry whatever cookies that session holds for the sites they reach, and the page can reach services on `localhost`.
- **A page's scripts can read the files beside it.** Any file in the page's folder and below, except dotfiles, credential files and anything over 25 MB, can be fetched by the page's own script and sent anywhere.
- **An `.html` attachment runs when previewed.** It used to download.
- **One click can still open one tab anywhere.** Chromium lets a page act on a click for about five seconds, so within that window a page's script can send the browser to any URL of its choosing, once, instead of the link the user clicked.
- **A second link within five seconds is refused**, unless the user has left the app and come back in between (following the first link usually does that). The click does nothing; the user clicks again a moment later.
- **An automated click counts as a user's.** A Playwright or DevTools-protocol click into the frame gives the same activation, so tests and tooling pass the gate as a person would.
- **Escape and Tab inside the page never reach the modal.** While focus is in the frame, Escape cannot close the preview (the X and a press outside the card still do), and Tab moves through the page and on out of it: there is no focus trap.
- **An HTML file outside the agent folder, approved as a single file, renders without its relative assets.** The approval covers that file only; its folder would need a folder approval ("don't ask again").

## Architecture Overview

```
Badge or thumbnail click (MessageBubble user badge | AgentAttachment):
  AttachmentList onClick → useAttachmentOpen(attachment)
    previewKindFor(filename, mime)
      → null     → useFileDownloadStore.download(attachment)   [save-as]
      → kind     → useFilePreviewStore.openPreview(attachment, kind)   origin = last pointer-down (≤ 1 s)
                     → window.api.files.readPreview({ fileId, source })
                        → files:read-preview IPC
                           → fileService.readTextPreview (cap = MAX_PREVIEW_BYTES)
                              local : chatFileRepo.getOwned + readFile (capped)
                              cinna : cinnaFileService.readBytes (GET /files/{id}/download, capped)
                           → decodePreviewText → { text, truncated }
                     image → imageDataCache.loadImage → files:read-image → data: URL (sniffed, ≤ 25 MB) → decode()
                     → FilePreviewModal renders by kind (markdown|json|jsonl|csv|python|diff|xml|html|image|text)
                        header Download → useFileDownloadStore.download (full file)
                        header Copy content → navigator.clipboard (the text read, no new IPC)
                        header Fill the window → useUIStore.previewFullWindow (shared with Artifact Preview)
                        header Open in browser (html) → files:open-in-browser
                           → copy under userData/html-open-in-browser → default web browser

Composer badge or thumbnail click:
  useComposerAttachmentOpen(attachment)
    pending  → openPathPreview → files:read-preview-path { path } | files:read-image { path }   [path guard]
    ingested → openPreview(attachment, kind, { composer: true })
    → FilePreviewModal, no Download

File reference click (folder agent chat):
  useFilePreviewStore.openAgentFile(agentId, ref, click point)
    → agent-files:authorize → agent-files:read-preview → FilePreviewModal
       header ⋯ menu: Open → agent-files:open · Open in browser (html) → agent-files:open-in-browser
                      · Open folder → agent-files:reveal
       header Run… (script) → userCommands:commandForFile → close → Run Script window

Long markdown (either way in):
  markdownToc(body after frontmatter) → several H1s or H2s? → header Contents toggle
                                       (skipped when the body is over MAX_HIGHLIGHT_CHARS)
  pythonOutline(text) → more than one def/class? → header Contents toggle (CodePreview marks each line)
  parseDiff(text) → diffOutline → two or more files? → header Contents toggle (DiffPreview file cards carry the lines)
  parseXml(text) → xmlOutline → two or more sections? → header Contents toggle (XmlTree rows carry the ids)
                 → null (malformed / cut) → highlighted source under a note
    → FilePreviewContents beside the body (card widens) or over it (narrow window / slow load)
       entry click → (xml: unfold and page to the element) → scroll the body to [data-heading-line]

HTML page (either way in), Rendered:
  HtmlPreview → html-preview:open (same checks as the text read, never asks) → cinna-preview://<token>/<name>
    → <iframe sandbox> → cinna-preview: handler: profile, gate and 25 MB re-checked per request
       document (+ link helper) · agent file: assets in its folder subtree · attachment: nothing else
    link click → top navigation (user activation only) → will-navigate → browser, never the app window
  unmount (close / another file) → html-preview:release

FilePreviewModal (both):
  hidden until settled (≤ 150 ms) → measure card → expand from origin → focus card
  close: Escape | X | outside press (after 500 ms, not within 500 ms of a Contents toggle)
         an open ⋯ menu takes Escape or an outside press first
    → store closed at once → last open state plays the entrance backwards (170 ms, clicks reach the page)
    → unmount → focus back only after a keyboard open
```

For file paths, IPC signatures and method-level detail see [File Preview — Technical Details](file_preview_tech.md).

## Integration Points

- [File Attachments](../file_attachments/file_attachments.md): user-uploaded badges and thumbnails route through `useAttachmentOpen`, and preview reuses the same `cinna`/`local` source split. The composer's files, pasted ones included, open here through `useComposerAttachmentOpen`, and the inline thumbnails share this feature's image read and cache.
- [Agent Attachments](../agent_attachments/agent_attachments.md): agent-attached badges preview too; they used to be download-only.
- [File References](../file_references/file_references.md): the second way into this modal. It covers resolution, consent, credential files and the Open strategy. An HTML page's assets go through the same containment, consent and credential checks, and its right-click menu offers Open in browser.
- [Artifacts](../artifacts/artifacts.md): the ⋯ menu's **Publish** for an agent file; and the **Fill the window** choice, which its Preview shares. The preview target remembers the persisted message the reference was in (`messageId` on `useFilePreviewStore`'s `agentFile` target) so the card is placed after it.
- [Run Commands](../run_commands/run_commands.md): the header's **Run…** hands a script to the Run Script window; main builds the command and the window is the same one a clicked command opens. The window's ⋯ menu *Preview source* goes the other way.
- [Note Attachments](../note_attachments/note_attachments.md): a separate preview surface, `NotePreviewModal`, which shows a live note body at the composer stage. This feature previews files already sent or on disk.

## Future Enhancements (Out of Scope)

- **PDF preview**: render PDF pages inline. Today a PDF downloads, or opens in its system app for an agent file.
- **Image preview for agent files**: an image a folder agent names still opens in its system app; the agent-file read is text only.
- **Syntax highlighting for more code** (`.ts`, `.sh`, …): those attachments still download, and agent files show them as plain text. `CodePreview` registers only the grammars its kinds need (python, and xml with css and javascript for HTML source); another language is a new `PreviewRenderKind` plus its grammar, not a switch to lowlight's whole `common` set.
- **A dialog role and a focus trap**: today, Shift+Tab from the card walks back into the page, and Tab walks out of an HTML page's frame the same way.

---

*Last updated: 2026-11-09*
