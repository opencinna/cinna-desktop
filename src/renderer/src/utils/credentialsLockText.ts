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

/** Why one item stays outside the lock, after "`FOO` stays in credentials/.env: " (or "`x.pem` stays in credentials/: "). */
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
    // Files directly in credentials/ (P2, P4).
    case 'too_large': return 'it is over 1 MiB'
    case 'symlink': return 'it is a link, which Cinna never follows'
    case 'helper_outdated': return 'the credential helper is too old to serve files'
    case 'total_too_large': return 'this agent’s secret files would pass 10 MB'
    case 'invalid_filename': return 'Cinna can’t keep a file with this name'
  }
}

/** Where an item stays: `credentials/.env` for a name, `credentials/` for a file. */
export function outsideWhere(item: Pick<CredentialsOutsideItem, 'where'>): string {
  return item.where === 'file' ? 'credentials/' : 'credentials/.env'
}

/** One item, as a whole sentence in plain text: "`FOO` stays in credentials/.env: no credential slot declares it". */
export function outsideItemText(item: CredentialsOutsideItem): string {
  return `\`${item.name}\` stays in ${outsideWhere(item)}: ${outsideReasonText(item)}`
}

/**
 * Several items in one line: "3 values stay in credentials/.env outside the lock" while they are
 * all `.env` names; "3 items stay outside the lock" once a file is among them.
 */
export function outsideCountText(items: readonly Pick<CredentialsOutsideItem, 'where'>[]): string {
  const count = items.length
  if (items.some((item) => item.where === 'file')) return count === 1 ? '1 item stays outside the lock' : `${count} items stay outside the lock`
  return count === 1 ? '1 value stays in credentials/.env outside the lock' : `${count} values stay in credentials/.env outside the lock`
}

/** The popup's count: "1 value", "3 values"; "items" once a file is among them. */
export function outsideCountNoun(items: readonly Pick<CredentialsOutsideItem, 'where'>[]): string {
  const noun = items.some((item) => item.where === 'file') ? 'item' : 'value'
  return items.length === 1 ? `1 ${noun}` : `${items.length} ${noun}s`
}

/** Every item with its reason, one per line: the title behind a one-line summary. */
export function outsideDetailsTitle(items: readonly CredentialsOutsideItem[]): string {
  return items.map(outsideItemText).join('\n')
}

/** Where an item stays once it is outside, after its reason: "so it stays a plain file in credentials/". */
export function outsideStaysText(item: Pick<CredentialsOutsideItem, 'where' | 'reason'>): string {
  if (item.where !== 'file') return 'so it stays in credentials/.env'
  return item.reason === 'symlink' ? 'so it stays a link in credentials/' : 'so it stays a plain file in credentials/'
}

/** The composer's opening for what is outside: "FOO is outside the Credentials Lock", "3 items are outside the Credentials Lock". */
export function outsideLeadText(items: readonly Pick<CredentialsOutsideItem, 'name' | 'where'>[]): string {
  return items.length === 1 ? `${items[0].name} is outside the Credentials Lock` : `${outsideCountNoun(items)} are outside the Credentials Lock`
}

/**
 * The composer's warning about what is outside the lock, in plain text, as the row says it (the
 * row draws the names as code; this is its tooltip). One item: what, why and where it stays,
 * "huge.bin is outside the Credentials Lock: it is over 1 MiB, so it stays a plain file in
 * credentials/." Several: the lead, then every item on its own line in the row's words, "huge.bin
 * because it is over 1 MiB, so it stays a plain file in credentials/" (the row names two and how
 * many more).
 */
export function outsideNoticeSentence(items: readonly CredentialsOutsideItem[]): string {
  if (items.length === 1) return `${outsideLeadText(items)}: ${outsideReasonText(items[0])}, ${outsideStaysText(items[0])}.`
  return `${outsideLeadText(items)}:\n${items.map((item) => `${item.name} because ${outsideReasonText(item)}, ${outsideStaysText(item)}`).join('\n')}`
}

/**
 * The Tell agent button's tooltip: what pressing it does, and the exact message it sends, so the
 * user reads it before it goes.
 */
export function tellAgentTitle(message: string): string {
  return `Sends this message (after your draft, if there is one):\n\n${message}`
}

/** Reasons the agent can act on: a slot to declare, complete or fix; a file to shrink, rename or put in place of a link. */
export function agentCanFix(item: CredentialsOutsideItem): boolean {
  return item.reason === 'undeclared' || item.reason === 'incomplete' || item.reason === 'unknown_field' ||
    item.reason === 'too_large' || item.reason === 'total_too_large' || item.reason === 'invalid_filename' || item.reason === 'symlink'
}

