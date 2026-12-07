# The OpenCode Engine Contract — what is verified, how, and under what conditions

**Status:** verified against the real binary on **3 September 2026**, `opencode` **1.18.27**,
`darwin-arm64`. Two probe rounds: the first without a model credential (protocol and transport), the
second with a live OpenAI credential (real turns, real tools, real permissions).

> **Every measurement here is of the 1.x line, and Cinna now drives OpenCode 2 only** (pinned
> `2.0.27`; a configured 1.x is refused). What is checked on the pinned 2.x binary, each with its own
> test, is the generated [OpenCode Interface Contract](contracts/opencode_interface.md); a finding below
> that no entry there pins is **unconfirmed on 2.x**, however firmly it is stated. Where 2.x is known to
> differ the section says so: questions now arrive over ACP form elicitation, MCP tools sit behind Code
> Mode's `execute`, and the session database is Cinna's own (`OPENCODE_DB`) rather than the user's.

> **The desktop no longer speaks HTTP to this engine.** Since phase 3 of the agent runtime plan a
> folder agent's turn spawns `opencode acp` and speaks the Agent Client Protocol to it over stdio —
> see [The ACP Engine Contract](acp_contract.md), which is the live one. This document is kept for
> two reasons: it is the record of what was measured about the **engine itself** — the config
> readers, the model catalogue, the provider limits, the transports, and the permission-store defect
> in §4 that is the whole reason the desktop holds its own grants — and the source cites it by
> section number in a dozen places. **Sections about the HTTP surface are marked RETIRED in place**,
> with what replaced them. Nothing unmarked here is stale.

This document exists because **the engine contract is the one part of Local Agents that our tests
cannot check.** Every test in `src/main/agents/drivers/**` and `src/main/engine/**` runs against
a fake at the HTTP boundary. A fake built from the OpenAPI document is faithful to the *document* —
and the document declares at least one endpoint that does not exist and omits nothing about an event
that is never emitted. So a wrong assumption here passes the entire suite and fails in the app.

**Governing rule: an assumption about the engine is unverified until someone has watched the binary
do it.** This file records exactly what has been watched, what has not, and what was believed and
turned out to be false. Rows marked *assumed* are not weaker tests — they are **untested**.

Companion documents: [The Local Engine, Runtimes & Prompt Assembly](engine.md) (what the desktop
builds around this contract) and [Technical Details](engine_tech.md).

---

## 1. Conditions — what was run

Reproduce with these exact conditions or the results do not transfer.

| | |
|---|---|
| Version | `1.18.27` (`opencode --version`), the value then pinned in `src/shared/runtimePins.ts` (`RUNTIME_PINS.opencode.cli`), which `src/shared/engine.ts` re-exports as `PINNED_ENGINE_VERSION` |
| Platform | `darwin-arm64` |
| Asset | `opencode-darwin-arm64.zip` from `https://github.com/anomalyco/opencode/releases/download/v1.18.27/…` |
| SHA-256 | `149b0c6d272d0059b8b5ffcd18c84b24f1d6cbf585942b10e60c601211992eb1` — matched byte for byte, twice, on separate downloads. This is the digest recorded in `src/shared/runtimePins.ts`, which `src/main/engine/binaryResolver.ts` reads as `ENGINE_ASSETS` |
| Extraction | `tar -xf` on the `.zip`; the `opencode` binary sits at the **archive root** |
| Launch | `opencode serve --port <N> --hostname 127.0.0.1`, with `OPENCODE_SERVER_USERNAME` / `OPENCODE_SERVER_PASSWORD` and `OPENCODE_CONFIG` in the environment |
| Model | `openai` / `gpt-4o-mini`, a real service-account key, supplied to the config as `{env:OPENAI_API_KEY}` |
| Agent | one config-defined agent, addressed as `POST /api/session {"agent": "<key>"}` |

The OpenAPI document is served at **`GET /doc`** — 162 paths, OpenAPI 3.1.0. (`/openapi.json`,
`/api/doc` and `/spec` all return a ~2.8 KB SPA fallback, not the spec.) A saved copy is worth
keeping beside any future probe; it is the only machine-readable description of the surface.

**There are two parallel API surfaces** — `/api/*` and a bare legacy one (`/session`, `/permission`,
`/question`, `/event`). Use `/api/*`. Do not mix them: they differ in behaviour, not just in path
(see §3, heartbeats).

---

## 2. Verified — watched, not inferred

> **RETIRED, in part.** The transport, session, event-stream, tool-call and question findings below describe the HTTP server, which nothing reaches any more; the equivalents over ACP are in [the ACP contract](acp_contract.md) §2–§3. What is *not* retired is the permission material — the ask's own shape informed the ACP mapping, and §4's store defect is unchanged, because it is a property of the engine's database and not of how it was asked.

### Transport and process

| Behaviour | Evidence |
|---|---|
| `serve --port N --hostname 127.0.0.1` | both flags exist and are spelled exactly so; `--help` confirms `--port` default is **`0`** and `--hostname` default is `127.0.0.1` |
| Loopback only | `lsof` shows `127.0.0.1:PORT` only; the LAN address refuses |
| `GET /api/health` | returns exactly `{"healthy":true}` |
| Basic auth enforced | **401** with no header and with a wrong password, on `/api/health`, `GET /api/event` **and** `POST /api/session` |
| `OPENCODE_CONFIG` honoured **by the v1 reader only** | `GET /config` returns the file's contents — with `{env:…}` **already substituted**, so that response contains **live API keys**. Never log it, never forward it to the renderer. The v2 reader, which is the one that decides what a session can run on, never consults this variable — §9.5.3 |
| Config-defined agents addressable | an `agent` entry in the config is accepted by `POST /api/session {"agent": …}` and its `prompt` and `permission` take effect — **provided the v2 reader has the file and the entry inlines its prompt**; §9.5.3–4. An agent name it does not know is not rejected, it simply runs with no system prompt |
| `--mdns` | defaults the hostname to `0.0.0.0`. **Never pass it.** This is why the `--hostname` assertion in the engine tests is load-bearing rather than decorative |

### Sessions and prompting

- **`POST /api/session`** takes `{id?, agent?, model?, location:{directory, workspaceID?}}` **in the
  body**. Returns `{data:{id:"ses_*", projectID, location, …}}`. (`directory` as a *query* parameter
  belongs to `GET /api/session`, a different call — an easy and costly confusion.)
- **`POST /api/session/{id}/prompt`** takes `{prompt:{text, files?, agents?}, delivery?, resume?}`
  and returns **`{data: SessionInputAdmitted}`** — `{admittedSeq, id:"msg_*", sessionID, …}`. **It is
  an admission acknowledgement, not the answer.** The turn is consumed from a separate SSE
  subscription. This inverts the shape relative to A2A's `sendMessageStream`.
- `agent` and `model` are properties of the **session**, set at creation. A session therefore binds
  to `engineManager.agentKey(agentId)` when it is opened, which is what makes the Phase 5 fix
  (answering from the config the running process *loaded*) load-bearing rather than incidental.
- Ids are prefixed and stable: `ses_*`, `msg_*`, `per_*`, `que_*`, `psv_*`.
- Every response is wrapped in a **`{data: …}`** envelope.

### The event streams

Two streams, **not interchangeable**, and neither is sufficient alone.

| | `GET /api/event` (global) | `GET /api/session/{id}/event` (durable) |
|---|---|---|
| Variants | **88** | **28** |
| Deltas (`*.delta`) | yes | **no** |
| `permission.v2.*`, `question.v2.*` | yes | **no** |
| `session.idle`, `session.error` | present in the schema (idle never fires — §3) | **no** |
| **`step.started` / `step.ended` / `step.failed`** | yes | **yes** |
| Resumable | **no — `parameters: []`, no `after`, no query params at all** | yes, `?after=<seq>` |
| Scope | every session on the process | one session |

