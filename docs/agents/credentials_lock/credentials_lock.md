# Credentials Lock — a folder agent's credentials that never touch the disk

## Purpose

A per-agent switch under Security; what it keeps is listed on the agent's Credentials tab. With it on, the agent's [service credentials](../service_credentials/README.md) are never written to a file: its scripts read them from a loopback broker inside Cinna, and the first read after a lock asks for the user's presence (Touch ID or the Mac password on macOS, a confirm dialog in Cinna elsewhere). It covers the middle ground between plain files in the folder and [Agent Vault](../vault/vault.md): other agents, backups, sync and disk-scanning malware find nothing to read, without moving the agent into a VM.

## What it protects, and what it does not

This is the text behind the switch's (?) in the Security tab, and the two must stay the same.

- **Protected:** the credentials from other agents, backups, sync and disk-scanning malware, because there is no file. A key file a library needs a path for exists only while unlocked, in a private scratch folder.
- **Not protected:** anything running as the same user while the agent is unlocked, the engine's own login, and a compromised Cinna. Agent Vault covers those.
- **A linked cloud agent keeps its own copy**, outside the lock.
- **`credentials/.env` and the files directly in `credentials/` are in plain text until Cinna protects them**, usually within 2–3 seconds ([automatic protection](#automatic-protection-of-credentialsenv), [of files](#automatic-protection-of-files-in-credentials)); a name no slot declares, an incomplete slot or a type with no local record stays in the file, a file over 1 MiB, a link, or any file while the kit's credential helper is older than 1.30.0 stays where it is, and the agent's Credentials tab says so. A vault agent gets no secret files at all (the lock and the vault exclude each other, and the vault takes text files only).
- **A scheduled run's read waits up to 90 s** for the user; then a command fails, and for a command or a prompt run the Inbox says so.

The lock is a policy Cinna enforces. On Apple silicon with macOS 15+ it is also storage ([sealed storage](#sealed-storage-apple-silicon)); elsewhere nothing but Cinna's own process stops a same-user process that can read Cinna's memory or database, and the doc does not claim more.

## Core Concepts

- **Lock** — the per-agent setting `{ lockAfterMs }`. Present means on. Kept in the userData sidecar beside the delegation permissions, never in the folder: anything that can write the folder (the agent itself, a `git pull`) must not be able to turn its own lock off by editing a file next to it.
- **Broker** — the route `POST /credentials/all` on the credential token listener (the loopback server Google access tokens already use). It serves the agent's whole credential set from memory.
- **Unlock window / Lock after** — how long credentials stay unlocked: 30 seconds, 5 minutes (default) or until Cinna quits.
- **Presence** — the user's confirmation that raises an unlock: the host's check, or in Phase 2 the Vault Helper's prompt.
- **Scratch directory** — `credentials-scratch/<agent key>/` under userData, made at unlock and removed at lock, for a service-account key a library insists on reading from a path.
- **Sealed** — a stored record encrypted to a per-install key pair whose private half only the Secure Enclave can release.

## User Stories / Flows

1. In Security → Credentials Lock the user turns on **Lock this agent's credentials**. Nothing is asked: it makes the agent stricter. The agent's credential files are removed at once, even while a turn holds the agent (that turn's reads fail until it ends), and the next turn or command runs with the broker environment.
2. The agent runs a script that reads a credential. The reader asks the broker. Locked: the request is held, the user is asked once ("Agent wants to use Credential", "and N more" when several distinct credentials wait), and approval unlocks the agent for its window and answers every held read.
3. The status line says **Locked** or **Unlocked** with a countdown, and **Lock now** while unlocked. The chip and sidebar row menus offer **Lock credentials now** while unlocked, and the sidebar row wears an open-lock badge.
4. A read waits and the user missed the sheet: the composer shows **Waiting for you to unlock *Agent*'s credentials** with **Unlock**, which raises the prompt again. A prompt already up is joined, which is no failure.
5. **Lock after** can be shortened freely. A longer window, or turning the lock off, asks for presence first, because a looser setting is exactly what someone with access to the app would reach for.
6. Turning the lock off restores the files once the agent is free.

## Business Rules

- **Unlock on use.** The window counts from the agent's last credential read, turn or command. A running turn keeps it open: when the window ends while a turn or command holds the agent it is re-armed and starts counting once the agent is free, so a long turn is never locked under its own feet.
- **Locks at once on** Lock now, quitting, screen lock, sleep, fast user switch and logout. Each drops the in-memory set, deletes the scratch directory and fails every held read.
- **A read is held for at most 90 s**, under the readers' 120 s HTTP timeout. A refusal, the hold's end, a lock meanwhile or the client leaving ends it, and the reader sees a 423 (or nothing, when the client left).
- **One deadline per read, about 110 s from its arrival**, for everything the broker waits on: building the set before the hold, the hold (cut short to what is left), and building it after the approval. Past it the reader gets 423 while the agent is locked and 503 once it is unlocked, so its 120 s timeout never fires after the user approved.
- **Never an empty answer for a set it could not build.** A failed or unfinished build is 503 `broker_unavailable`, never `200 []`: a reader would cache an empty answer, and the kit reader would then fill the slots from `credentials/.env` or the environment.
- **One prompt per agent.** Reads arriving while one is up join it; the setter's confirms (turning off, a longer window) wait for the sheet before them, because the macOS sheet cannot be cancelled and two would stack.
- **An empty set is answered without a prompt** — there is nothing to protect. Only a set that was built and is empty; one Cinna could not build is 503.
- **Presence is never gated on Touch ID being usable.** `promptTouchID` falls back to the Mac password with no sensor, no enrolled finger or a shut lid; `canPromptTouchID` is false in exactly those cases, so gating on it would lock out the users who have no sensor.
- **Fails closed.** A host with no presence check can never unlock; a turn or command does not start when the broker cannot start or a kit agent's credential helper predates the broker floor (below helper 1.35.1, the first that reads the [`CINNA_SLOTS_*` names](../service_credentials/README.md#variable-names): an older one reads only the legacy names, so where an engine scrubs them it misses the lock and reports a slot as missing). The Security tab offers **Update helper** whenever the helper is that old, with the lock on or off: off, the switch waits for it; on, the row warns that turns and commands don't start, and the lock can still be turned off. That warning is the state: the Locked/Unlocked row below it stays (so nothing moves when it locks) but reads neutral, not green, and drops how it unlocks.
- **A malformed setting reads as on**, with the default window. A lock must never read as no lock because a newer build or a hand edit wrote something this one does not know.
- **Lock and Vault exclude each other.** A vault agent shows no lock section (its credentials are already inside the VM) and the setter refuses it. Moving an agent into a vault drops the setting and forgets its unlock state; moving it out leaves the lock off.

### Automatic protection of `credentials/.env`

The kit reader still reads `credentials/.env` for every slot the broker's answer does not cover, and a script reads it without asking, so a value left there would sit on disk beside a lock that says the agent has none. With the lock on, whatever lands in `.env` for a **declared** slot is moved under the lock by Cinna, with no click.

- **When.** Once `credentials/` has held still for 2 s, so a value written line by line is moved whole and not half-made. Triggers: a change under the agent's `credentials/`, the watcher starting (what landed while nobody watched), and the lock turning on. It runs during a turn, because that is when the agent writes the file.
- **What.** Each slot `.env` fills completely becomes an encrypted local record attached to the agent, and its lines become `# NAME=  # moved into Cinna (Credentials Lock)`; every other byte of the file is left alone. A slot is moved only when the record reads exactly what the kit reader read: a record that dropped a name the kit reader would have used would silently change what the script sees.
- **A slot that already has a local record** is updated, `.env`'s fields merged over the record's (an agent that rewrote one line updates that field), but only when its `.env` values changed since the last scan. Otherwise a stale `.env` would overwrite what the user entered in Replace or Finish setup. On the agent's **first scan** (after a restart or the lock turning on) there is no "since": the slot is moved only when the record already holds the file's values (the lines go, the record is untouched); otherwise it is unclear which is newer and the slot stays outside. A record another agent attaches too is **copied** for this agent, never changed under the other.
- **What stays outside**, each with its reason, names only: a name no slot declares (`undeclared`: no reader could serve it), an unknown field under the slot's prefix, an incomplete record, a type with no local record, a slot that already has a cloud credential, and `protect_failed` (the last try failed; the value stays in the file and the next scan tries again, with its notice).
- **The file is never left half-changed.** The rewrite goes through a temp file renamed over the original, keeping its mode, after the stamp (mtime, size, SHA-256) is checked under the hold and once more right before the rename; nothing is written unless every record was made and attached, and a failure rolls back. A file that is not UTF-8, or a link, is not touched. The lock is re-checked before the commit: a lock turned off meanwhile leaves `.env` as it was.
- **Beside a running turn.** The protection takes a *shared* hold on the agent, so it neither waits for the turn nor refuses it; it refuses only under a non-brief exclusive hold (an editor save), and then waits for it to end. An exclusive hold was the design on paper; it would have meant never protecting a value the agent has just written, which is the only time one appears. Protections of one agent run one at a time.
- **Notices.** The composer says what was protected (names, with **Tell agent**) and what was left outside and why, until dismissed. The outside row is a message for the user, so it is never cut to one line: it says what is outside the lock, why and where it stays ("`FOO` is outside the Credentials Lock: no credential slot declares it, so it stays in credentials/.env."; several items name two with their reasons and how many more, and the tooltip lists every one), in two lines at most. **Tell agent** sends nothing and makes no chat until pressed; its tooltip shows the exact message it would send, so the user reads it before it goes; the agent's readiness is re-read at once, so the composer stops asking for a credential that is protected. A protection right after the user turned the lock on raises no notice for the names the confirmation listed (they just agreed to that move); a name the confirmation did not list, a failure or nothing to move does.

**Finish setup** of a locked agent saves its values into local records attached to the agent and never writes `.env`; the slot's `.env` names, if any, are commented out afterwards. The save is refused whole, naming the slot, when a slot would not be complete (the lock keeps a credential only whole), or the type has no local record. If the lock is off when the save starts, or turns off while it runs, nothing is saved by the lock and Finish setup writes `.env` as for an agent without it.

**The prompt.** For a locked agent the assembled prompt's credentials section says: ask the user to enter values in Cinna (Finish setup), never by editing files in `credentials/`, and read files with `credential_file_path("<name>")`, never by path. When the agent has protected Secret files, a line after it lists their names (`Protected files: \`signing.pem\`.`), so the agent knows what exists without being able to see the folder it used to live in; names only.

### Automatic protection of files in `credentials/`

A key, certificate or keystore dropped into `credentials/` is as much a credential as a `.env` line, and the lock would be a promise with a hole if only text were kept. The same scan that moves `.env` also moves every **regular file directly in `credentials/`** (subfolders are never entered), once the folder has held still for 2 s.

- **What it becomes.** A Google service-account JSON fills a declared `google_service_account` slot that has nothing attached, as that credential. Any other file becomes a **Secret file** (the `file` [credential type](../service_credentials/README.md#secret-files-the-file-type)) under its own filename, which a script reads with `credential_file_path("<filename>")` or `credential_file_bytes("<filename>")`. A file whose name is already a local Secret file's updates that record in place.
- **One file, one protection.** Each file is its own commit: its record is made and attached, and only then is the file deleted, after its size, mtime and SHA-256 are checked against the bytes that went into the record once more. A mismatch rolls the record back and leaves the file. A failure on one file never holds up the others, and a lost file is worse than a file left in plain text for one more scan, which is why deletion is last.
- **Never taken, silently.** The kit's own files (`README.md`, `.env.example`, `.gitignore`, `.env`, `credentials.json`), any template (a name with an `example`, `sample` or `template` segment: the kit's ignore file keeps `*.example` tracked and none of them is a secret), Markdown notes, Cinna's own generated names and temp files, editor and OS leftovers, empty files (not written yet), and **any file git tracks**: a committed file is the repository's, and deleting it would dirty the tree.
- **Git must be able to answer.** In a repository where git cannot say what it tracks (no usable git, a failing or timed-out `ls-files`), **no file is moved**: every name counts as tracked. Moving a file git might track is the one mistake that cannot be undone, so an unanswered question means no.
- **What stays outside**, each with its reason, the file's name only: `too_large` (over 1 MiB), `symlink` (never followed), `invalid_filename` (not 1 to 128 letters, digits, dots, dashes and underscores), `total_too_large` (it would take the agent's secret files over 10 MiB together), `already_attached` (a cloud Secret file of that name is attached), `helper_outdated` and `protect_failed`.
- **An old helper (`helper_outdated`).** A kit helper older than 1.30.0 has no `credential_file_path`, so a file moved into the lock could not be read by anything. Until the helper is updated nothing is moved. The composer's row for it offers **Update helper**, and Security shows **Update helper** on the line too; updating the helper scans the folder again at once, so a file that waited moves in without another change to the folder. The composer's button updates an existing helper: for an agent with no helper at all there is nothing to update from, and the files stay `helper_outdated`.
- **Notices.** The composer says which files were protected and how scripts read them (`credential_file_path("signing.pem")`), and for a file left outside why, with **Tell agent** where the agent can fix it (shrink, rename, replace a link) and **Update helper** where only the helper can (which wins when both apply).

Turning the lock on lists the files beside the `.env` names in its confirmation ("2 values and 1 file move into Cinna:"), names only. A file git tracks is not listed.

### Protected values

The agent's **Credentials** tab is the one home of what the lock keeps. Security holds only the lock setting (switch, unlock method, lock-after, Lock now, sealed-storage state); it lists no credential and carries no outside line. A value is changed or shown where the credential is, and a second list in Security would have been a second place to look for the same record.

Each local record the lock keeps is a row in the tab's attachment groups, with a **Protected** badge (the same badge on the slot in Finish setup and Edit credentials), its type, service URI and the slot it serves; names, types and field names, never a value. Row actions, in order: **Replace…**, **Reveal**, **Remove** (a file also has **Save a copy…**), then an **Edit** pencil and **Detach**. A record that is not ready now (incomplete, sealed, expired) keeps the attachment's own warning in place of "Protected", and Replace… stays because it can repair it.

- **A cloud credential the agent attaches from an account is a plain attachment row**, as without the lock, with no lock actions. The server manages it, and every lock action refuses a cloud ref, so a stale window cannot change or read one through the lock.
- **Replace** is write-only: the new fields are merged over the stored ones and must stay complete. No presence check, because nothing is read out. A record other agents attach too is copied. What `.env` holds for the slot at that moment never overwrites the new value later.
- **Reveal** asks for presence first (reason "Show *Credential* for *Agent*"; with sealed storage the helper's unlock, which also opens a sealed record). The values show for 30 s and are masked again. Refused: "You did not confirm, so nothing was shown." It is the only path by which a value reaches a window.
- **The composer's readiness reason** for a locked agent reads "…by attaching them or configuring agent’s credentials." rather than naming `credentials/.env`; turning the lock on or off re-indexes the folder, so the reason follows at once.
- **Remove** detaches the record from this agent and deletes it only when no other agent attaches it. It asks to confirm.
- **A Secret file's row** shows its filename, size and SHA-256, never its content. **Replace…** opens a file picker (main opens it; no presence check, because nothing is read out); the record keeps its filename when it serves a declared `file` slot, and otherwise takes the chosen file's name unless that name is not a valid one or another file of the agent has it. **Reveal** asks for presence: a UTF-8 text file shows as text for 30 s like a value; any other file shows only its size and SHA-256, because bytes never reach a window. **Save a copy…** asks for presence and then writes the file where the user picks, mode `0600`; it exists for the binary file Reveal cannot show. Finish setup's **Replace…** on a protected Secret file is the same picker.
- **While a row holds a Replace… form or a Remove confirm**, every Edit, Detach and Attach on the tab waits, so nothing drops what is typed there or changes the list under it. In Finish setup / Edit credentials the same state keeps the backdrop and Escape from closing the dialog.
- **With no declared slots**, the Credentials card's empty text says the attached records below are still given to the agent, so an agent with only Protected attachments does not read as having none.
- **The outside-the-lock line** sits at the top of the tab, under the Credentials card, only while something stays outside (a warning, with **Update helper** when the old helper is the reason). Nothing else about the lock needs the user there.
- **Edit** on a protected record opens Edit credentials focused on the slot it serves (with no slot, focused on nothing). On an attached local record of an *unlocked* agent, Edit opens the Settings form inline under the row; it replaces the values and never shows the stored ones.
- Replace and Remove need the lock on; Reveal does not.
- A banner dismiss (`dismiss-protected`) clears only the notice, never a value.

### Edit credentials

With the lock on, every **Open credentials/.env** entry point reads **Edit credentials** and opens the agent page's Finish setup dialog in edit mode (titled *Edit credentials*, with only Done in its footer; Escape also closes it) scrolled to and focused on the slot it was opened for: the Credentials card's header, the Quick actions menu's Open credentials/.env item, the Folder tab's Files row and the Runs-with panel's secrets link. A locked agent's values are not in `.env`, so opening the file would show nothing, and an edit made there would sit in plain text until the next scan. If a click still reaches main with a stale lock status, main answers that Edit credentials is wanted instead of opening the file, and the click turns into it. Unlocked agents keep **Open credentials/.env**, and a vault agent keeps neither (its credentials are inside the vault).

- **Inert until the lock status is known.** Each entry point is disabled while the status loads for the first time, so a click in that moment can never open the file of a locked agent. A failed read counts as unlocked, as before the lock existed.
- **A slot with no declared fields** (the kit reads any `<prefix>…` name) offers no free-form name/value pairs, because the lock keeps only a whole record of the slot's declared type. Main protects, and Finish setup saves, `<prefix><FIELD>` names whose FIELD is a field of that type (`FOO_API_TOKEN` for an `api_token` slot) as one record; any other name under the prefix stays outside (`unknown_field`), an incomplete set stays outside (`incomplete`), and a `file` type is refused. So while locked such a slot shows the sentence "Set <prefix>… names in credentials/.env" with no button, plus any records that fit it (**Use this**). The names are then moved within seconds, like any `.env` value.
- **What stays in the composer.** **Tell agent** and the auto-protection notices are the composer's; Edit credentials replaces only the entry points that opened `.env`.

Turning the lock on first reads what it would move and asks once ("Turn on Credentials Lock?", the names listed, no values); the confirmation can be cancelled with nothing changed. The Security tab's (?) says a value written into `.env` is in plain text until Cinna protects it.

The agent's **Local popup** has a Credentials row, information only: *Protected · Locked*, *Protected · Unlocked, locks in m:ss* (or *until Cinna quits*), *Protected · N values outside the lock*, *Stored as files in this folder* (lock off, the agent declares credentials), and *Inside the vault* for a vault agent.

### A scheduled run

A scheduled *command* reads credentials with nobody watching. When its broker read is refused, times out or the agent locks while it waits, and the command then fails, the run's reason says why and the Inbox gets a card: "*Agent*'s credentials stayed locked during a scheduled run", with Dismiss. The card is raised only when that run alone held the agent: with a chat turn or a second schedule holding it too, the read cannot be told apart and nobody is blamed. A run that coped with the refusal and succeeded raises nothing. The agent is not asked to inspect the failure, because it would ask for the same locked credentials. A scheduled *prompt* run raises the same card, worded "“*Schedule*” ran while they stayed locked", once the run has ended (not while it waits on an Inbox answer) and whether or not its turn finished: the read happened in the agent's turn, which may have carried on without it. Attribution is as strict: the turn carries its run on its hold, and the card is raised only when that turn alone held the agent. The cards live in memory: a restart forgets them (the occurrence's own reason stays in the schedule's history).

### Sealed storage (Apple silicon)

On Apple silicon with macOS 15+, the stored records are sealed too, so the database no longer holds them readable by anything that can use the keystore.

- **Which records (L12).** A record is sealed while *every* agent attaching it has the lock on. One an agent without the lock also uses is in that agent's files anyway, so sealing it would buy nothing.
- **The key pair (L13).** One per install. The Vault Helper makes it with no prompt; the public half is kept, the private half only wrapped by the helper's Secure Enclave key. Sealing takes no prompt, because it needs only the public half. Opening needs the private half, which the helper releases after presence and Cinna holds in memory until the last agent locks.
- **The prompt is the helper's**, worded by the helper from the agent and credential names, so the app cannot word it. A hold that ends with nobody approving takes the sheet down, so the late approval of Phase 1 cannot happen there.
- **Unlock and lock keep sessions.** Sealed rows keep a keyed fingerprint with Google token fields stripped, so an agent's credential generation is the same sealed or open, across lock and unlock and across a token renewal; a resumed session is not discarded by a lock.
- **Giving a sealed record to an agent without the lock** opens it, so attaching asks for presence and refuses with `sealed_denied` otherwise. A record still sealed for an agent without the lock shows **Sealed by Credentials Lock** in its Credentials tab with **Unseal…**.
- **States**, in the Security tab under the unlock method: `on` (sealed by this Mac's Secure Enclave; said once, on the install's first key, that sealed local credentials do not move to another Mac), `unavailable` (Phase 1 applies, nothing sealed), `other-build` (a key this build cannot open: another build or Mac, or a restored backup. Nothing new is sealed; cloud copies are fetched again and local ones must be entered again; the line names the build when it can be told, "Sealed by a test build: enter local credentials again here", with the reason behind a (?): they are still saved, that build can open them, each build keeps its own key), `temporarily-unavailable` (the helper is not answering: nothing is dropped, sealed records wait, it is asked again shortly).
- **Values another build sealed are saved, not missing.** In `other-build` such a record shows **Sealed by a test build — can't be opened here** (the build is named by its helper: a development build, a test build, the released app; "another build" when it cannot be told). It is never drawn as missing, because a slot that read missing would be filled with a second record and the first, still openable by its own build, would be shadowed. Where it appears: the Credentials tab row, Finish setup (status **Enter again**; the slot's other credentials wait behind "Use another credential instead", as for a slot held by an unavailable account), the composer's credentials row, the agent panel's slot label and the agent's prompt ("sealed by another build of Cinna; the user can enter it again"). **Enter again…** opens the record's Replace… form, and every field it needs must be entered: a partial Replace is refused (`invalid_input`), since there is nothing readable to merge into. **Authorize** is not offered for such a slot, only for one that is missing or held by an unavailable account.
- **A development or test build and the installed app on one profile take turns.** Each build seals with its own key, so values sealed by one read as sealed by another build in the other. Entering them again in the installed app saves them unsealed (that build seals nothing in `other-build`); the development build then seals them with its own key at its next start, and the installed app sees "sealed by another build" again. That is the ping-pong. The remedy is to give the development build its own profile with `CINNA_USER_DATA=<dir>`; sealed values are never shared between builds, by design.

## Architecture Overview

```
script -> kit reader / skill-runtime reader -> POST /credentials/all (loopback, per-agent bearer)
       -> credential token listener -> serviceCredentialService.brokerRoute
       -> credentialsLockService.request (hold, one prompt) -> host presence | Vault Helper
       -> in-memory credentials.json array

autoProtect (watcher: credentials/ changed, 2 s still) -> importLocalRecords(shared hold) -> records attached, .env lines commented

Security tab and Credentials tab -> window.api.credentialsLock -> credentials-lock:* IPC -> credentialsLockApi / localAgentService
```

## Integration Points

- [Service Credentials](../service_credentials/README.md) — owns delivery (broker or file), materialization and storage; the lock decides which.
- [Agent Vault](../vault/vault.md) and [helper](../vault/helper_tech.md) — mutually exclusive with the lock; the helper seals records and raises the Phase 2 prompts.
- [Local agents kit contract](../local_agents/kit_contract_tech.md) — the kit reader and helper version 1.35.1, the floor for a locked agent.
- [Folder agent turns](../local_agents/agent_turn.md) (the turn lock) and [scheduled commands](../local_agents/commands.md) — the window is kept open by a held turn; scheduled commands and scheduled prompt turns feed the Inbox card.
- Inbox (glossary entry in [the project index](../../README.md)) — the `credentials_locked` card.

## Known limits

- **A macOS `promptTouchID` sheet cannot be cancelled in Phase 1.** An approval after the hold ended still unlocks, because it is real presence; new reads join it. Phase 2 cancels the helper's sheet.
- **Intel Macs without a T2 chip are untested.**
- **The Run Script window gets no credentials**, so it shows no unlock notice.
- **A Job's own schedule gets no Inbox card**; only an agent's schedules (commands and prompts) do.
- **A forked child never removes its parent's scratch files.** Since kit 1.29.1 neither reader recreates the scratch directory once it is gone.
- **A new `openai_compatible` credential lists no models until Cinna is relaunched**, which the live spec's arrange step works around.
- **The composer's Update helper cannot install a helper that is missing entirely**; it updates one that exists. A kit agent with no `scripts/cinna_credentials.py` keeps its files outside as `helper_outdated`.
- **On a repository folder where git cannot answer, no file is moved**, whatever the file is, until it can.
- **Vault agents get no secret files**: the vault takes text files only and an entry for a Secret file reaches it as a placeholder.
- **A value written between the confirmation and Turn on** is protected quietly: the names are read again at Turn on, so it counts as listed.
- **Status can show a half-rewritten `.env` as incomplete** until the next settled scan.
- **A writer that keeps a file open past the last check is not detected.** Protecting a file reads it once under the hold, then, right before deleting the original, checks that its size, mtime and SHA-256 are still those of the bytes in the record and rolls the record back on any change. That closes every write that lands before the check, not one after it. A process that holds the file open (or is stalled mid-write) and writes after the check writes into an unlinked inode: those bytes go nowhere and the record keeps the earlier content. A writer that reopens the path creates a new file with the later content, which the next scan sees and protects as a new file (a replacement of the record if the name serves a slot). So a late write is lost or arrives one scan later, never half-merged into the record.
- **Two core readers of a Secret file differ in order.** The skill-runtime fork (`core.cinna_api`) matches a file by its slot (`service_uri`) before its record name, as core's env-side reader does; the vendored kit reader (`cinna_credentials.py`) still matches the record name first when no manifest slot matches. They agree whenever a slot decides, and differ only for a name that is one record's name and another's slot. The kit reader is core's file, so the fix is a follow-up for core, not edited here.