/** A file outside the lock only an update of the credential helper lets Cinna protect (P4). */
export function needsHelperUpdate(items: readonly CredentialsOutsideItem[]): boolean {
  return items.some((item) => item.reason === 'helper_outdated')
}

const NEVER_PRINT = 'Never print or log the value.'
const NEVER_PRINT_FILE = 'Never print or log its content.'

/** How a script reads a protected Secret file, as the reader names it (plain text). */
export function credentialFileCall(filename: string): string {
  return `credential_file_path("${filename}")`
}

/** What **Tell agent** sends for one item outside the lock (only for {@link agentCanFix} items). */
export function tellAgentOutsideMessage(item: CredentialsOutsideItem): string {
  if (item.where === 'file') {
    const lead = `Cinna could not protect ${item.name} in credentials/`
    const after = 'and Cinna will move it under the Credentials Lock on its own.'
    switch (item.reason) {
      case 'too_large':
        return `${lead}: it is over 1 MiB, the most a secret file can hold. Please use a smaller file, ${after} ${NEVER_PRINT_FILE}`
      case 'total_too_large':
        return `${lead}: this agent's secret files would pass 10 MB together. Please use a smaller file or fewer files, ${after} ${NEVER_PRINT_FILE}`
      case 'invalid_filename':
        return `${lead}: Cinna can't keep a file with this name. Please rename it to 1 to 128 letters, digits, dots, dashes or underscores, ${after} ${NEVER_PRINT_FILE}`
      case 'symlink':
        return `${lead}: it is a link, which Cinna never follows. Please put the file itself in credentials/ instead of a link, ${after} ${NEVER_PRINT_FILE}`
      default:
        return `${lead}: ${outsideReasonText(item)}. ${NEVER_PRINT_FILE}`
    }
  }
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
  if (!fixable.some((item) => item.where === 'file')) {
    return `Cinna could not protect these values in credentials/.env:\n${lines.join('\n')}\nPlease declare or fix their credential slots in cinna-agent.json, and Cinna will move them under the Credentials Lock on its own. ${NEVER_PRINT}`
  }
  return `Cinna could not protect these items in credentials/:\n${lines.join('\n')}\nPlease fix each as its reason says (declare or fix a credential slot in cinna-agent.json, use a smaller file, a regular file instead of a link, or a valid file name), and Cinna will move them under the Credentials Lock on its own. Never print or log a value or a file's content.`
}

/**
 * What **Tell agent** sends after an automatic protection, worded by where each name came from.
 * A protected Secret file (`files`) is named with the call that reads it; the rest are read
 * through cinna_credentials.py as before. A name with a dot outside `files` is a file too (a
 * service-account key: only a `.json` file becomes one, and a `.env` name never has a dot), so
 * the message says credentials/, not credentials/.env, once any file is among them.
 */
export function tellAgentProtectedMessage(notice: Pick<CredentialsProtectedNotice, 'names'> & { files?: readonly string[] }): string {
  const files = (notice.files ?? []).filter((name) => notice.names.includes(name))
  const them = notice.names.length === 1 ? 'it' : 'them'
  const keyFiles = notice.names.filter((name) => !files.includes(name) && name.includes('.'))
  if (files.length === 0 && keyFiles.length > 0) {
    return `Cinna moved ${namesList(notice.names)} out of credentials/ into the Credentials Lock. Keep reading ${them} through cinna_credentials.py, never by a path in credentials/; do not write ${them} back into files. When a value or a file is needed, ask me to enter it in Cinna.`
  }
  if (files.length === 0) {
    return `Cinna moved ${namesList(notice.names)} out of credentials/.env into the Credentials Lock. Keep reading ${them} through cinna_credentials.py; do not write ${them} back into files. When a value is needed, ask me to enter it in Cinna (Finish setup).`
  }
  const values = notice.names.filter((name) => !files.includes(name))
  const reads = files.map((name) => `${name} with ${credentialFileCall(name)}`)
  const valuesPart = values.length > 0 ? `Keep reading ${namesList(values)} through cinna_credentials.py, and read ${namesList(reads)}` : `Read ${namesList(reads)}`
  return `Cinna moved ${namesList(notice.names)} out of credentials/ into the Credentials Lock. ${valuesPart}, never by a path in credentials/; do not write ${them} back into files. When a value or a file is needed, ask me to enter it in Cinna.`
}
