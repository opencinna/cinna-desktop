import { useEffect, useState, type ReactNode } from 'react'
import { useQuery } from '@tanstack/react-query'
import { Lock } from 'lucide-react'
import type { LocalAgentDto } from '../../../../../../shared/localAgents'
import {
  CREDENTIALS_LOCK_AFTER_MS,
  DEFAULT_CREDENTIALS_LOCK_AFTER_MS,
  type CredentialsEnvImportPlanDto,
  type CredentialsLockAfterMs,
  type CredentialsLockErrorCode,
  type CredentialsLockMethod,
  type CredentialsLockResult,
  type CredentialsLockSealing,
  type CredentialsLockStatusDto
} from '../../../../../../shared/credentialsLock'
import { formatVaultCountdown } from '../../../../../../shared/vault/types'
import {
  credentialsLockErrorText,
  credentialsLockResultText,
  useCredentialsLockStatus,
  useImportEnv,
  useLockCredentialsNow,
  usePlanEnvImport,
  useSetCredentialsLock
} from '../../../../hooks/useCredentialsLock'
import {
  SettingsButton,
  SettingsLabel,
  SettingsRow,
  SettingsRows,
  SettingsSection,
  SettingsStatusRow,
  SettingsSwitch,
  settingsInputClass
} from '../../../settings/SettingsLayout'
import { UpdateCredentialHelperButton } from '../UpdateCredentialHelperButton'
import { lockAfterLabel } from './vaultText'
import { ENV_IMPORT_CHANGED, EnvImportDialog } from './EnvImportDialog'
import { StableLabel } from '../../../chat/ComposerNoticePanel'

/** How an unlock is confirmed on this machine, in words (plan §3.1, §4.2). */
export const CREDENTIALS_LOCK_METHOD_TEXT: Record<CredentialsLockMethod, string> = {
  system: 'Unlocks with Touch ID or your Mac password',
  'in-app': 'Unlocks with confirmation in Cinna (no system check)'
}

export const CREDENTIALS_LOCK_TEXT = {
  switchLabel: 'Lock this agent’s credentials',
  locked: 'Locked',
  unlockedLead: 'Unlocked · locks in',
  unlockedUntilQuit: 'Unlocked until Cinna quits',
  lockNow: 'Lock now',
  scheduled: 'Scheduled runs will wait for you to unlock',
  helperOutdated: 'Update the credential helper first',
  helperOutdatedDetail: 'This agent’s helper is too old to read locked credentials.',
  approval: 'Waiting for your confirmation…',
  envImport: 'Import…',
  envReading: 'Reading…',
  envDetail: 'Scripts read them from the file without asking you.'
} as const

/**
 * Phase 2 in words, under the unlock method (plan §6). Phase 1 says nothing about it. `fresh`:
 * the key was made this session, so it is said once that sealed records stay on this Mac.
 */
export function credentialsLockSealingText(sealing: CredentialsLockSealing, fresh: boolean): string | null {
  if (sealing === 'on') {
    return fresh
      ? 'Sealed by this Mac’s Secure Enclave. Sealed local credentials don’t move to another Mac: enter them again there'
      : 'Sealed by this Mac’s Secure Enclave'
  }
  if (sealing === 'other-build') return 'Sealed by another build: enter this agent’s local credentials again here'
  if (sealing === 'temporarily-unavailable') return 'Sealed credentials can’t be opened right now: the vault helper isn’t answering'
  return null
}

/** The `.env` row's sentence (plan §3.1): how many values the lock does not cover. */
export function envOutsideText(count: number): string {
  return `credentials/.env still holds ${count === 1 ? '1 value' : `${count} values`} outside the lock`
}

/** Ticks once a second while `active`, for the countdown. */
function useNow(active: boolean): number {
  const [now, setNow] = useState(() => Date.now())
  useEffect(() => {
    if (!active) return
    setNow(Date.now())
    const id = setInterval(() => setNow(Date.now()), 1000)
    return () => clearInterval(id)
  }, [active])
  return now
}

/** A refusal (data) or a thrown call, as the sentence beside the control. */
function failureText(result: CredentialsLockResult | { ok: true } | { ok: false; code: CredentialsLockErrorCode; message?: string } | undefined, error: Error | null): string | null {
  if (error) return credentialsLockErrorText(error)
  if (result && !result.ok) return credentialsLockResultText(result)
  return null
}

