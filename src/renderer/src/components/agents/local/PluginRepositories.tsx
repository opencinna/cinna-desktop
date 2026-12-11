import { ExternalLink, Loader2, LogIn, RefreshCw, X } from 'lucide-react'
import type { PluginNeedsDto, PluginRepoNeedDto } from '../../../../../shared/pluginNeeds'
import { pluginNeedSteps, type GithubSignInState } from '../../../../../shared/pluginNeeds'
import type { GithubSignIn } from '../../../hooks/useGithub'
import type { ConnectorRuns } from '../../../hooks/usePluginNeeds'
import { OWNER_CHOOSES, REPO_STATE_TEXT, REPO_STATE_TONE, repoName } from '../../../utils/pluginNeedsText'
import { CopyCodeButton, GithubCodeSentence } from '../../chat/composerGithubNotices'
import { CredentialStatusGlyph } from '../../settings/CredentialRow'
import { SettingsButton } from '../../settings/SettingsLayout'

/** What a plugin row's repository lines act through, owned by the tab so a start in flight outlives the row. */
export interface PluginNeedsActions {
  signIn: GithubSignIn
  github: GithubSignInState | null
  onChoose: (need: PluginRepoNeedDto) => void
  onAllowAccess: (owner: string) => void
  allowError: (owner: string) => string | null
  connectors: ConnectorRuns
}

/** The GitHub sign-in every line of the group waits for, once, under them: it goes without moving a line. */
function AccountLine({ reconnect, signIn }: { reconnect: boolean; signIn: GithubSignIn }): React.JSX.Element {
  const { phase } = signIn
  const starting = phase.kind === 'starting'
  const text = phase.kind === 'error' ? phase.error
    : phase.kind === 'expired' ? 'Code expired.'
    : phase.kind === 'denied' ? 'GitHub sign-in was declined.'
    : reconnect ? 'The GitHub sign-in expired.' : 'GitHub isn’t connected.'
  return (
    <li data-plugin-github-account className="flex min-h-10 items-center gap-2 py-1">
      <CredentialStatusGlyph health={{ tone: 'warning', label: 'GitHub isn’t connected' }} size={12} />
      {phase.kind === 'pending' ? (
        <>
          <span className="min-w-0 flex-1 truncate text-[13px] text-[var(--color-text)]" title="Only enter a code Cinna shows you."><GithubCodeSentence code={phase.userCode} copyButton={null} /></span>
          <CopyCodeButton code={phase.userCode} />
          <SettingsButton onClick={signIn.cancel}><X size={14} aria-hidden />Cancel</SettingsButton>
        </>
      ) : (
        <>
          <span className="min-w-0 flex-1 truncate text-[13px] text-[var(--color-text)]" title={text}>{text}</span>
          <SettingsButton onClick={() => { if (!starting) signIn.start() }} aria-disabled={starting} aria-busy={starting}>
            {starting ? <Loader2 size={14} className="animate-spin" aria-hidden /> : <LogIn size={14} aria-hidden />}
            {reconnect ? 'Reconnect GitHub' : 'Sign in to GitHub'}
          </SettingsButton>
        </>
      )}
    </li>
  )
}

/** The Repositories group of an expanded plugin row: each role, the repository it is, where that stands, and what to do. */
export function PluginRepositories({ title, needs, actions }: { title: string; needs: PluginNeedsDto; actions: PluginNeedsActions }): React.JSX.Element | null {
  if (needs.repositories.length === 0) return null
  const account = pluginNeedSteps(needs, actions.github).find((step) => step.kind === 'github_account')
  return (
    <section aria-label={`Repositories of ${title}`} data-plugin-repositories>
      <h4 className="text-[12px] font-medium text-[var(--color-text-muted)]">Repositories</h4>
      <ul>
        {needs.repositories.map((need) => {
          const tone = REPO_STATE_TONE[need.state]
          const theirs = need.state === 'needs_choice' && !needs.canChoose && !needs.chooseUnknown
          const failure = need.state === 'needs_access' && need.owner ? actions.allowError(need.owner) : null
          const state = theirs ? OWNER_CHOOSES : REPO_STATE_TEXT[need.state]
          const name = repoName(need)
          // The glyph says a ready one is ready; any other state is said beside the repository.
          const detail = failure ?? [need.state === 'ready' ? '' : state, name].filter(Boolean).join(' · ')
          return (
            <li key={need.role} data-plugin-repository={need.role} data-repository-state={need.state} className="flex min-h-10 items-center gap-2 py-1">
              {tone && !theirs ? <CredentialStatusGlyph health={{ tone, label: state }} size={12} /> : <span className="w-3 shrink-0" />}
              <span className="max-w-[40%] shrink-0 truncate text-[13px] text-[var(--color-text)]" title={need.description ?? undefined}>{need.role}</span>
              <span className="min-w-0 flex-1 truncate text-[12px] text-[var(--color-text-muted)]" title={detail}>{detail}</span>
              {need.state === 'needs_access' && need.owner && (
                <SettingsButton onClick={() => actions.onAllowAccess(need.owner!)} title={`Allow access to ${name}`}>
                  <ExternalLink size={14} aria-hidden />Allow access
                </SettingsButton>
              )}
              {need.chosen && needs.canChoose && (
                <SettingsButton onClick={() => actions.onChoose(need)} aria-label={`${need.url ? 'Change' : 'Choose'} the ${need.role} repository`}
                  aria-disabled={actions.github === 'signed_out' || actions.github === 'expired'}
                  title={actions.github === 'signed_out' || actions.github === 'expired' ? 'Sign in to GitHub first' : undefined}>
                  {need.url ? 'Change…' : 'Choose…'}
                </SettingsButton>
              )}
            </li>
          )
        })}
        {account?.kind === 'github_account' && <AccountLine reconnect={account.reconnect} signIn={actions.signIn} />}
      </ul>
    </section>
  )
}

/** Beside a required connector that failed to connect: its Try again. */
export function ConnectorTryAgain({ name, providerId, connectors }: { name: string; providerId: string; connectors: ConnectorRuns }): React.JSX.Element {
  const pending = connectors.pending(providerId)
  return (
    <SettingsButton onClick={() => connectors.connect(providerId)} aria-disabled={pending} aria-busy={pending} aria-label={`Try ${name} again`}>
      <RefreshCw size={14} aria-hidden className={pending ? 'animate-spin' : undefined} />Try again
    </SettingsButton>
  )
}
