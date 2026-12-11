import { useState } from 'react'
import { Check, Loader2, ShieldAlert, ShieldCheck, X } from 'lucide-react'
import { AnswerDeliveryError } from '../../utils/answerError'
import { rememberReplyUncertainty, useReplyUncertainty } from '../../hooks/useReplyUncertainty'
import {
  describeGrantScope,
  describePermissionAction,
  describePermissionResource,
  isConnectorAction,
  permissionGrantPatterns,
  type LocalPermissionRequest
} from '../../../../shared/localAgentRequests'
import { ambientMeshStyle } from '../ui/ambientMesh'

interface PermissionRequestBlockProps {
  request: LocalPermissionRequest
  /**
   * The engine's request id (`per_*`), which is also the address the answer is
   * posted to. Having one does not make a block answerable — a historical
   * block may carry its id too — `interactive` does.
   */
  requestId?: string
  /**
   * True while the engine is still parked on this request. May turn false
   * while this block's own answer is in flight; the block keeps its buttons
   * until that answer settles.
   */
  interactive: boolean
  /**
   * What the transcript records was decided, when this block is replayed from
   * history. Comes from the paired `tool_result` the runner emits on settle.
   */
  decision?: string
  /**
   * The stream has said this ask is settled, and the line saying how has not
   * arrived yet — they are two port messages, not one. Keeps the block at its
   * live height with its buttons disabled until `decision` lands in their
   * place, so an ask settled by expiry or by another window does not collapse
   * and jump whatever sits below it (ux_rules §1).
   */
  awaitingDecision?: boolean
  onAnswer: (
    requestId: string,
    reply: 'once' | 'always' | 'reject'
    /**
     * Resolves with what the answer did. `remembered` is false when *Always
     * allow* could not be written to the agent folder — the action still went
     * ahead, but no rule was stored and this block must not say one was.
     */
  ) => Promise<{ remembered?: boolean } | void>
}

/**
 * An agent asking to do something its permission profile does not already
 * allow, rendered inline in the transcript.
 *
 * The sibling of {@link AskUserQuestionBlock}, and deliberately built the same
 * way: a `tool`-kind part with a reserved tool name, matched in `MessageStream`
 * and rendered as a widget. No new stream-part kind exists for either.
 *
 * The three buttons are OpenCode's own `once | always | reject` enum rather
 * than a desktop vocabulary mapped onto it — with one deliberate exception.
 * **`always` stops in the main process:** the runner records the grant against
 * this agent's folder and replies `once`, because OpenCode's own saved grants
 * are user-global and would silently authorise every other folder agent. That
 * is why the button can say "for this agent" and mean it, and why the line
 * under the buttons names the pattern that will be remembered — a grant is
 * wider than the ask exactly once, when a URL becomes its origin, and that is
 * the case a user would not otherwise see coming.
 */