/** Whether the agent has a schedule turned on here: those runs read credentials with nobody watching. */
function useHasSchedules(agent: LocalAgentDto): boolean {
  const { data } = useQuery({
    queryKey: ['local-schedules', 'list', agent.id],
    queryFn: () => window.api.localSchedules.list(agent.id),
    // Any folder agent: one without schedules (a bare agent) answers an empty list.
    enabled: !agent.vault,
    refetchOnMount: 'always',
    retry: false
  })
  return !!data?.some((item) => item.binding?.enabled)
}

/**
 * Security → Credentials Lock (plan §3.1). With the lock on, this agent's
 * credentials are never written to disk: scripts read them from Cinna, and the
 * first read after a lock asks for the user's presence. Hidden for a vault
 * agent (L2): its credentials are already inside the vault.
 *
 * One switch (rule 14) with the threat model behind its (?); when on, the
 * state with Lock now, then Lock after. The state line is filled in every
 * state and its countdown sits in a fixed-width slot, so the tick moves
 * nothing (rules 1, 19). A refusal (`denied`, `helper_outdated`, …) arrives as
 * data and is said once, last in the section, so it moves nothing above it;
 * any other action of the section clears it. Nothing closes (rule 6).
 */
export function CredentialsLockSection({ agent }: { agent: LocalAgentDto }): React.JSX.Element | null {
  // Read afresh on every visit: the helper can change on disk with no push.
  const statusQuery = useCredentialsLockStatus(agent.vault ? null : agent.id, { refetchOnMount: 'always' })
  const status = statusQuery.data ?? null
  const set = useSetCredentialsLock()
  const lockNow = useLockCredentialsNow()
  const hasSchedules = useHasSchedules(agent)
  const [helperError, setHelperError] = useState<string | null>(null)
  // Import… reads the plan first, so the confirm opens filled; the section owns both mutations (rule 5).
  const planEnv = usePlanEnvImport()
  const importEnv = useImportEnv()
  const [importPlan, setImportPlan] = useState<CredentialsEnvImportPlanDto | null>(null)
  const [importNotice, setImportNotice] = useState<string | null>(null)
  if (agent.vault) return null

  const enabled = status?.enabled ?? false
  const helperOutdated = status?.helperOutdated ?? false
  // Only turning it on waits on the helper: a lock already on can always be turned off.
  const switchBlocked = !enabled && helperOutdated
  // A helper_outdated refusal is the helper row's to say, with its button: not said twice.
  const refusedForHelper = switchBlocked && !!set.data && !set.data.ok && set.data.code === 'helper_outdated'
  // Each action clears the others' answers first, so at most one of these is set.
  const failure = (refusedForHelper ? null : failureText(set.data, set.error)) ?? failureText(lockNow.data, lockNow.error) ??
    failureText(planEnv.data, planEnv.error) ?? helperError
  const clear = (): void => { set.reset(); lockNow.reset(); planEnv.reset(); setHelperError(null) }
  const envCount = status?.envValues?.count ?? 0
  // Values no declared slot can take: still said, but nothing to offer (neutral, no Import…).
  const envImportable = status?.envValues?.importable ?? false
  const importFailure = failureText(importEnv.data, importEnv.error)
  const switchId = `credentials-lock-${agent.id}`

  return (
    <SettingsSection title="Credentials Lock">
      <SettingsRows>
        <SettingsRow>
          <div className="flex items-center gap-3">
            <div className="min-w-0 flex-1">
              <SettingsLabel htmlFor={switchId} info={<CredentialsLockInfo />}>
                {CREDENTIALS_LOCK_TEXT.switchLabel}
              </SettingsLabel>
            </div>
            <SettingsSwitch
              id={switchId}
              checked={enabled}
              // Turning it off waits on the prompt main raises; the prompt is the feedback.
              disabled={!status || set.isPending || switchBlocked}
              title={switchBlocked ? CREDENTIALS_LOCK_TEXT.helperOutdatedDetail : enabled ? 'On: credentials are never written to disk' : 'Off: credentials are files in the folder'}
              onToggle={() => {
                clear()
                set.mutate({ agentId: agent.id, lockAfterMs: enabled ? null : DEFAULT_CREDENTIALS_LOCK_AFTER_MS })
              }}
            />
          </div>
        </SettingsRow>
        {switchBlocked && (
          <SettingsRow>
            {/* Neutral: nothing is wrong with an agent whose lock is off; this is what turning it on needs. */}
            <SettingsStatusRow
              tone="neutral"
              label={CREDENTIALS_LOCK_TEXT.helperOutdated}
              detail={CREDENTIALS_LOCK_TEXT.helperOutdatedDetail}
              action={<UpdateCredentialHelperButton agentId={agent.id} onStart={clear} onFinish={setHelperError} />}
            />
          </SettingsRow>
        )}
        {enabled && status && (
          <>
            <SettingsRow>
              <LockStateRow
                status={status}
                hasSchedules={hasSchedules}
                pending={lockNow.isPending}
                onLockNow={() => {
                  clear()
                  lockNow.mutate(agent.id)
                }}
              />
            </SettingsRow>
            <LockAfterRow
              status={status}
              pending={set.isPending && set.variables?.lockAfterMs !== null}
              shown={set.isPending && set.variables?.lockAfterMs != null ? set.variables.lockAfterMs : status.lockAfterMs}
              onChange={(lockAfterMs) => {
                clear()
                set.mutate({ agentId: agent.id, lockAfterMs })
              }}
            />
            {/* Only while the file holds values: the one thing here that needs the user (rule 2). */}
            {envCount > 0 && (
              <SettingsRow>
                <SettingsStatusRow
                  tone={envImportable ? 'warning' : 'neutral'}
                  label={<span data-credentials-lock-env>{envOutsideText(envCount)}</span>}
                  detail={CREDENTIALS_LOCK_TEXT.envDetail}
                  action={envImportable ? (
                    <SettingsButton
                      onClick={() => {
                        clear()
                        planEnv.mutateAsync(agent.id).then((result) => { if (result.ok) { importEnv.reset(); setImportNotice(null); setImportPlan(result.plan) } }, () => {})
                      }}
                      disabled={planEnv.isPending}
                      aria-busy={planEnv.isPending || undefined}
                    >
                      <StableLabel label={CREDENTIALS_LOCK_TEXT.envImport} pending={planEnv.isPending} pendingLabel={CREDENTIALS_LOCK_TEXT.envReading} />
                    </SettingsButton>
                  ) : undefined}
                />
              </SettingsRow>
            )}
          </>
        )}
      </SettingsRows>
      {/* Last in the section: it appears after the user acted and moves nothing above it (rules 1, 12). */}
      {failure && <p role="alert" className="text-[13px] text-[var(--color-danger)]">{failure}</p>}
      {importPlan && (
        <EnvImportDialog
          agentName={agent.name || agent.id}
          plan={importPlan}
          // Also while a changed file is read again: nothing to dismiss mid-way.
          pending={importEnv.isPending || planEnv.isPending}
          error={importFailure}
          notice={importNotice}
          onCancel={() => { if (!importEnv.isPending && !planEnv.isPending) setImportPlan(null) }}
          onConfirm={() => {
            setImportNotice(null)
            importEnv.mutateAsync({ agentId: agent.id, token: importPlan.token })
              .then(async (result) => {
                // Closes on success only; a refusal stays beside the button (rule 6).
                if (result.ok) { setImportPlan(null); return }
                if (result.code !== 'env_changed') return
                // The file changed under the dialog: read it again in place, and say so.
                const again = await planEnv.mutateAsync(agent.id)
                if (!again.ok) return
                importEnv.reset()
                setImportPlan(again.plan)
                setImportNotice(ENV_IMPORT_CHANGED)
              })
              .catch(() => {})
          }}
        />
      )}
    </SettingsSection>
  )
}

