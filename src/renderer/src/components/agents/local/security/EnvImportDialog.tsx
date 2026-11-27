import { useRef } from 'react'
import { Loader2 } from 'lucide-react'
import type { CredentialsEnvImportPlanDto } from '../../../../../../shared/credentialsLock'
import { credentialTypeName } from '../../../settings/LocalCredentialForm'
import { StableLabel } from '../../../chat/ComposerNoticePanel'
import { CANCEL, DIALOG_CODE, DIALOG_HEADING, DIALOG_NOTE, DIALOG_TEXT, DialogFooter, PRIMARY } from '../sharing/ShareDialogs'
import { VaultDialog } from './VaultDialog'

type Unmapped = CredentialsEnvImportPlanDto['unmapped'][number]

/** Why a name stays in the file, in a few words after it. */
export function envUnmappedText(item: Unmapped): string {
  switch (item.reason) {
    case 'no_slot': return 'no declared credential uses it'
    case 'unsupported_type': return 'its credential type has no local record'
    case 'incomplete': return 'its credential would be incomplete'
    case 'already_attached': return 'its credential is already attached in Cinna'
    case 'unknown_field': {
      const fields = item.unknownFields ?? []
      return `${item.slot ?? 'its credential'} is not imported: ${fields.join(', ')} ${fields.length === 1 ? 'is not a field' : 'are not fields'} of its type`
    }
  }
}

export const ENV_IMPORT_PENDING = 'Importing…'
export const ENV_IMPORT_CHANGED = 'The file changed; this list is up to date now.'

/**
 * Import… (Credentials Lock, L8): what becomes an encrypted local credential and what
 * stays in `credentials/.env`, before anything moves (ux_rules rule 5). The section owns
 * the mutation and closes this on success only (rule 6); a refusal is said beside the
 * button, and the dialog cannot be dismissed while the import runs. With nothing to
 * import (the file changed under it) the only button is Close.
 */
export function EnvImportDialog({ agentName, plan, pending, error, notice, onCancel, onConfirm }: {
  agentName: string
  plan: CredentialsEnvImportPlanDto
  pending: boolean
  error: string | null
  /** A neutral line in the error's place: the plan was read again after the file changed. */
  notice: string | null
  onCancel: () => void
  onConfirm: () => void
}): React.JSX.Element {
  const cancelRef = useRef<HTMLButtonElement>(null)
  const count = plan.slots.length
  const confirmLabel = count === 1 ? 'Import 1 credential' : `Import ${count} credentials`
  return (
    <VaultDialog title="Import credentials/.env" pending={pending} onDismiss={onCancel} initialFocusRef={cancelRef}>
      <div className={`space-y-2 ${DIALOG_TEXT}`}>
        {count > 0 ? (
          <p>These become encrypted credentials on this computer, attached to {agentName}, and come under the lock:</p>
        ) : (
          <p>Nothing in the file fills a credential {agentName} declares, so nothing can be imported.</p>
        )}
        {count > 0 && (
          <ul aria-label="Credentials to import" className="space-y-1.5">
            {plan.slots.map((slot) => (
              <li key={slot.name} className="min-w-0">
                <div className="flex min-w-0 items-baseline gap-2">
                  <span className={`${DIALOG_HEADING} truncate`} title={slot.name}>{slot.name}</span>
                  <span className="shrink-0 text-[12px] text-[var(--color-text-muted)]">{credentialTypeName(slot.type)}</span>
                </div>
                <div className="mt-0.5 flex flex-wrap gap-1">
                  {slot.envNames.map((name) => <code key={name} className={DIALOG_CODE}>{name}</code>)}
                </div>
              </li>
            ))}
          </ul>
        )}
        {plan.unmapped.length > 0 && (
          <div className="space-y-1">
            <p>These stay in the file with their values, outside the lock:</p>
            <ul aria-label="Staying in credentials/.env" className="space-y-0.5">
              {plan.unmapped.map((item) => (
                <li key={item.name} className={DIALOG_NOTE}>
                  <code className={DIALOG_CODE}>{item.name}</code> {envUnmappedText(item)}
                </li>
              ))}
            </ul>
          </div>
        )}
        {count > 0 && <p>The file keeps each imported name as a comment; the values leave it.</p>}
      </div>
      <DialogFooter error={error} notice={notice}>
        {count > 0 ? (
          <>
            <button ref={cancelRef} type="button" className={CANCEL} disabled={pending} onClick={onCancel}>
              Cancel
            </button>
            <button type="button" className={PRIMARY} disabled={pending} aria-busy={pending} onClick={onConfirm}>
              {/* One width for both labels, so the button does not resize as it starts (rule 1). */}
              <StableLabel
                label={confirmLabel}
                pending={pending}
                pendingLabel={<><Loader2 size={14} className="animate-spin" aria-hidden="true" />{ENV_IMPORT_PENDING}</>}
              />
            </button>
          </>
        ) : (
          <button ref={cancelRef} type="button" className={PRIMARY} onClick={onCancel}>
            Close
          </button>
        )}
      </DialogFooter>
    </VaultDialog>
  )
}
