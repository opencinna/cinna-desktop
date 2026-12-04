import { useMemo, useRef, useState } from 'react'
import { commandArgFields, composeCommandMessage, type CliCommand, type CliCommandPlugin, type CommandArgField } from '../../../../shared/cliCommands'
import { DashboardDialog, DIALOG_BUTTON, DIALOG_INPUT, DIALOG_LABEL, DIALOG_PRIMARY } from '../dashboards/DashboardDialog'
import { ADDON_KIND } from '../agents/local/AddonRow'
import { commandGroupLabel } from './CliCommandPopup'

const PluginIcon = ADDON_KIND.plugin.icon

/**
 * A plugin command's form, opened from the composer's `/` list with → on a
 * plugin command: its name, where it comes from, its description and a field
 * per argument it declares (`commandArgFields`). **Send** puts the composed
 * `/<plugin>:<command> <args>` in the composer and sends it on the composer's
 * own path, refusals and queue included; **Insert** only puts it there, to be
 * edited. Nothing here runs the command itself. Without `onSend` — the
 * composer holds other text around the `/token`, so the command would not
 * lead the message — the form offers Insert only.
 */
export function PluginCommandDialog({
  command,
  fields: givenFields,
  initialValues,
  onInsert,
  onSend,
  onClose
}: {
  command: CliCommand & { plugin: CliCommandPlugin }
  /** Run again: the form for the sent arguments; else the command's own fields. */
  fields?: CommandArgField[]
  /** Run again: the values the sent message carried, one per field. */
  initialValues?: string[]
  onInsert: (text: string) => void
  /** Absent when the command would not be the whole message: Insert only. */
  onSend?: (text: string) => void
  onClose: () => void
}): React.JSX.Element {
  const fields = useMemo(() => givenFields ?? commandArgFields(command.plugin), [givenFields, command.plugin])
  const [values, setValues] = useState<string[]>(() => fields.map((_, i) => initialValues?.[i] ?? ''))
  const firstFieldRef = useRef<HTMLInputElement & HTMLTextAreaElement>(null)
  const fieldRefs = useRef<Array<HTMLInputElement | HTMLTextAreaElement | null>>([])
  const sendRef = useRef<HTMLButtonElement>(null)
  const message = composeCommandMessage(command.command, fields, values)
  const id = `plugin-command-${command.slug.replace(/[^\w-]/g, '-')}`

  // Enter in a positional field steps to the next one; from the last (or a free-text field) it sends.
  const onFieldKey = (i: number) => (e: React.KeyboardEvent<HTMLInputElement | HTMLTextAreaElement>): void => {
    if (e.key !== 'Enter' || e.shiftKey || e.nativeEvent.isComposing) return
    e.preventDefault()
    const next = fieldRefs.current[i + 1]
    if (!fields[i].freeText && next) next.focus()
    else if (onSend) onSend(message)
    else onInsert(message)
  }

  return (
    <DashboardDialog label={command.command} onClose={onClose} initialFocusRef={fields.length > 0 ? firstFieldRef : sendRef} width="max-w-lg">
      <div className="flex items-center gap-2">
        <PluginIcon size={14} className="shrink-0 text-[var(--color-text-muted)]" />
        <h2 className="min-w-0 truncate font-mono text-sm font-semibold text-[var(--color-text)]">{command.command}</h2>
        <span className="ml-auto shrink-0 rounded-full border border-[var(--color-border)] px-2 py-0.5 text-[10px] text-[var(--color-text-muted)]">
          {commandGroupLabel(command)}
        </span>
      </div>
      {command.description && <p className="mt-2 text-xs text-[var(--color-text-secondary)]">{command.description}</p>}

      <div className="mt-4 space-y-3">
        {fields.length === 0 ? (
          <p className="text-xs text-[var(--color-text-muted)]">This command takes no arguments.</p>
        ) : (
          fields.map((field, i) => {
            const fieldId = `${id}-arg-${i}`
            const common = {
              id: fieldId,
              value: values[i] ?? '',
              placeholder: field.freeText ? undefined : field.placeholder,
              'aria-describedby': field.freeText ? `${fieldId}-hint` : undefined,
              onKeyDown: onFieldKey(i),
              onChange: (e: React.ChangeEvent<HTMLInputElement | HTMLTextAreaElement>) => {
                const next = e.target.value
                setValues((curr) => curr.map((v, j) => (j === i ? next : v)))
              }
            }
            return (
              <div key={fieldId}>
                <label htmlFor={fieldId} className={DIALOG_LABEL}>{field.label}</label>
                {field.freeText && (
                  // The command's own hint, kept in view while typing (a placeholder would vanish on the first key).
                  <p id={`${fieldId}-hint`} className="mt-0.5 font-mono text-[11px] text-[var(--color-text-muted)]">{field.placeholder}</p>
                )}
                {field.freeText ? (
                  <textarea {...common} ref={(el) => { fieldRefs.current[i] = el; if (i === 0) firstFieldRef.current = el as never }} rows={2} className={`${DIALOG_INPUT} mt-1 resize-none`} />
                ) : (
                  <input {...common} ref={(el) => { fieldRefs.current[i] = el; if (i === 0) firstFieldRef.current = el as never }} type="text" className={`${DIALOG_INPUT} mt-1`} />
                )}
              </div>
            )
          })
        )}
      </div>

      <div className="mt-4">
        <div className={DIALOG_LABEL}>Message</div>
        <div title={message} className="mt-1 truncate rounded-md bg-[var(--color-bg-secondary)] px-2.5 py-1.5 font-mono text-[11px] text-[var(--color-text-secondary)]">
          {message}
        </div>
      </div>

      <div className="mt-4 flex justify-end gap-2">
        <button type="button" onClick={onClose} className="px-3 py-1.5 text-xs font-medium text-[var(--color-text-muted)] hover:text-[var(--color-text-secondary)]">
          Cancel
        </button>
        <button ref={onSend ? undefined : sendRef} type="button" onClick={() => onInsert(message)} className={onSend ? DIALOG_BUTTON : DIALOG_PRIMARY}>
          Insert
        </button>
        {onSend && (
          <button ref={sendRef} type="button" onClick={() => onSend(message)} className={DIALOG_PRIMARY}>
            Send
          </button>
        )}
      </div>
    </DashboardDialog>
  )
}
