import type { ReactNode } from 'react'
import type { CredentialsOutsideItem } from '../../../../../../shared/credentialsLock'
import { outsideCountText, outsideDetailsTitle } from '../../../../utils/credentialsLockText'
import { SettingsStatusRow } from '../../../settings/SettingsLayout'

/**
 * What stays in `credentials/` outside the lock (round 2), in one warning line (rule 12): how
 * many, with each name and why in the line's `title`. A file the old credential helper cannot
 * serve (P4) puts **Update credential helper** on the line, the fact beside its fix (rule 12).
 * Shown on the agent's Credentials tab under the Credentials card (round 3, R3-1), only while
 * something stays outside (rule 2).
 */
export function CredentialsOutsideRow({ items, action }: { items: readonly CredentialsOutsideItem[]; action?: ReactNode }): React.JSX.Element {
  const label = outsideCountText(items)
  return (
    <SettingsStatusRow
      tone="warning"
      action={action}
      label={<span data-credentials-lock-outside={items.length} className="block truncate" title={`${label}:\n${outsideDetailsTitle(items)}`}>{label}</span>}
      detail={<span className="block truncate" title={items.map((item) => item.name).join(', ')}>{items.map((item) => item.name).join(', ')}</span>}
    />
  )
}