/** The (?) behind the switch: what the lock protects, what it does not (plan §1). */
function CredentialsLockInfo(): React.JSX.Element {
  return (
    <div className="space-y-1.5">
      <p>Protects them from other agents, backups, sync and disk-scanning malware: they are never written to disk.</p>
      <p>Not from anything running as you while unlocked, the engine login, or a compromised Cinna. Agent Vault covers those.</p>
      <p>A key file a library needs a path for exists only while unlocked, in a private scratch folder.</p>
      <p>A linked cloud agent keeps its own copy, outside the lock.</p>
      <p>A scheduled run’s read waits up to 90 s for you; then the run fails and the Inbox says so.</p>
    </div>
  )
}

/**
 * Locked, or unlocked with its countdown, and Lock now while unlocked. The
 * label is one line in every state; the m:ss sits in a fixed-width slot.
 */
function LockStateRow({ status, hasSchedules, pending, onLockNow }: {
  status: CredentialsLockStatusDto
  /** A schedule runs here: its own line under the method, filled whenever it is true. */
  hasSchedules: boolean
  pending: boolean
  onLockNow: () => void
}): React.JSX.Element {
  const unlocked = status.state === 'unlocked'
  const timed = unlocked && status.until !== null
  const now = useNow(timed)
  const label: ReactNode = !unlocked ? (
    CREDENTIALS_LOCK_TEXT.locked
  ) : timed ? (
    <>
      {CREDENTIALS_LOCK_TEXT.unlockedLead}{' '}
      <span data-credentials-lock-countdown className="inline-block min-w-[4.5ch] tabular-nums">
        {formatVaultCountdown(status.until! - now)}
      </span>
    </>
  ) : (
    CREDENTIALS_LOCK_TEXT.unlockedUntilQuit
  )
  const method = CREDENTIALS_LOCK_METHOD_TEXT[status.method]
  const sealing = credentialsLockSealingText(status.sealing ?? 'unavailable', status.sealingNew ?? false)
  return (
    <SettingsStatusRow
      tone={unlocked ? 'neutral' : 'ok'}
      label={<span data-credentials-lock-state={status.state}>{label}</span>}
      detail={
        <>
          <span className="block truncate" title={method}>{method}</span>
          {sealing && <span data-credentials-lock-sealing={status.sealing} className="block truncate" title={sealing}>{sealing}</span>}
          {hasSchedules && <span data-credentials-lock-scheduled className="block truncate">{CREDENTIALS_LOCK_TEXT.scheduled}</span>}
        </>
      }
      action={
        unlocked ? (
          <SettingsButton onClick={onLockNow} disabled={pending} aria-busy={pending || undefined}>
            <Lock size={14} aria-hidden="true" />
            {CREDENTIALS_LOCK_TEXT.lockNow}
          </SettingsButton>
        ) : undefined
      }
    />
  )
}

