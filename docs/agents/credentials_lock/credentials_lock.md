# Credentials Lock — a folder agent's credentials that never touch the disk

## Purpose

A per-agent switch under Security. With it on, the agent's [service credentials](../service_credentials/README.md) are never written to a file: its scripts read them from a loopback broker inside Cinna, and the first read after a lock asks for the user's presence (Touch ID or the Mac password on macOS, a confirm dialog in Cinna elsewhere). It covers the middle ground between plain files in the folder and [Agent Vault](../vault/vault.md): other agents, backups, sync and disk-scanning malware find nothing to read, without moving the agent into a VM.

## What it protects, and what it does not

This is the text behind the switch's (?) in the Security tab, and the two must stay the same.

- **Protected:** the credentials from other agents, backups, sync and disk-scanning malware, because there is no file. A key file a library needs a path for exists only while unlocked, in a private scratch folder.
- **Not protected:** anything running as the same user while the agent is unlocked, the engine's own login, and a compromised Cinna. Agent Vault covers those.
- **A linked cloud agent keeps its own copy**, outside the lock.
- **`credentials/.env` is the user's file and the lock does not cover it** (see [the import](#moving-env-values-in)).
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
- **Fails closed.** A host with no presence check can never unlock; a turn or command does not start when the broker cannot start or a kit agent's credential helper predates the broker floor (below contract 1.29.1: before 1.29.0 it would read no credentials at all, or fall back to `.env`, and 1.29.0 recreated the scratch directory after a lock, so it could write a key file once locked). The Security tab shows **Update credential helper** and refuses the switch until it is done.
- **A malformed setting reads as on**, with the default window. A lock must never read as no lock because a newer build or a hand edit wrote something this one does not know.
- **Lock and Vault exclude each other.** A vault agent shows no lock section (its credentials are already inside the VM) and the setter refuses it. Moving an agent into a vault drops the setting and forgets its unlock state; moving it out leaves the lock off.

### Moving `.env` values in

The kit reader still reads `credentials/.env` for every slot the broker's answer does not cover, and the lock does not cover that file: the user writes it and a script reads it without asking. With the lock on, the Security tab counts the names the file assigns a non-empty value (the last assignment of a name decides, as the kit reader reads it) and offers **Import…** when at least one declared slot can be filled from them.

- The dialog lists the slots that become encrypted local credentials attached to the agent, and the names that stay, each with its reason (no slot, a type with no local record, an unknown field under the slot's prefix, an incomplete record, a slot that already has a credential). Names only, never a value.
- Import comments each moved name out (`# NAME=  # moved into Cinna (Credentials Lock)`) and leaves every other byte alone.
- A slot is imported only when the record reads exactly what the kit reader read: a record that dropped a name the kit reader would have used would silently change what the script sees.
- The import refuses a file that changed since the dialog showed it, rolls back if a step fails, and writes nothing to the file unless every record was made and attached. A file that is not UTF-8 is not touched.
- Refused while a turn holds the agent.

### A scheduled run

A scheduled *command* reads credentials with nobody watching. When its broker read is refused, times out or the agent locks while it waits, and the command then fails, the run's reason says why and the Inbox gets a card: "*Agent*'s credentials stayed locked during a scheduled run", with Dismiss. The card is raised only when that run alone held the agent: with a chat turn or a second schedule holding it too, the read cannot be told apart and nobody is blamed. A run that coped with the refusal and succeeded raises nothing. The agent is not asked to inspect the failure, because it would ask for the same locked credentials. A scheduled *prompt* run raises the same card, worded "“*Schedule*” ran while they stayed locked", once the run has ended (not while it waits on an Inbox answer) and whether or not its turn finished: the read happened in the agent's turn, which may have carried on without it. Attribution is as strict: the turn carries its run on its hold, and the card is raised only when that turn alone held the agent. The cards live in memory: a restart forgets them (the occurrence's own reason stays in the schedule's history).

### Sealed storage (Apple silicon)

On Apple silicon with macOS 15+, the stored records are sealed too, so the database no longer holds them readable by anything that can use the keystore.

- **Which records (L12).** A record is sealed while *every* agent attaching it has the lock on. One an agent without the lock also uses is in that agent's files anyway, so sealing it would buy nothing.
- **The key pair (L13).** One per install. The Vault Helper makes it with no prompt; the public half is kept, the private half only wrapped by the helper's Secure Enclave key. Sealing takes no prompt, because it needs only the public half. Opening needs the private half, which the helper releases after presence and Cinna holds in memory until the last agent locks.
- **The prompt is the helper's**, worded by the helper from the agent and credential names, so the app cannot word it. A hold that ends with nobody approving takes the sheet down, so the late approval of Phase 1 cannot happen there.
- **Unlock and lock keep sessions.** Sealed rows keep a keyed fingerprint with Google token fields stripped, so an agent's credential generation is the same sealed or open, across lock and unlock and across a token renewal; a resumed session is not discarded by a lock.
- **Giving a sealed record to an agent without the lock** opens it, so attaching asks for presence and refuses with `sealed_denied` otherwise. A record still sealed for an agent without the lock shows **Sealed by Credentials Lock** in its Credentials tab with **Unseal…**.
- **States**, in the Security tab under the unlock method: `on` (sealed by this Mac's Secure Enclave; said once, on the install's first key, that sealed local credentials do not move to another Mac), `unavailable` (Phase 1 applies, nothing sealed), `other-build` (a key this build cannot open: another build or Mac, or a restored backup. Nothing new is sealed; cloud copies are fetched again and local ones must be entered again), `temporarily-unavailable` (the helper is not answering: nothing is dropped, sealed records wait, it is asked again shortly).

## Architecture Overview

```
script -> kit reader / skill-runtime reader -> POST /credentials/all (loopback, per-agent bearer)
       -> credential token listener -> serviceCredentialService.brokerRoute
       -> credentialsLockService.request (hold, one prompt) -> host presence | Vault Helper
       -> in-memory credentials.json array

Security tab -> window.api.credentialsLock -> credentials-lock:* IPC -> credentialsLockApi / localAgentService
```

## Integration Points

- [Service Credentials](../service_credentials/README.md) — owns delivery (broker or file), materialization and storage; the lock decides which.
- [Agent Vault](../vault/vault.md) and [helper](../vault/helper_tech.md) — mutually exclusive with the lock; the helper seals records and raises the Phase 2 prompts.
- [Local agents kit contract](../local_agents/kit_contract_tech.md) — the kit reader and helper version 1.29.1, the floor for a locked agent.
- [Folder agent turns](../local_agents/agent_turn.md) (the turn lock) and [scheduled commands](../local_agents/commands.md) — the window is kept open by a held turn; scheduled commands and scheduled prompt turns feed the Inbox card.
- Inbox (glossary entry in [the project index](../../README.md)) — the `credentials_locked` card.

## Known limits

- **A macOS `promptTouchID` sheet cannot be cancelled in Phase 1.** An approval after the hold ended still unlocks, because it is real presence; new reads join it. Phase 2 cancels the helper's sheet.
- **Intel Macs without a T2 chip are untested.**
- **The Run Script window gets no credentials**, so it shows no unlock notice.
- **A Job's own schedule gets no Inbox card**; only an agent's schedules (commands and prompts) do.
- **A forked child never removes its parent's scratch files.** Since kit 1.29.1 neither reader recreates the scratch directory once it is gone.
- **A new `openai_compatible` credential lists no models until Cinna is relaunched**, which the live spec's arrange step works around.
