import { accountLabel, type MessageRecipient, type UserMessagePerson } from '../../../../shared/messages'

/**
 * An account on a user-message surface (`ux_rules.md` §13's account form):
 * the name in the surrounding colour, then the email in muted text, no
 * brackets; the email alone when there is no name or the name is the email.
 * A name can be changed on the server, so it is never shown without the
 * email. The full "Name <email>" is the tooltip. An account that is gone
 * reads "Deleted user". Takes a message's person (`name`) or a recipient
 * (`fullName`).
 */
export function PersonName({ person, className }: {
  person: UserMessagePerson | Pick<MessageRecipient, 'email' | 'fullName'> | null
  className?: string
}): React.JSX.Element {
  if (!person) return <span className={className}>Deleted user</span>
  const raw = 'name' in person ? person.name : person.fullName
  const name = raw?.trim()
  const withName = !!name && name !== person.email
  return (
    <span title={accountLabel(raw, person.email)} className={className}>
      {withName ? (
        <>
          <span>{name}</span>
          <span className="text-[var(--color-text-muted)]"> {person.email}</span>
        </>
      ) : (
        person.email
      )}
    </span>
  )
}