**The consequence:** token streaming, permissions and questions exist only on the *unresumable*
stream. Global events *carry* `durable:{aggregateID, seq}` — but there is nowhere to send the cursor
back, so carrying it is not the same as resuming.

**But the resumable stream *can* report the end of a turn**, and an earlier draft of this document
said the opposite. `session.next.step.ended` **is one of the 28 durable variants** (verified against
`SessionDurableEvent.oneOf`). The claim "neither stream alone survives a drop" was true of
`session.idle` and false of the event that actually terminates a turn (§3). One `?after=<seq>` replay
therefore carries **both** halves of a recovery — the words that were missed *and* the fact that the
turn ended — which is why the runner needs no separate completion probe after a reconnect.

**Wire format.** `GET /api/event` emits `data: {json}` lines interleaved with `: heartbeat`
**comment** lines. A parser that splits on `data: ` will glue a heartbeat onto the previous payload;
it must tolerate comments and blank lines. **The legacy `/event` differs** — it emits
`server.heartbeat` as a real *data* event rather than an SSE comment.

### Observed event order, for a plain answer

```
session.next.prompt.admitted   seq 1     ← durable.seq == the admittedSeq from POST /prompt
session.next.prompted          seq 2
session.next.step.started      seq 3
session.next.text.started      seq 4     (no text)
session.next.text.delta        (no durable block at all)  'hello'
session.next.text.delta                                   ' from'
session.next.text.delta                                   ' the'
session.next.text.delta                                   ' probe'
session.next.text.ended        seq 5     text: 'hello from the probe'   ← CUMULATIVE
session.next.step.ended        seq 6     finish: 'stop'
```

Three facts in that trace, each load-bearing:

1. **Deltas are true deltas; `text.ended` carries the whole text.** `StreamPartsAccumulator` expects
   each part's *cumulative* text and computes the delta itself, so the runner must accumulate before
   handing it over. Getting this backwards is invisible on a plain sequential stream — see §5.
2. **`session.next.text.delta` carries no `durable` block.** Deltas are not durable events, which is
   why the global stream genuinely cannot replay them, at the event level and not merely the
   endpoint level.
3. **`admittedSeq` equals the `durable.seq` of `prompt.admitted`** (observed as `1`, then `7` on the
   next turn of the same session), so it is a sound `?after=` cursor value.

### Tool calls

```
session.next.tool.input.started   {callID, name:'bash'}
session.next.tool.input.delta     {delta:'{"'} … {delta:'echo'} … {delta:' hi'}     ← JSON, streamed
session.next.tool.input.ended     {text:'{"command":"echo hi"}'}
session.next.tool.called          {callID, tool:'bash', input:{command:'echo hi'}, provider:{executed:false}}
```

A tool-calling turn emits **`step.ended{finish:'tool-calls'}`** and then, after the tool result,
**`step.ended{finish:'stop'}`**. So `finish` discriminates a *step* boundary from a *turn* boundary.

**Tool execution works in headless `serve` mode.** Confirmed by the `write` tool creating a real file
on disk. (This was twice reported as broken during probing; both reports were wrong — see §6.)

### Permissions

`permission.v2.asked`, observed payload:

```json
{ "id": "per_067302566001QS8HG7C1F6LeBj",
  "sessionID": "ses_…",
  "action": "edit",
  "resources": ["notes.txt"],
  "save": ["*"],
  "source": {"type":"tool","messageID":"msg_…","callID":"call_…"} }
```

- Reply: `POST /api/session/{id}/permission/{requestID}/reply` with
  `{"reply":"once"|"always"|"reject", "message"?}`. The enum maps exactly onto the design's
  **Allow once / Always / Deny** — nothing needed inventing.
- **`action` is coarser than the tool**: the `write` tool asked for `action: "edit"`.
- **`resources` is a *relative* path** — it carries no folder scoping.
- **`save` is `["*"]`** — the only savable pattern offered is *everything*.
- Replying **`once` persists nothing**: `GET /api/permission/saved` stayed empty until the moment
  `always` was sent. **This is the hook that makes a correct per-agent policy possible — see §4.**

#### How a configured permission is resolved — read out of the binary, not watched

These four facts govern every pattern the desktop writes into `CONVERSATION_PERMISSIONS`. They were
read from the 1.18.27 binary rather than exercised over HTTP, which is stated plainly because
nothing in this repository's tests can fail if a later version changes them. **Each one fails in the
direction of `allow`.**

- **The matcher is not a glob.** `Wildcard.match` regex-escapes the pattern, then rewrites `*` → `.*`
  and `?` → `.`, anchors it `^…$`, and rewrites a trailing `" .*"` to `"( .*)?"` (which is what makes
  `sudo *` also match a bare `sudo`). So `*` crosses `/` freely and **there is no `**`**: `**/.env`
  compiles to something requiring a slash and never matches a `.env` at the worktree root. `*.env` is
  the spelling that covers `.env`, `credentials/.env` and `deep/nested/.env` alike
- **Resources are `path.relative(worktree, file)`, and the worktree is the session's
  `location.directory`** — the agent folder. So a root-level `.env` arrives as the literal string
  `.env`, with no leading segment for a `**` to bind to
- **`evaluate` is a `findLast` over the concatenated rule list.** The **last** matching rule wins,
  not the most specific one, and the desktop's block merges *after* OpenCode's own base profile.
  Two consequences: `'*': 'ask'` takes effect because it lands after their allow-everything; and
  `read: {'*': 'allow'}` switches the engine's built-in `.env` protection **off**, leaving the
  desktop's own secret-file entries as the only defence. Within one permission name, `fromConfig`
  preserves object key order, so `'*'` must be written first and the narrow shapes after it