/** How long credentials stay unlocked; a longer choice waits on the presence prompt, showing what is asked. */
function LockAfterRow({ status, pending, shown, onChange }: {
  status: CredentialsLockStatusDto
  pending: boolean
  shown: CredentialsLockAfterMs
  onChange: (lockAfterMs: CredentialsLockAfterMs) => void
}): React.JSX.Element {
  // One line in every state: while the prompt is up it says so, otherwise what the choice
  // leaves out (the (?) says how the window counts).
  const value = pending
    ? CREDENTIALS_LOCK_TEXT.approval
    : status.lockAfterMs === 0
      ? 'Still locks when this Mac locks or sleeps'
      : 'Also locks when this Mac locks or sleeps'
  return (
    <SettingsRow>
      <div className="flex items-center gap-3">
        <div className="min-w-0 flex-1">
          <SettingsLabel
            info={
              <p>
                How long the credentials stay unlocked after the agent’s last credential read, turn or command. A
                running turn keeps them unlocked. Screen lock, sleep and quitting lock them at once. A longer time
                asks you to confirm.
              </p>
            }
          >
            Lock after
          </SettingsLabel>
          <p data-credentials-lock-after-value className="min-h-[1lh] truncate text-[13px] text-[var(--color-text-muted)]" title={value}>
            {value}
          </p>
        </div>
        <select
          aria-label="Lock after"
          value={String(shown)}
          disabled={pending}
          aria-busy={pending || undefined}
          onChange={(event) => {
            const lockAfterMs = Number(event.target.value) as CredentialsLockAfterMs
            if (lockAfterMs === status.lockAfterMs) return
            onChange(lockAfterMs)
          }}
          className={`${settingsInputClass.replace('w-full ', '')} min-w-[10.5rem] shrink-0 !py-1`}
        >
          {CREDENTIALS_LOCK_AFTER_MS.map((ms) => (
            <option key={ms} value={String(ms)}>{lockAfterLabel(ms)}</option>
          ))}
        </select>
      </div>
    </SettingsRow>
  )
}
