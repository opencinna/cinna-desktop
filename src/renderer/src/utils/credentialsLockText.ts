import type { CredentialsOutsideItem, CredentialsProtectedNotice } from '../../../shared/credentialsLock'

/**
 * Credentials Lock round 2 in words, in one place: why something stays outside the lock, the
 * composer's sentences about it, and the ready-made messages **Tell agent** sends. Names
 * only, never a value. Pure, so each sentence is tested on its own. The messages name values
 * plainly, without backticks: a chat's title is made from its first message, and shows them raw.
 */

/** "A and B", "A, B and C" in plain text, for a title or a message. */
export function namesList(names: readonly string[]): string {
  if (names.length <= 1) return names.join('')
  return `${names.slice(0, -1).join(', ')} and ${names[names.length - 1]}`
}

/** The names a one-line sentence shows: all of them up to two, else two and how many more. */
export function shownNames(names: readonly string[]): { shown: string[]; more: number } {
  return names.length <= 2 ? { shown: [...names], more: 0 } : { shown: names.slice(0, 2), more: names.length - 2 }
}

/** Why one item stays outside the lock, after "`FOO` stays in credentials/.env: ". */
export function outsideReasonText(item: CredentialsOutsideItem): string {
  switch (item.reason) {
    case 'undeclared': return 'no credential slot declares it'
    case 'incomplete': return item.slot ? `its slot ${item.slot} is incomplete` : 'its credential slot is incomplete'
    case 'unknown_field': {
      const slot = item.slot ?? 'its slot'
      const fields = item.unknownFields?.length ? item.unknownFields.join(', ') : item.name
      return `${slot} cannot keep ${fields}`
    }
    case 'already_attached': return `${item.slot ?? 'its slot'} already has a credential in Cinna`
    case 'unsupported_type': return 'this credential type is not stored locally'
    case 'protect_failed': return 'Cinna could not move it into the lock'
    // Files (R2-D2); the renderer's file wording is still to come.
    case 'too_large': return 'it is larger than 1 MB'
    case 'symlink': return 'it is a link, which Cinna never follows'
    case 'helper_outdated': return 'the credential helper is too old to read files'
    case 'total_too_large': return 'the agent’s secret files would pass 10 MB'
    case 'invalid_filename': return 'its name has characters a secret file cannot have'
  }
}

/** One item, as a whole sentence in plain text: "`FOO` stays in credentials/.env: no credential slot declares it". */
export function outsideItemText(item: CredentialsOutsideItem): string {
  return `\`${item.name}\` stays in credentials/.env: ${outsideReasonText(item)}`
}

/** Several items in one line: "3 values stay in credentials/.env outside the lock". */
export function outsideCountText(count: number): string {
  return count === 1 ? '1 value stays in credentials/.env outside the lock' : `${count} values stay in credentials/.env outside the lock`
}

/** Every item with its reason, one per line: the title behind a one-line summary. */
export function outsideDetailsTitle(items: readonly CredentialsOutsideItem[]): string {
  return items.map(outsideItemText).join('\n')
}

/** Reasons the agent can act on: a slot to declare, complete or fix. The others are Cinna's or the user's. */
export function agentCanFix(item: CredentialsOutsideItem): boolean {
  return item.reason === 'undeclared' || item.reason === 'incomplete' || item.reason === 'unknown_field'
}

const NEVER_PRINT = 'Never print or log the value.'

/** What **Tell agent** sends for one item outside the lock (only for {@link agentCanFix} items). */
export function tellAgentOutsideMessage(item: CredentialsOutsideItem): string {
  const lead = `Cinna could not protect ${item.name} in credentials/.env`
  const after = 'and Cinna will move it under the Credentials Lock on its own.'
  switch (item.reason) {
    case 'incomplete':
      return `${lead}: ${item.slot ? `its credential slot ${item.slot}` : 'the credential slot it belongs to'} in cinna-agent.json is incomplete, so its values would not make a whole credential. Please ask me to enter the missing values in Cinna (Finish setup), or fix the slot's fields, ${after} ${NEVER_PRINT}`
    case 'unknown_field': {
      const fields = item.unknownFields?.length ? namesList(item.unknownFields) : item.name
      return `${lead}: ${item.slot ? `its credential slot ${item.slot}` : 'its credential slot'} in cinna-agent.json is of a type that cannot keep ${fields}. Please declare a credential slot of a type that has these fields, or stop using these names, ${after} ${NEVER_PRINT}`
    }
    default:
      return `${lead}: no credential slot in cinna-agent.json declares it. Please declare a credential slot for it, ${after} ${NEVER_PRINT}`
  }
}

/** What **Tell agent** sends for several items: one message naming each with its reason. */
export function tellAgentOutsideItemsMessage(items: readonly CredentialsOutsideItem[]): string {
  const fixable = items.filter(agentCanFix)
  if (fixable.length === 1) return tellAgentOutsideMessage(fixable[0])
  const lines = fixable.map((item) => `- ${item.name}: ${outsideReasonText(item)}`)
  return `Cinna could not protect these values in credentials/.env:\n${lines.join('\n')}\nPlease declare or fix their credential slots in cinna-agent.json, and Cinna will move them under the Credentials Lock on its own. ${NEVER_PRINT}`
}

/** What **Tell agent** sends after an automatic protection. */
export function tellAgentProtectedMessage(notice: Pick<CredentialsProtectedNotice, 'names'>): string {
  const them = notice.names.length === 1 ? 'it' : 'them'
  return `Cinna moved ${namesList(notice.names)} out of credentials/.env into the Credentials Lock. Keep reading ${them} through cinna_credentials.py; do not write ${them} back into files. When a value is needed, ask me to enter it in Cinna (Finish setup).`
}