- **The shell tool asks under `bash` with the full command text** of each command node, redirection
  included (`ShellTool.collect`), and **`external_directory` fires only for the path arguments of a
  fixed command list** (`cd`, `rm`, `cp`, `mv`, `mkdir`, `touch`, `chmod`, `chown`, `cat`, …). So the
  folder is a boundary for the *file tools* only: `cat credentials/.env`, `curl -d @credentials/.env`
  and `python3 -c "open('~/.ssh/id_rsa')"` all run with no prompt under a `bash: allow` profile. The
  desktop states this on the Permissions card rather than pretending otherwise — see
  [Local Agent Permissions](permissions.md#the-folder-is-a-boundary-for-the-file-tools-not-for-the-shell)

### Questions

*1.x, over its HTTP bus. On 2.x a question reaches Cinna as an ACP `elicitation/create` instead — see [the ACP contract](acp_contract.md#questions-arrive-as-form-elicitations--on-2x).*

`question.v2.asked` carries `{id:"que_*", sessionID, questions:[{question, header,
options:[{label, description}], multiple?, custom?}], tool:{messageID, callID}}`.

Near-isomorphic to the desktop's own `AskQuestion`
(`src/renderer/src/utils/askUserQuestion.ts`) but **not identical**: OpenCode says `multiple`, the
desktop says `multiSelect`; OpenCode requires `header` and option `description`, the desktop treats
both as optional. A mapping layer, not a cast.

Answers go to `POST /api/session/{id}/question/{requestID}/reply` with **`{answers: string[][]}`** —
one array of selected labels per question. That is structurally different from the A2A relay, where
an answer is simply the next user turn. `POST …/question/{requestID}/reject` takes **no body**, and
is the clean exit that stops a parked question wedging a session.

`GET /api/permission/request` and `GET /api/question/request` return **pending** requests, so one
orphaned by an app restart can be re-fetched rather than lost. Both are scoped by a `location` query
parameter that defaults to the server's cwd — and that filtering proved **unreliable** in probing
(returned `[]` and `null` for locations that definitely had sessions). Do not rely on it.

---

## 3. Disproven — declared but absent, or documented and false

> **RETIRED.** Every item here is about the HTTP/OpenAPI surface (`session.idle`, `POST …/wait`, the cursorless global event stream). None of them exists over ACP, where a turn ends on a stop reason returned by `session/prompt`. Kept because the *lesson* — a fake built from a specification is faithful to the specification — is the reason [the ACP contract](acp_contract.md) exists too.

**These are the ones that pass every test.** Each is in the OpenAPI document or the event schema, so
a fake built from the document implements them faithfully.

| Claim | Reality |
|---|---|
| **`session.idle` ends a turn** | **Never emitted.** Three turns, watched on **both** `/api/event` and the legacy `/event`. Every turn ends at `session.next.step.ended` and nothing follows. It is in the 88-variant schema and does not occur |
| **`POST /api/session/{id}/wait` reports idleness** | **503 in 0.016 s**, body `{"_tag":"ServiceUnavailableError","message":"Session wait is not available yet","service":"session.wait"}`. **Declared in the OpenAPI document, not implemented in this version.** Not a timeout and not a transient outage — do not retry it |
| The durable stream has no `session.idle` / `session.error` | True — but this does **not** mean it cannot complete a turn. `step.ended` is durable, and `step.ended` is the real terminal signal. See the note in §2 |
| `GET /api/event` can resume | `parameters: []` — no `after`, no query parameters at all |
| Saved permissions are scoped per project | `projectID` is **`"global"`** for every session, always — see §4 |
| `{env:…}` substitution is reliable | Observed to **silently fail once**, producing a provider `401 "Missing bearer or basic authentication in header"` — i.e. *no* key sent — with a config that was structurally identical to a working one. Unexplained. If a turn 401s at the provider, suspect substitution before suspecting the credential |

**The turn-completion signal is therefore `session.next.step.ended`**, and nothing else. A runner
that waits for `session.idle`, with `POST /wait` as its backstop, hangs on **every single turn** —
both mechanisms are dead and the fallback chain is circular.

**Do not test `finish === 'stop'`.** `SessionNextStepEnded.data.finish` is a bare `{"type":"string"}`
in the schema — **no enum, no constraint** — so the terminal set cannot be read off the spec and any
list of it is a guess. The two possible rules fail in opposite directions: `=== 'stop'` hangs the turn
forever the moment a real turn ends with `length`, `content-filter` or anything else unenumerated,
which is the same invisible lock-held-forever failure through a narrower door; whereas terminating on
an unrecognised value ends a turn early, which is **visible and recoverable — the user simply asks
again.** So the correct rule inverts the test: **terminate by default, and treat continuation as the
enumerated exception** — currently the single observed value `'tool-calls'`. The vocabulary matches
the AI SDK's `FinishReason`, whose other members are all terminal; that is corroboration, not proof.

---

## 4. The permission scoping defect — proven end to end

**One "Always" click grants every folder agent access to everything, permanently, and the grant is
shared with the user's own OpenCode installation.**

This is not inference. The reproduction, in order:

1. Config sets `write`/`edit` to `ask`. Session A opened with `location.directory` = folder **A**.
   Prompt: write a file. → `permission.v2.asked` fires with `action:"edit"`, `resources:["notes.txt"]`,
   `save:["*"]`.
2. Reply `{"reply":"always"}` → `204`. The file is written in folder A.
3. `GET /api/permission/saved` → `[{ "id":"psv_…", "projectID":"global", "action":"edit", "resource":"*" }]`.
   **No directory. No session. No agent.**
4. Session B opened with `location.directory` = folder **B** — a different agent folder that was
   never granted anything. Same prompt. → **zero permission events**, and the file is written
   silently.
5. The engine process is killed and a **new** one started. `GET /api/permission/saved` still returns
   the grant. It lives in **`~/.local/share/opencode/opencode.db`** — a **user-global** store,
   outside our app data directory, **shared with the user's own OpenCode install**.

Three separate failures compound here:

- **No folder scoping.** `projectID` is `"global"` regardless of the session's directory, regardless
  of whether that directory is a git repository, and regardless of the server's own cwd. All three
  were tested.
- **No resource scoping.** The savable pattern offered is `*`, so the grant is "edit anything". A
  user who believes they are allowing *"edit `notes.txt`"* is allowing *"edit everything"*.
- **No application scoping.** Because the store is user-global and survives restarts, grants leak
  **out** into the user's personal OpenCode usage and **in** from it.

**Consequences for the desktop, and the way out.**

The way out is **not** to adopt OpenCode's store. It is the opposite, and it follows directly from
"replying `once` persists nothing":

> **Only ever reply `once` or `reject`. Never send `always`.** Keep durable grants desktop-side,
> per agent, and auto-answer a matching ask with `once`. OpenCode's saved-permission store then
> stays empty forever, and "Always, for this agent" means what it says.

This **reverses** the earlier decision recorded as "OpenCode is authoritative because the desktop
cannot opt out of its store". The desktop can opt out; the premise was wrong.

**That design is now built** — see [Local Agent Permissions](permissions.md). The grant is written to
the agent folder's `app-data/desktop.json` on the answer path, the engine is told `once`, and a later
ask a grant covers is answered `once` automatically with no block written to the transcript at all.
`ALWAYS_GRANTS_ENABLED`, the constant that used to withhold the button, is **deleted rather than
flipped**, exactly as its own comment required: what replaced it is a model, not a `true`.

Two things follow for anyone editing that path:

- **`always` must never leave the process**, and there are two locks on it: the answer handler
  converts it, and the runner's engine door downgrades a stray one to `once` and logs at `error`.
  Neither is redundant — a caller that settled a request with `always` some other way would write the
  user-global row above, and no test at the HTTP fake would see it
- **"for this agent" is a claim only the desktop's own store can make**, so `permissionDecisionText`
  says "Allowed, and remembered for this agent." only where the write landed, and says "Allowed, and
  remembered **by the engine**." for an `always` reply that reached the stream from another client on
  the same `opencode serve`. A grant that will authorise every folder agent must not be recorded as
  if it were scoped to one.

### 4.1 Per-folder, per-session permissions *are* achievable — the mechanism, and it is what shipped

The defect is narrower than it first reads. **Only the saved-grant store is global. The permission
*question* is per-session**, and that is where the decision is made.

Two layers, and both now work:

| Layer | Scope | Status |
|---|---|---|
| **Static policy** — the `permission` block on each agent entry in the generated engine config (`CONVERSATION_PERMISSIONS`, `configGenerator.ts`) | **per agent entry** | **Verified working**: setting `write: ask` on the agent entry produced an ask; setting it to `allow` did not. *Caveat: differentiation between two agents with different profiles in one config was not A/B tested — only that a per-agent block takes effect.* |
| **Dynamic grants** — "Always allow" | user-global in OpenCode | Broken there (§4). **Built desktop-side**: `permissionGrantService`, stored per agent folder. See [Local Agent Permissions](permissions.md) |

The desktop-side mechanism, resting only on verified facts:

1. `permission.v2.asked` carries **`sessionID`** *(verified)*.
2. The desktop opened that session itself with `location.directory` = the agent folder, so it holds
   the `sessionID → agentId → folder` mapping *(verified — sessions are created by the runner)*.
3. Therefore **every permission question is attributable to exactly one folder agent at the moment it
   is asked**, with no reliance on `projectID`.
4. Replying **`once` persists nothing** *(verified)*. So:
   - grant matches a desktop-held per-agent rule → auto-reply `once`, **and write no block**;
   - no match → render the block; **Once** → `once`, **Deny** → `reject`, **Always allow** → record
     the rule in `desktop.json` *keyed by agent*, then reply `once`.
5. OpenCode's saved store stays empty, and `projectID: "global"` never gets a chance to matter.

This is **better** granularity than OpenCode offers, not merely equivalent: the engine's `save` only
ever offers `["*"]`, whereas a desktop-held rule is scoped to the action *and* the resource the user
actually saw.

One thing the implementation had to add that this sketch did not anticipate: **a desktop-held rule is
matched by string work, never by compiling the pattern to a regular expression.** A resource is very
often a command line the *model* wrote, so `rm -rf build/*` stored as a wildcard also covered
`rm -rf build/../../Documents` — auto-answered, with no block and nothing to see afterwards. The
stored grant therefore carries an explicit scope (`exact` / `origin` / `action`) instead of relying on
which asterisks look like wildcards.

### 4.2 The hole in that plan — pre-existing grants. Still open

*Narrowed since: Cinna's OpenCode processes run on a database of their own (`OPENCODE_DB` under
`<userData>/acp/opencode-data/`), so a grant in the user's `~/.local/share/opencode/opencode.db` no
longer reaches them — provided 2.x keeps saved grants in the session database as 1.x did, which has not
been watched. What stays open is the general point: a grant already in whichever database the engine
opens is honoured without an ask. See [The Local Engine](engine.md#cinnas-opencode-keeps-its-own-database).*

**Nothing in the shipped design closes this.** The desktop can only gate what it is **asked** about. If `~/.local/share/opencode/opencode.db`
already carries a matching grant — from the user's own OpenCode usage, or from anything else that
has driven this engine on this machine — the engine **allows without asking**, and no desktop-side
policy is consulted. Step 4 above never runs. Unchanged by the move to ACP, and one degree harder to
address: there is no HTTP API left to read that store through.

That store is outside our app data directory and predates our process. So a complete policy needs a
reconciliation step: at engine start, read `GET /api/permission/saved` and either prune rows
(`DELETE /api/permission/saved/{id}`, verified to return 204) or surface them to the user. **Pruning
mutates state the user's own OpenCode install depends on**, so it must be a consented action, not a
silent one — a rule that applies to the app exactly as it applied to the probe that created a grant
and had to remove it.

---

## 5. Why the fakes could not have caught any of this

Worth stating plainly, because it generalises past this feature.

Every finding in §3 and §4 is a case where **the fake was correct and the fake was not the binary.**
`session.idle` is in the schema. `POST /wait` is in the OpenAPI document with a 204 response. A
`projectID` field exists and looks like scoping. A fake built from the document implements all three,
every test passes, and the app hangs on its first turn.

The related trap, one level down, is a test that only exercises the *easy* input. The
cumulative-versus-delta convention is the sharpest instance: handing the accumulator the raw engine
delta instead of the running total **passed 19 of 19 tests**, because for a plain sequential stream
both conventions produce byte-identical output. Two ordinary inputs separate them — a chunk identical
to its predecessor (an LLM emitting `**`, `the `, a double space), where the wrong convention makes
the accumulator skip it as a no-op and the answer is silently one chunk short; and a block-level
`text.ended` after more than one delta, where the whole text is appended twice.

**The rule for anyone adding to `agentTurn/`:** if a behaviour is only in the schema, it is
unverified. Mark it, and prefer a design that degrades visibly when the assumption is wrong.

---

## 6. Corrections — beliefs that were held and were false

Recorded because a confident wrong finding is more expensive than an open question, and three of
these were reported to the team before being caught.

| Believed | Actually |
|---|---|
| "Tool execution fails in headless serve mode — probably the probe sandbox" | **Both halves wrong.** A grandchild process writes and spawns shells fine in that sandbox, and with a correct config OpenCode's `write` tool created a real file. The failing runs had a broken config |
| "The permission ask flow may not work over HTTP; no `permission.v2.asked` was ever seen" | It works. It was never reached because the tool failed first, for the unrelated reason above |
| "The durable cursor is available on the global stream too" | The **seq** is carried; the **resume** is not. `GET /api/event` takes no parameters |
| "'Always' grants persist in `desktop.json`" (original plan) | They persist in OpenCode's user-global SQLite store |
| "OpenCode is authoritative for saved grants; the desktop cannot opt out" | The desktop **can** opt out, by never sending `always` — see §4 |
| "`--port 0` gives an OS-assigned port" | `--help` says default `0`, but `--port 0` really binds **4096**; a second `serve` against a taken 4096 comes up *silently* on an unpredictable port |
| "The config's providers are not available to the v2 runner; cause unknown" (§9, 3 Sep) | The cause was not the providers. `OPENCODE_CONFIG` reaches only the v1 config reader, so the v2 catalog the runner consults had no config at all for a session located in an agent folder — §9.5.3 |
| "An unavailable model fails 50–120 s after the prompt" (§9) | **0.4 s**, in the engine's log, and **never on the wire**. The 50–120 s was time-to-notice — §9.5.5 |
| "Neither stream alone survives a drop — the resumable one cannot see completion" (an earlier draft of **this file**) | True of `session.idle`, **false** of the event that actually ends a turn. `step.ended` is one of the 28 durable variants, so one `?after=` replay carries both the missed content and the turn's end. Caught by the dev agent reading the variant list rather than trusting this document |

---

## 7. Still unverified

> **RETIRED.** These were open questions about the event streams and the HTTP surface. The ones that outlived the transport are in [the ACP contract](acp_contract.md) §6.

Not weaker evidence — **no evidence**. Each is a place to look first when something behaves oddly.

1. **Whether a `durable.seq` from the *global* stream is a valid `?after=` cursor on the
   *per-session* stream.** The two share the `durable` envelope and `aggregateID`, which is why it
   should hold, but it has not been watched. **This is the highest-value target for the next probe**,
   because being wrong is silent: a replay that starts too early is absorbed by the accumulator's
   never-shrink rule; too late loses content with nothing reporting it.
2. **Whether `?after=` is exclusive or inclusive.** The code is inclusive-tolerant by construction
   (the `length >=` guards in `setText`/`toolResult`/`settleRequest` absorb a re-delivered event), so
   this is robustness rather than a live risk — but it is an assumption.
3. **Whether `text.ended`, `tool.called`, `tool.success` or `tool.failed` ever omits
   `assistantMessageID`.** If any of them does, the part is filed under a different identity from the
   events that built it and the whole block is duplicated into the transcript. All four are durable
   variants that the heal path replays, and the durable stream's own field set on them has never been
   watched. `TurnStream` now defends all four with first-owner-wins (`streamOwner`, keyed by
   `textID` / `reasoningID` / `callID`), so being wrong here is absorbed rather than visible — which
   is precisely why only a probe, and not a test, can settle it.
4. **Whether OpenCode recycles `per_*` / `que_*` ids across restarts.** The pending-request registry
   keys on request id alone, with no session scoping.
5. **Where a permission or question falls relative to the text stream** — whether one can arrive
   before the first `text.started`, and how a parked request interleaves with deltas.
6. **The download sequence as the app runs it** — `downloadToFile` → `extractArchive` → `chmod` →
   `rename`, including the staging rename and the lost-race branch. Every *piece* is hand-verified;
   the sequence has only run against fakes.
7. **The packaged contract path** — `contractStore.ts`'s `process.resourcesPath` branch has never
   executed. One `npm run build:mac:unsigned` settles it.
8. **The config-resolution rules in §2 were *read* out of the binary, not exercised over HTTP.**
   `Wildcard.match`'s compilation, `evaluate`'s `findLast`, `ShellTool.collect`'s full-command-text
   ask and `external_directory`'s fixed command list are transcriptions of code, and every pattern in
   `CONVERSATION_PERMISSIONS` depends on all four. `configGenerator.test.ts` pins our profile against
   a **simulation** of that algorithm, so a version that changes it leaves the suite green and the
   profile silently wrong — a missed pattern fails open. **Re-read all four on a version bump**, or
   settle them the other way with a probe: point a warm engine at a folder holding `.env`,
   `credentials/.env` and `credentials/README.md`, prompt for a `cat` of each, and record which
   raised `permission.v2.asked`.
8. **Every platform except `darwin-arm64`.** The other five assets' digests are recorded and
   unverified.
9. ~~**Which config-file provider entries the v2 runner treats as *available*, and what makes one
   so.**~~ **Settled 3 Sep 2026 — §9.5.** The entries were never the variable: `OPENCODE_CONFIG` is
   read by the v1 config loader only, and the v2 loader the runner consults never saw our file at
   all. `OPENCODE_CONFIG_DIR` is the lever.
10. ~~**What the desktop's event subscription receives when the engine fails to resolve a
    model.**~~ **Settled 3 Sep 2026 — §9.5.4. Nothing.** `prompt.admitted` and `prompted` arrive and
    then the stream is silent; the desktop waits on its own ceiling. A *provider* failure is the
    opposite — `session.next.step.failed` carries it — which is why the two must not be conflated.
11. **The 160 ms window in which every models.dev provider is "available"** (§9.5.8). A readiness
    probe for a *canonical* provider id can pass inside it, before our config has supplied the
    credential, and the turn then 401s at the provider. Whether it is worth closing — and it is not
    obvious that it can be closed from outside, since the config's `anthropic` and models.dev's
    `anthropic` are the same id — is open.

---

## 8. Runbook — how to re-verify

> **RETIRED.** This runbook starts `opencode serve`. The ACP runbook — which is what the desktop now depends on — is [the ACP contract](acp_contract.md) §7. Both still begin by fetching and checking the pinned asset, and that first step is unchanged.

Keep this reproducible; the contract will move when the pinned version does.

```bash
# 1. Fetch and check the pinned asset
curl -sSL -o oc.zip \
  https://github.com/anomalyco/opencode/releases/download/v1.18.27/opencode-darwin-arm64.zip
shasum -a 256 oc.zip     # must equal the digest in src/shared/runtimePins.ts
tar -xf oc.zip && chmod +x opencode && ./opencode --version

# 2. Serve, authenticated, on loopback, with a config that defines a provider and an agent
cd <agent-folder>
OPENAI_API_KEY="$(cat key.txt)" OPENCODE_CONFIG=<cfg>.json \
OPENCODE_SERVER_USERNAME=c OPENCODE_SERVER_PASSWORD=p \
  ./opencode serve --port 47315 --hostname 127.0.0.1 --print-logs --log-level DEBUG

# 3. Pull the spec, subscribe BEFORE prompting, then prompt
curl -s -u c:p http://127.0.0.1:47315/doc > openapi.json
curl -sN -u c:p http://127.0.0.1:47315/api/event > events.ndjson &
SES=$(curl -s -u c:p -X POST http://127.0.0.1:47315/api/session \
  -H 'content-type: application/json' \
  -d '{"agent":"<key>","model":{"providerID":"openai","id":"gpt-4o-mini"},
       "location":{"directory":"<agent-folder>"}}' | jq -r .data.id)
curl -s -u c:p -X POST "http://127.0.0.1:47315/api/session/$SES/prompt" \
  -H 'content-type: application/json' -d '{"prompt":{"text":"…"}}'
```

**Conditions that matter, learned the hard way:**

- **Subscribe to `/api/event` before `POST /prompt`**, or the opening deltas are lost — the global
  stream cannot replay them.
- **Use `--print-logs --log-level DEBUG`.** Without it the server logs one line and a provider `401`
  is invisible; the tool-execution failure that misled two rounds of probing would have been obvious.
- **A permission test needs a tool that can actually run.** A tool failing for an unrelated reason
  never reaches the permission gate, and the absence of `permission.v2.asked` then looks like a
  missing feature. Prove the tool works with `allow` first, then set it to `ask`.
- **Clean up `~/.local/share/opencode/opencode.db` afterwards.** A probe that replies `always` writes
  a real grant into the user's own OpenCode state. Remove it with
  `DELETE /api/permission/saved/{id}` (204). Sessions left behind are harmless; grants are not.
- **Never commit or echo the credential**, and prefer a short-lived key: `GET /config` returns the
  resolved configuration **with the key substituted in**.

## 9. Model resolution in the v2 session runner — observed 3 Sep 2026, in the desktop's own engine

Found by debugging a live run, not by a probe: every folder-agent turn the desktop had made that day
ran on a model nobody configured. Verified against the engine the app itself spawned (1.18.27,
`OPENCODE_CONFIG` = the generated `opencode.json`, four provider entries with keys), by reading
`~/.local/share/opencode/opencode.db`, `GET /api/session/{id}/message`, the engine log, and the
binary's own resolve function. Nothing in this section is inferred from the OpenAPI document.

### 9.1 What the engine actually did

| Session | `model` sent at `POST /api/session` | Model the turn ran on | Outcome |
|---|---|---|---|
| Four desktop-opened sessions (`agent` + `location` only, no `model`) | none | `opencode/muse-spark-1.3-contributor-free` (three), `nano-gpt/google/gemini-3.8-flash` (one) | free model: answered, **every tool call failed in ~3 ms**; nano-gpt: `HTTP 401 … missing_api_key` |
| Probe, `{providerID:"anthropic", id:"claude-sonnet-4-6"}` — the **canonical** config entry, key present | explicit | none | `SessionRunnerModel.ModelUnavailableError: Model unavailable: anthropic/claude-sonnet-4-6`, logged as `Failed to drain Session` **~50–120 s after the prompt** |
| Probe, `{providerID:"anthropic-29e5d862", id:"claude-sonnet-4-6"}` — the custom second-key entry | explicit | none | same error; adding `options.baseURL` to the custom entry (a separate `serve` on another port) changed nothing |
| Probe, `{providerID:"opencode", id:"muse-spark-1.3-contributor-free"}` | explicit | that model | answered; `read cinna-agent.json` → `Unable to read cinna-agent.json`, both from `~/Documents/…` and from a copy under `/private/tmp` |

The agent's configured `model` (`agent.<key>.model = "anthropic-29e5d862/claude-sonnet-4-6"`, and
`GET /agent` confirms the engine parsed it) **was never used**. `GET /provider` (v1) lists all four
config entries under `connected`; that is not the list the runner consults.

### 9.2 The resolve rule, read from the binary

`SessionRunnerModel.resolve` (chunk containing `"SessionRunnerModel.ModelUnavailableError"`),
de-minified:

```
resolve(session):
  if session.model:
      X = model.available().find(providerID == session.model.providerID && id == session.model.id)
      if !X: fail ModelUnavailableError(providerID, modelID)
  else:
      Z = model.default()
      X = supported(Z) ? Z : model.available().find(supported)
      if !X: fail ModelNotSelectedError(sessionID)
  provider = provider.get(X.providerID)
  connection = connection.active(provider.integrationID ?? X.providerID)
  build the SDK model from X, with auth from the connection (or request.body.apiKey / api.settings.apiKey)

supported(m) = m.api.type == "aisdk" && m.api.package in
               { "@ai-sdk/openai", "@ai-sdk/anthropic", "@ai-sdk/openai-compatible" (url required) }
```

Consequences that matter to the desktop:

1. **The session's own `model` is the only per-session input.** The agent's `model` in the config
   is not read on this path — re-confirmed over ACP, where selecting a mode never moved the
   session's model either. Opening a session without stating a model means "engine's default, or
   the first supported model in `available()`", which is how a free OpenCode model, and once a
   provider with no key, got chosen silently. The desktop therefore states the model **twice**: as
   the config's top-level `model` and again on the session.
2. **`available()` is not the config's provider list.** `google/gemini-3.8-flash` from the config
   *was* in `GET /api/model` (`api.type:"aisdk"`, `api.package:"@ai-sdk/google"`,
   `request.body.apiKey` set), so config providers can reach it — yet `anthropic/claude-sonnet-4-6`
   from the same config resolved as unavailable. **Settled in §9.5: it is not the entries that
   differ, it is which config the engine read for that session.** Note `@ai-sdk/google` is not in
   `supported()` at all: a Gemini credential can never be a default here, even when it is
   available.
3. **An unavailable model produces no event.** *(Corrected in §9.5.)* The engine logs
   `Failed to drain Session` about **0.4 s** after `prompt` — not the 50–120 s recorded here, which
   was wall-clock time to notice rather than the engine's own — and emits **nothing** on
   `/api/event` after `session.next.prompted`. The desktop is in its streaming state with nothing
   to show and nothing coming, so what ends it is its own 20-minute ceiling and not the engine.
4. **Model refs use `{providerID, id}`.** `{providerID, modelID}` is rejected at `POST /api/session`
   (the response is not JSON). `POST /api/session/{id}/model {model: ModelRef}` exists to re-point
   a remembered session, alongside the `/agent` re-point the runner already does.

### 9.3 The tool failures on the free model

`read`, `bash` and `glob` all failed within ~3 ms of `tool.called`, with `provider.executed:false`
and error type `unknown`. Not a permission decision (`read` is `allow` in the agent's effective
rules, `GET /agent`, and no `permission.v2.asked` was emitted), not `~/Documents` protection (same
failure from `/private/tmp`). The `read` tool's error mapping in the binary is
``mapError(e => isBinary|Limit|Decode|Size ? e.message : `Unable to read ${path}`)`` — every other
cause collapses to that one string, so the message is not evidence of anything. Whether this is the
same "broken config" failure §6 recorded, a property of the free `opencode` gateway, or something
else, is **not determined**; it was only ever observed on `opencode/muse-spark-*`, which is the
only model that resolved in this engine.

### 9.4 What the desktop did about it — done, 3 Sep 2026

All three items this section originally listed as open are closed. **§9.5 is the evidence**; this is
the index from finding to change.

| Finding | Change | Commit |
|---|---|---|
| The session's `model` is the only per-session input (§9.2) | `buildEngineConfig` records each agent's `{providerID, id}`; `engineManager.agentModel` answers it from the config the running process **loaded**; `openSession` sends it at create and re-points a remembered session with `POST …/model` | `49ff879` |
| `available()` never saw our config at all (§9.5.3) | `OPENCODE_CONFIG_DIR` points the v2 reader at `<userData>/engine` | `01971a2` |
| The v2 reader substitutes neither `{env:}` nor `{file:}` (§9.5.4) | provider entries carry `env: ["CINNA_ENGINE_KEY_…"]`; an agent's prompt is inlined | `01971a2` |
| `ModelUnavailableError` reaches no event (§9.5.5) | a turn asks `GET /api/agent` and `GET /api/model` before it opens a session, and fails with a sentence naming what is missing | `a9c72cb` |
| Catalog and agents are per-location and boot lazily (§9.5.6) | that probe carries `?location[directory]=<the agent folder>`, which is also what warms the location | `acadf19` |
| The wait holds the per-agent lock, and `anyHeld()` blocks every reconcile | the readiness wait ends on the turn's abort signal | `c848baf` |

The credential question the original text listed as the blocker — the v2 credential surface
(`POST /api/integration/{id}/connect/key`, `POST/DELETE /api/credential/{id}`, the `credential`
table in `opencode.db`) — **was never reached and should stay unreached.** `provider.<key>.env`
does the job with no write to the user-global store at all, which matters for the same reason §4
matters: that store is shared with the user's own OpenCode install. The guess in the original text
that §8's recipe resolved because `OPENAI_API_KEY` was *also* in the process environment was
right in mechanism and wrong in detail — it is the integration's env method that supplies the
credential, and naming our own variable in the config is what registers one.

---

## 9.5 Why the config's providers were not "available" — settled 3 Sep 2026

§9 left one question open and everything else in this feature waiting on it: what makes a
config-file provider entry *available* to the v2 session runner. **The entries were never the
variable. The engine has two config readers, our file reached only one of them, and it is the other
one that decides what a session can run on.**

### 9.5.1 Conditions — these differ from §1 and the difference matters

| | |
|---|---|
| Binary | the desktop's own managed copy, `<userData>/engine/opencode-1.18.27/opencode`, `--version` → `1.18.27` |
| Credentials | **none**. Every key below is a dummy (`sk-ant-dummy…`). "Available" and "authenticated" are separable, and every result here was reached without one |
| Isolation | `XDG_DATA_HOME` and `XDG_CONFIG_HOME` pointed at a scratch directory, so nothing touched `~/.local/share/opencode/opencode.db` or the user's own `~/.config/opencode`. `.db` and `.db-wal` mtimes were unchanged afterwards |
| Launch | `serve --port <N> --hostname 127.0.0.1 --print-logs --log-level DEBUG`, cwd = the directory holding the generated config |
| Sessions | `location.directory` deliberately pointed at a directory **outside** the config's own tree, which is what a folder agent's session does |
| Also used | a local HTTP server impersonating an OpenAI-compatible gateway, so the exact request the engine builds — headers and system prompt — could be read off the wire |

### 9.5.2 `GET /api/model` *is* `model.available()`

Read out of the binary: the `server.model` route group handles `model.list` as
`yield* t(i.model.available())`, and `server.provider` handles `provider.list` as
`provider.available()`. So the question "is this model available to the runner" is answerable with
one authenticated GET, with no session, no prompt and no spend. Every result below rests on that.

The filter itself, de-minified from the `CatalogV2` service:

```
providerAvailable(p, integration):
  if p.disabled:                              false
  if typeof p.request.body.apiKey == "string": true
  if integration?.connections.length:          true
  else:  p.integrationID === undefined && !integration

model.available() = model.all().filter(m => providerAvailable(m.providerID) && m.enabled)
```

### 9.5.3 `OPENCODE_CONFIG` is a v1-only variable

The v2 `Config` service (`@opencode/v2/Config`) builds its document set from exactly two places:

```
ct = <the global config directory>                       // Global.config = OPENCODE_CONFIG_DIR ?? ~/.config/opencode
be = up({targets: [".opencode", "opencode.jsonc", "opencode.json"],
         start: <the location's directory>, stop: <the project directory>})
```

**`process.env.OPENCODE_CONFIG` appears nowhere in it.** That variable is read by the *v1* config
service, which is why `GET /config`, `GET /agent` and `GET /provider` all showed our providers and
our agent while the runner could not resolve any of them — §9.1's "`GET /provider` (v1) lists all
four under `connected`; that is not the list the runner consults" was the visible edge of this.

A v1-shaped file is migrated on the way in (`isV1` triggers on any of `provider`, `agent`,
`permission`, `mode`, …), so the shape of our config was never the problem either.

The consequence for the desktop is exact: the engine's cwd is `<userData>/engine`, but a session's
`location.directory` is the **agent's folder**, and the walk goes up from there. Nothing in
`~/Documents/…/invoice-reader`'s ancestry is `<userData>/engine`, so the v2 loader saw an empty
config for every folder-agent session.

**One variable, four runs, one difference:**

| Run | `OPENCODE_CONFIG` | `OPENCODE_CONFIG_DIR` | `opencode.json` in cwd | Session located | Result |
|---|---|---|---|---|---|
| A | yes | — | no | cwd | `/api/model`: only `opencode`'s own 31 models |
| B | yes | — | yes | a **sub**directory of cwd | resolves; real request to Anthropic → **HTTP 401 invalid key** |
| B′ | yes | — | yes | an unrelated tree | `SessionRunnerModel.ModelUnavailableError` |
| D | yes | **yes** | yes | an unrelated tree | resolves; real request to Anthropic → **HTTP 401** |
| F | yes | — | yes | an unrelated tree | `ModelUnavailableError` (D with the one variable removed) |

D versus F is the whole finding: same file, same environment, same cwd, same session — only
`OPENCODE_CONFIG_DIR` differs.

### 9.5.4 The v2 reader substitutes nothing

The v1 loader resolves `{env:VAR}` and `{file:path}` (`ConfigVariable.substitute`). The v2 loader
reads the file, parses JSONC and decodes it. **There is no substitution step**, and both of the
desktop's placeholders were silently wrong because of it:

- `provider.<key>.options.apiKey = "{env:NAME}"` reaches the catalog as those characters. Confirmed
  in `GET /api/model`: `request.body.apiKey` was literally `"{env:PROBE_KEY_ANTHROPIC}"`. It makes
  the provider *available* — it is a string — and then sends the placeholder to the provider as the
  key.
- `agent.<key>.prompt = "{file:./prompts/<key>.md}"` reaches the model **as those characters, in
  place of the system prompt.** Read off the gateway: `messages[0].role == "system"`, content
  containing `{file:` and not one word of the file. `GET /api/agent` reports the same literal in
  `system`, while the v1 `GET /agent` reports the file's resolved text — the two readers disagreeing
  in the open.

**What does work, both watched end to end:**

- `provider.<key>.env = ["NAME"]`. The v1→v2 migration carries it, and the `config-provider` plugin
  turns it into an integration with an `{type:"env", names:["NAME"]}` method.
  `GET /api/integration` then shows `connections: [{"type":"env","name":"NAME"}]` for that provider
  — for a **canonical** id (`anthropic`) and for a **custom** one (`anthropic-29e5d862`,
  `openai-compatible-<hash>`) alike, which is what the desktop needs since it must carry a second
  credential of the same type. The gateway received `Authorization: Bearer sk-echo-dummy-777`, the
  exact value of the named variable, with no `apiKey` anywhere in the config file.
- `agent.<key>.prompt = "<the text>"`. The gateway received it as the system prompt, ahead of the
  engine's own `<env>` block and its skills block.

Note the migration puts a canonical entry's `apiKey` in `request.body` and a custom entry's in
`request.headers["x-api-key"]` — an asymmetry that matters only if you go back to `options.apiKey`.

### 9.5.5 What `ModelUnavailableError` looks like on the wire — nothing

Subscribed to `GET /api/event` before prompting, session located outside the config's tree:

```
session.next.prompt.admitted
session.next.prompted
<silence>
```

The engine logs `ERROR message="Failed to drain Session" cause="SessionRunnerModel.ModelUnavailableError: …"`
**0.4 s** after the prompt — §9's "50–120 s" was time-to-notice, not the engine's. No
`step.started`, no `step.failed`, no `session.error`, nothing on the durable stream either. So there
was nothing for the HTTP runner's stream to map, and it had to ask whether the engine was ready
before it prompted. **That guard went with the runner**: over ACP a model the engine cannot resolve
fails the `session/prompt` itself, as a JSON-RPC error the driver reports — late, but as an error
rather than a silent hang, which is what the guard was protecting against.

**A provider failure is the exact opposite and must not be conflated with it.** With the model
resolved and a bad key, the same subscription carries:

```json
{"type":"session.next.step.started","data":{"agent":"probe-agent",
  "model":{"id":"claude-sonnet-4-6","providerID":"anthropic-29e5d862","variant":"default"}}}
{"type":"session.next.step.failed","data":{"error":{"type":"unknown",
  "message":"Provider request failed with HTTP 401: {…\"message\":\"invalid x-api-key\"…}"}}}
```

`step.started` carrying the **resolved** model is the cheapest diagnostic in the whole system: it is
the engine saying out loud what it decided to run on.

### 9.5.6 A healthy engine is not a usable engine for 30–60 seconds

Not looked for; found by a test that failed and then passed unchanged. `GET /api/health` returns
`{"healthy":true}` about a second after spawn. After that, on this machine with a warm
`~/.cache/opencode/models.json`, it took **30 to 60 seconds** before either

- `GET /api/model` returned anything at all — a turn in that window gets `ModelUnavailableError`,
  which is to say silence; or
- a config-defined agent was addressable — a turn in that window runs **with no system prompt**, and
  the model receives only the engine's own `<env>` block. The folder agent then answers as a generic
  assistant, and nothing anywhere says why.

The second one cost an hour of this probe: a config difference was "reproduced" three times before
the variable turned out to be *first turn after start* rather than anything in the file. Any future
probe should run one throwaway turn before measuring, and any future reading of "the agent ignored
its prompt" should check the clock first.

**And the wait is per *location*, which is the part that is easy to get wrong.** `GET /api/agent`
and `GET /api/model` take a `location` query parameter — a **deep object**, so
`?location[directory]=/path` (`location=/path` is a schema rejection and a 400), and the engine
`boots location services` for a directory the first time anything uses it. Unscoped, both endpoints
answer for the server's own working directory, which is warm within seconds and says nothing about
the folder a session will run in. Watched both ways on a fresh process: with an **unscoped** probe
reporting agent-and-model ready, the first turn in a fresh folder still went out **with no system
prompt**; with the probe **scoped to that folder**, the same first turn carried it. A readiness
check is therefore only meaningful at the location it is about — and asking is also what warms it.

### 9.5.7 Reproducing this

```bash
SP=/tmp/probe; mkdir -p $SP/enginehome $SP/elsewhere
cat > $SP/enginehome/opencode.json <<'JSON'
{ "$schema": "https://opencode.ai/config.json",
  "provider": { "anthropic": { "env": ["MY_KEY"] } },
  "agent": { "a1": { "mode": "primary", "description": "d",
                     "model": "anthropic/claude-sonnet-4-6",
                     "prompt": "SENTINEL. You are a probe." } } }
JSON
XDG_DATA_HOME=$SP/data XDG_CONFIG_HOME=$SP/cfg \
OPENCODE_CONFIG_DIR=$SP/enginehome OPENCODE_CONFIG=$SP/enginehome/opencode.json \
MY_KEY=sk-ant-dummy OPENCODE_SERVER_USERNAME=c OPENCODE_SERVER_PASSWORD=p \
  ./opencode serve --port 47401 --hostname 127.0.0.1 --print-logs --log-level DEBUG &

# wait for the catalog — this is §9.5.6, and it is not optional
until [ "$(curl -s -u c:p localhost:47401/api/model | jq '.data|length')" != "0" ]; do sleep 5; done

SES=$(curl -s -u c:p -X POST localhost:47401/api/session -H 'content-type: application/json' \
  -d '{"agent":"a1","model":{"providerID":"anthropic","id":"claude-sonnet-4-6"},
       "location":{"directory":"'$SP'/elsewhere"}}' | jq -r .data.id)
curl -s -u c:p -X POST localhost:47401/api/session/$SES/prompt \
  -H 'content-type: application/json' -d '{"prompt":{"text":"hi"}}'
```

A `401` from the provider in the log is the pass. `ModelUnavailableError` is the failure this
section is about. Drop `OPENCODE_CONFIG_DIR` to see it come back.

### 9.5.8 The catalog's first publish is a false-ready window

Polled `GET /api/model` at 50 ms through a fresh start, against the desktop's own generated config:

```
t= 1.00s   0 models   providers: []
t= 1.42s  7502 models providers: [302ai, abacus, …, anthropic, …, opencode, …]   ← ~200 of them
t= 1.58s    49 models providers: [anthropic, anthropic-41989285,
                                  openai-compatible-f266bfdc, opencode]
```

The middle state is the whole models.dev catalog. It exists because
`providerAvailable`'s last branch — `integrationID === undefined && !integration` — is true for
every provider until the *integration* list is populated, so for ~160 ms everything is "available".
Two consequences, opposite in sign:

1. **"Non-empty but missing the model" is a real transient, not a config mismatch.** Our custom
   entries (`anthropic-<hash>`, `openai-compatible-<hash>`) exist only after the config transform
   lands, and they are exactly what a second credential of a type and every OpenAI-compatible
   gateway become. A readiness check that failed fast on a non-empty catalog would break those and
   nothing else. **This is why `awaitEngineReady` polls rather than deciding on the first answer.**
2. **A canonical entry can pass the check too early.** `anthropic/claude-sonnet-4-6` is present at
   `t=1.42s` from models.dev, before our config has loaded, so a probe in that window says ready
   for a provider that has no credential yet. The turn then reaches the provider unauthenticated
   and fails with a **401** rather than hanging — visible and recoverable, which is the direction
   this whole design errs in — but it is a real 160 ms hole and nothing distinguishes the two
   `anthropic`s from outside. Recorded rather than engineered around; see §7 item 11.

### 9.5.9 A custom entry's models have no limits, and zero becomes `max_tokens: 0`

Found by the first live turn on the fixed config, then reproduced without a
credential. A **canonical** provider key is a models.dev key, so its models arrive with real
windows — `anthropic/claude-sonnet-4-6` carries `limit: {context: 1000000, output: 128000}`. A
**custom** entry has no catalog behind it, and a model the config declares as
`{"claude-sonnet-4-6": {"name": "…"}}` lands in `GET /api/model` as:

```json
{ "limit": {"context": 0, "output": 0}, "capabilities": {"tools": false, "input": [], "output": []},
  "cost": [] }
```

`SessionRunnerModel` passes `limits: {context: x.limit.context, output: x.limit.output}` straight
into the request executor, and the **Anthropic** transport sends that as `max_tokens`. Two custom
entries differing only in `limit`, both pointed at a probe server, one turn each:

```
POST /messages   max_tokens = 0       stream = true   tools: 12    ← no `limit` in the config
POST /messages   max_tokens = 32000   stream = true   tools: 12    ← limit {context, output}
```

The first is the live failure verbatim: `400 invalid_request_error "stream cannot be true when
max_tokens is 0"`.

Four things worth keeping:

- **The config key is `models.<id>.limit` and its shape is `{context, output, input?}`** —
  `context` and `output` are required, `input` optional (`ConfigProviderV1.Model`). There is **no
  per-provider default to set instead**: the provider schema is `api`, `name`, `env`, `id`, `npm`,
  `whitelist`, `blacklist`, `options` and carries no `limit`, so per-model is the only lever.
- **The OpenAI-compatible transport omits `max_tokens` entirely**, so the identical zero limit is
  invisible on a gateway and shows up only on Anthropic. A fix aimed at the symptom would have been
  aimed at one transport.
- **`capabilities.tools: false` does not turn tool calling off.** Both turns above carried **12
  tools**. Setting `tool_call` in the config would be worse than leaving it: the migration builds
  `capabilities` from `{tools: tool_call ?? false, input: modalities?.input ?? [], output:
  modalities?.output ?? []}`, so declaring `tool_call` alone empties the modality lists, which
  `model.small()` filters on.
- **`cost: []` had no effect on the request.** It would affect the engine's own `model.small()`
  choice for title generation; the desktop does not use that path.

### 9.5.10 Three transports, and the fourth that catalogues but cannot run

`SessionRunnerModel` builds an SDK model from a resolved catalog entry, and it has exactly three
branches:

```
if api.type == "aisdk" && api.package == "@ai-sdk/openai"                        → OpenAI
if api.type == "aisdk" && api.package == "@ai-sdk/anthropic"                     → Anthropic
if api.type == "aisdk" && api.package == "@ai-sdk/openai-compatible" && api.url  → compatible
else fail UnsupportedApiError(providerID, modelID,
                              api.type == "aisdk" ? `${type}:${package}` : type)
```

Note the third needs a **url** as well as a package name; the other two do not.

**`@ai-sdk/google` is not among them**, and that is a live user-facing hang rather than a curiosity.
A `gemini` credential emitted under OpenCode's canonical `google` key catalogues perfectly: the
models appear in `GET /api/model`, `provider.available()` includes them, a session opens against
one. Then the turn dies with

```
SessionRunnerModel.UnsupportedApiError: Unsupported API for google/gemini-2.5-flash: aisdk:@ai-sdk/google
```

— and **like `ModelUnavailableError` (§9.5.5) it is reported on no event at all.** The two failures
are therefore indistinguishable from the desktop's side and share one consequence: the turn sits
until the client's own ceiling. They need distinguishing at different moments, though, and that is
why the desktop treats them differently: "not in the catalog yet" can be fixed by waiting, and
"catalogued but undrivable" never can, so the readiness probe polls on the first and returns
immediately on the second.

### 9.5.11 Gemini over Google's OpenAI-compatible endpoint

The way out of §9.5.10 for Gemini is not a different SDK — it is a different endpoint. Google
publishes an OpenAI-shaped API for the Gemini models, so the credential is emitted as an
OpenAI-compatible custom entry rather than as the canonical `google` key. Watched at a probe server
standing in for that endpoint, with the desktop's **real generated config** and a dummy key:

```
POST /v1beta/openai/chat/completions
Authorization: Bearer sk-gem-dummy-777
{ "model": "gemini-2.5-flash", "stream": true, "tools": [ …12… ],
  "messages": [ {"role":"system", …the agent's prompt…}, {"role":"user", …} ] }
```

Five things that answers:

- **The path composes correctly from a base URL with no trailing slash.** The compatible provider
  appends `/chat/completions`; `…/v1beta/openai/` would have produced a double slash.
- **The credential travels as `Authorization: Bearer <key>`**, out of the `env` name in the config
  — the same mechanism as every other custom entry (§9.5.4).
- **The model id goes out bare** — `gemini-2.5-flash`, not `models/gemini-2.5-flash`. This matches
  what `src/main/llm/gemini.ts` already stores: its `listModels()` strips the `models/` prefix
  Google's REST API returns.
- **Tool calling survives the route** — 12 tools, the same as any other transport.
- **`max_tokens` is not sent at all**, because the compatible transport never sends it (§9.5.9). So
  the `limit` on a Gemini entry does not shape the request; it feeds the engine's own context
  accounting, and Google applies its own default reply ceiling. **No longer true on 2.2.5**
  (fake provider, 2026-12-07): the compatible transport sends `max_completion_tokens`, so the
  Gemini `limit.output` must fit every model (32,768, what the API lists for Gemini 4 Carbon).
- **Gemini 4 refuses a tool call replayed without its `thought_signature`** (400, real API,
  2026-12-07). OpenCode 2.2.5 sends `extra_content.google.thought_signature` back unchanged
  (fake provider, same day).

**Settled live on 3 Sep 2026.** When this section was first written no request had ever reached
Google, and the body, the bare model id and the key format were inference from Google's published
compatibility layer rather than observation. A live desktop turn on a real Gemini key then answered
through this route, so Google accepts all three as written. Both provider paths the desktop emits
are now confirmed against a real credential: an Anthropic second credential as a custom
`@ai-sdk/anthropic` entry, and Gemini as a custom `@ai-sdk/openai-compatible` entry here. An
`openai` custom entry has still never been exercised on the wire against the real provider.

## Workspace chats — 2026-10

A chat mode on the Workspace tool policy runs OpenCode with its native shell, `read` and `write` in the chat's folder. The generated agent entry's `permission` is `'*': 'ask'` first — the last matching rule wins, so a pattern that misses lands on `ask`, never on `allow` — then `read: allow`, `external_directory: ask` and Cinna's `cinna_*` / `execute` allowed. Measured (entries `opencode.policy.workspace-*` in [the generated table](contracts/opencode_interface.md)): a shell command and a `write` ask; a `read` inside the session's folder runs unasked; a `read` outside asks as `external_directory`; and with one process shared by two chats `external_directory` and `read` are judged against each *session's* `session/new` cwd, not the process's. Answers go back as once; OpenCode's saved grants are user-global (§4), so the desktop keeps *Always allow* per chat. The folder is a cwd, not a sandbox.

## Native-folder handover probe — 2026-09-19

The isolated [reproduction](../../../scripts/probes/handover-folder-opencode.mjs), with
OpenCode 1.18.27 and a loopback fake provider, offers native tools alongside Cinna MCP tools.
It calls Cinna before and after same-process `session/load`. A sibling `write` under explicit
`* : ask` produces external-directory (`other`) and file (`edit`) permission asks; answering
`allow_once` leaves the exact marker on disk. This is a native-tool policy probe, not an
assertion about every adopted folder's own permission configuration. See the
[full ledger and limits](../../../drafts/cross_agents_handover_bus/probe_results.md).