export function PermissionRequestBlock({
  request,
  requestId,
  interactive,
  decision,
  awaitingDecision,
  onAnswer
}: PermissionRequestBlockProps): React.JSX.Element {
  // **Which** answer is in flight, not merely that one is. Three buttons all
  // dimming together tells the user nothing about the decision they just made,
  // and this is the one widget in the app where that decision is a permission
  // (ux_rules §1: async state is inline, in the button).
  const [busy, setBusy] = useState<'once' | 'always' | 'reject' | null>(null)
  const [answered, setAnswered] = useState<{
    reply: 'once' | 'always' | 'reject'
    remembered?: boolean
  } | null>(null)
  const [error, setError] = useState<string | null>(null)
  const uncertainty = useReplyUncertainty(requestId, interactive && request.allowRemember === false)
  const uncertain = !!uncertainty.reason || uncertainty.checking

  // **Held live while its own answer is in flight.** The stream's
  // `input_resolved`, and the optimistic store update beside it, can land
  // before `onAnswer` resolves — so `interactive` may already be false while
  // `answered` is not yet set. Dropping the buttons in that gap collapsed the
  // block for a frame and jumped everything below it (ux_rules §1).
  const live = (interactive || busy !== null) && !!requestId && !answered
  // Settled elsewhere, outcome still in transit: look live, answer nothing.
  const holding = !live && !!awaitingDecision && !answered && !decision
  // What *Always allow* would write, in the same words the main process will
  // store it in — derived from the shared helper rather than restated here, so
  // the promise on screen and the rule in `desktop.json` cannot drift apart.
  const grantPatterns = permissionGrantPatterns(request)
  const grantScope = describeGrantScope(request.action, grantPatterns)
  // **Only when the rule is wider than the ask.** For a path or a command the
  // pattern *is* the resource listed two rows above, so the line restated it in
  // prose with no delimiters — a sub-line that repeats what it sits under
  // (ux_rules §7). It survives for the two cases where the grant genuinely
  // covers more than what is on screen: a URL widened to its origin, and an ask
  // with no resources at all, which can only be remembered as the whole action.
  // A connected server's tool is the third: its rule covers the tool with any
  // input, and the block shows one.
  const scopeIsWider = isConnectorAction(request.action) || grantPatterns.some((entry) => entry.scope !== 'exact')
  // A chat runtime keeps its grants for the chat, not for an agent.
  const keptFor = request.rememberScope === 'chat' ? 'chat' : 'agent'

  const answer = async (reply: 'once' | 'always' | 'reject'): Promise<void> => {
    if (!requestId || busy || uncertain) return
    setBusy(reply)
    setError(null)
    try {
      const outcome = await onAnswer(requestId, reply)
      setAnswered({ reply, remembered: outcome?.remembered })
    } catch (err) {
      if (err instanceof AnswerDeliveryError && err.result.code === 'uncertain') rememberReplyUncertainty(requestId, err.message)
      setError(err instanceof Error ? err.message : String(err))
    } finally {
      setBusy(null)
    }
  }

  return (
    <div
      data-tone={live || holding ? 'permission' : undefined}
      style={ambientMeshStyle(requestId ?? String(request.action))}
      className={
        'ambient-block rounded-lg border px-3.5 py-3 ' +
        (live || holding ? 'border-[var(--color-warning)]/50' : 'border-[var(--color-border)] opacity-90')
      }
    >
      <div className="flex items-start gap-2.5">
        {live || holding ? (
          <ShieldAlert size={16} className="shrink-0 mt-0.5 text-[var(--color-warning)]" />
        ) : (
          <ShieldCheck size={16} className="shrink-0 mt-0.5 text-[var(--color-text-muted)]" />
        )}
        <div className="min-w-0 flex-1">
          <div className="text-[13px] font-medium text-[var(--color-text)]">
            {/*
              The action as a phrase: `external_directory` and `webfetch` are
              the engine's names for these, and "asking to run
              external_directory" is not a question anyone can answer. An
              action this table has never seen still names itself.
            */}
            {live || holding
              ? `The agent is asking to ${describePermissionAction(request.action)}`
              : `Permission to ${describePermissionAction(request.action)}`}
          </div>
          {request.resources.length > 0 && (
            <ul className="mt-1 space-y-0.5">
              {request.resources.map((resource, i) => {
                // A command ask's resource is the grant's scope as JSON; the
                // card shows the command and its folder, not the key.
                const shown = describePermissionResource(request.action, resource)
                return (
                  <li key={i} className="min-w-0">
                    <div className="text-[12px] font-mono text-[var(--color-text-secondary)] break-all">
                      {shown.text}
                    </div>
                    {(shown.cwd || shown.note) && (
                      <div className="text-[11px] text-[var(--color-text-muted)] break-all">
                        {[shown.cwd && `in ${shown.cwd}`, shown.note].filter(Boolean).join(' · ')}
                      </div>
                    )}
                  </li>
                )
              })}
            </ul>
          )}

          {/*
            What a connected server would be sent. Scrolls inside its own box:
            a long input must not push the buttons off the screen.
          */}
          {request.toolInput && (
            <pre
              tabIndex={0}
              role="group"
              aria-label="What it would send"
              className="mt-2 max-h-48 overflow-auto rounded-md border border-[var(--color-border)] bg-[var(--color-bg-secondary)]
                px-2.5 py-2 text-[11px] font-mono leading-relaxed text-[var(--color-text-secondary)] whitespace-pre-wrap break-words"
            >
              {request.toolInput}
            </pre>
          )}

          {(answered || decision) && (
            <div className="mt-2 inline-flex items-center gap-1.5 text-[12px] text-[var(--color-text-muted)]">
              <Check size={12} />
              {/*
                "Remembered" is claimed only where main says the rule was
                actually written. A store that refused the write still allows
                the action — the user said yes — so the honest line is that it
                was allowed once and will be asked again.
              */}
              {/*
                Full stops, because the same block re-rendered from history
                shows `decision` — the runner's own sentence — and the two
                spellings sat side by side across a reload of one conversation.
              */}
              {decision ??
                (answered?.reply === 'reject'
                  ? 'Denied.'
                  : answered?.reply === 'always'
                    ? answered.remembered
                      ? `Allowed, and remembered for this ${keptFor}.`
                      : 'Allowed once — the rule could not be saved.'
                    : 'Allowed once.')}
            </div>
          )}

          {(live || holding) && (
            <div className="mt-2.5 flex flex-wrap items-center gap-2">
              <button
                type="button"
                disabled={!live || busy !== null || uncertain}
                onClick={() => void answer('once')}
                style={request.allowRemember === false ? { minWidth: 112 } : undefined}
                className="inline-flex items-center gap-1.5 px-3 py-1.5 rounded-lg text-xs font-medium
                  bg-[var(--color-accent)] hover:bg-[var(--color-accent-hover)] text-white
                  disabled:opacity-50 transition-colors"
              >
                {busy === 'once' ? (
                  <Loader2 size={13} className="animate-spin" />
                ) : (
                  <Check size={13} />
                )}
                {busy === 'once' ? 'Allowing…' : 'Allow once'}
              </button>
              {/*
                Offered for every ask, including one the engine calls unsavable.
                `request.savable` is OpenCode's `save[]` and it is deliberately
                not consulted: it describes what *its* store would keep — only
                ever `["*"]`, everything, for every agent on the machine — and
                this button does not write there. The grant is derived from the
                resources above and kept in this agent's folder.
              */}
              {request.allowRemember !== false && <button
                type="button"
                disabled={!live || busy !== null || uncertain}
                onClick={() => void answer('always')}
                className="inline-flex items-center gap-1.5 px-3 py-1.5 rounded-lg text-xs font-medium
                  border border-[var(--color-border)] hover:bg-[var(--color-bg-hover)]
                  text-[var(--color-text)] disabled:opacity-50 transition-colors"
              >
                {busy === 'always' ? (
                  <Loader2 size={13} className="animate-spin" />
                ) : (
                  <ShieldCheck size={13} />
                )}
                {busy === 'always' ? 'Remembering…' : 'Always allow'}
              </button>}
              <button
                type="button"
                disabled={!live || busy !== null || uncertain}
                onClick={() => void answer('reject')}
                style={request.allowRemember === false ? { minWidth: 96 } : undefined}
                className="inline-flex items-center gap-1.5 px-3 py-1.5 rounded-lg text-xs font-medium
                  border border-[var(--color-border)] hover:bg-[var(--color-bg-hover)]
                  text-[var(--color-text-secondary)] disabled:opacity-50 transition-colors"
              >
                {busy === 'reject' ? (
                  <Loader2 size={13} className="animate-spin" />
                ) : (
                  <X size={13} />
                )}
                {busy === 'reject' ? 'Denying…' : 'Deny'}
              </button>
            </div>
          )}

          {/*
            Under the buttons, for the reason the hint below is: an error that
            rendered above them pushed a refused answer's controls down under
            the pointer the user was about to retry with (ux_rules §1).
          */}
          {(error || (live && uncertainty.reason)) && <div className="mt-2 text-[12px] text-[var(--color-danger)]">{uncertainty.reason ?? error}</div>}

          {/*
            Below the buttons, not above them: a line that sits over a control
            the user is about to click would move it as it renders (ux_rules
            §1). It is static for the life of the block — the pattern is a
            function of the ask, not of what has been clicked — so nothing here
            moves while the user decides.
          */}
          {(live || holding) && request.allowRemember !== false && scopeIsWider && (
            <div className="mt-2 text-[11px] text-[var(--color-text-muted)] break-all">
              Always allow remembers {grantScope} for this {keptFor} only.
            </div>
          )}
        </div>
      </div>
    </div>
  )
}
