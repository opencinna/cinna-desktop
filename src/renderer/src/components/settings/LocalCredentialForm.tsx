import { useId, useRef, useState } from 'react'
import { AppWindow, ArrowLeft, CalendarDays, ChevronDown, ChevronRight, Database, FileKey, FileLock2, HardDrive, KeyRound, ListTodo, Mail, PlugZap, Search, Send, Video, type LucideIcon } from 'lucide-react'
import type { LocalCredentialType, ServiceCredentialDto, ServiceCredentialFileInfo } from '../../../../shared/serviceCredentials'
import { credentialResult } from '../../hooks/useServiceCredentials'
import { unwrapIpcError } from '../../utils/ipcError'
import { SECRET_FILE_REFUSAL_TEXT, readSecretFile, secretFileSizeText, shortSha256, type PickedSecretFile } from '../../utils/secretFile'
import { SettingsButton, SettingsCard, SettingsLabel, settingsInputClass } from './SettingsLayout'
import { API_TOKEN_SCHEME_OPTIONS, AUTH_SCHEME_INFO, ApiTokenAdvancedFields, ApiTokenDeclaredFields, SCHEME_INPUTS, isSchemeOrParamError, apiTokenParams, initialExtraRows, shouldOpenAdvanced, withoutInactiveSchemeInputs, type ExtraParamRow } from './ApiTokenCredentialFields'

const credentialTypes: { type: LocalCredentialType; name: string; description: string; icon: LucideIcon }[] = [
  { type: 'api_token', name: 'API token', description: 'Bearer tokens and custom API headers', icon: KeyRound },
  { type: 'email_imap', name: 'Email · IMAP', description: 'Read mail from an email account', icon: Mail },
  { type: 'email_smtp', name: 'Email · SMTP', description: 'Send mail through an email server', icon: Send },
  { type: 'odoo', name: 'Odoo', description: 'Connect to an Odoo database', icon: Database },
  { type: 'google_service_account', name: 'Google service account', description: 'Use a service account JSON key', icon: FileKey },
  { type: 'file', name: 'Secret file', description: 'A key, certificate or other file a script reads', icon: FileLock2 }
]
/** Types that only arrive from a Cinna account: named and drawn like the rest, never offered by Add Credential. */
const cloudCredentialTypes: { type: string; name: string; icon: LucideIcon }[] = [
  { type: 'agent_api', name: 'Agent API key', icon: PlugZap },
  // Google OAuth: created through New in Attach credential (the consent runs on Core), named as Core names them.
  { type: 'gmail_oauth', name: 'Gmail', icon: Mail },
  { type: 'gmail_oauth_readonly', name: 'Gmail (read-only)', icon: Mail },
  { type: 'gdrive_oauth', name: 'Google Drive', icon: HardDrive },
  { type: 'gdrive_oauth_readonly', name: 'Google Drive (read-only)', icon: HardDrive },
  { type: 'gcalendar_oauth', name: 'Google Calendar', icon: CalendarDays },
  { type: 'gcalendar_oauth_readonly', name: 'Google Calendar (read-only)', icon: CalendarDays },
  { type: 'gmeet_oauth', name: 'Google Meet', icon: Video },
  { type: 'gmeet_oauth_readonly', name: 'Google Meet (read-only)', icon: Video },
  { type: 'gtasks_oauth', name: 'Google Tasks', icon: ListTodo },
  // An OAuth Application an administrator registered on Cinna (e.g. a company Odoo); its name comes with a delivery.
  { type: 'oauth2_app', name: 'OAuth application', icon: AppWindow }
]
const typeEntry = (type: string) => credentialTypes.find(c => c.type === type) ?? cloudCredentialTypes.find(c => c.type === type)
export const credentialTypeName = (type: string) => typeEntry(type)?.name ?? type.replaceAll('_', ' ')
/**
 * The type name with the record's facts, for the badge and icon tooltip: "Agent API key for CRM agent", or
 * "OAuth application · My Company Odoo" when the record's own name does not already say which application.
 */
export const credentialTypeTitle = (c: Pick<ServiceCredentialDto, 'type' | 'agentApi'> & Partial<Pick<ServiceCredentialDto, 'name' | 'oauthAppName'>>) =>
  c.type === 'agent_api' && c.agentApi?.producerName ? `${credentialTypeName(c.type)} for ${c.agentApi.producerName}`
    : c.type === 'oauth2_app' && c.oauthAppName && c.oauthAppName !== c.name ? `${credentialTypeName(c.type)} · ${c.oauthAppName}` : credentialTypeName(c.type)
/** The type's icon; other cloud-only types fall back to a generic key. */
export const credentialTypeIcon = (type: string): LucideIcon => typeEntry(type)?.icon ?? KeyRound
export const serviceUriHelp = 'A non-secret identifier for the service, such as slack.com or work-mail. Agents use it together with the credential type to match the correct credential to a required slot. Use the same Service URI on the credential and the agent’s requirement.'

export function CredentialTypePicker({ onSelect, onClose }: { onSelect: (type: LocalCredentialType) => void; onClose: () => void }) {
  const [query, setQuery] = useState('')
  const matches = credentialTypes.filter(c => `${c.name} ${c.type} ${c.description}`.toLowerCase().includes(query.trim().toLowerCase()))
  return <SettingsCard>
    <div className="mb-3 flex items-center justify-between gap-3"><h3 className="text-[14px] font-medium">Choose credential type</h3><SettingsButton onClick={onClose}>Cancel</SettingsButton></div>
    <div className="relative mb-3"><Search size={15} className="absolute left-2.5 top-1/2 -translate-y-1/2 text-[var(--color-text-muted)]" /><input autoFocus aria-label="Search credential types" placeholder="Search credential types…" className={`${settingsInputClass} pl-8`} value={query} onChange={e => setQuery(e.target.value)} /></div>
    <div className="grid grid-cols-1 sm:grid-cols-2 gap-2">
      {matches.map(({ type, name, description, icon: Icon }) => <button key={type} type="button" onClick={() => onSelect(type)} className="flex items-start gap-2.5 rounded-lg border border-[var(--color-border)] bg-[var(--color-bg-secondary)] p-3 text-left transition-colors hover:border-[var(--color-accent)] hover:bg-[var(--color-bg-hover)] focus-visible:outline-[var(--color-accent)]">
        <Icon size={18} className="mt-0.5 shrink-0 text-[var(--color-accent)]" /><span><span className="block text-[14px] font-medium">{name}</span><span className="mt-0.5 block text-[13px] text-[var(--color-text-muted)]">{description}</span></span>
      </button>)}
    </div>
    {!matches.length && <p role="status" className="py-4 text-center text-[13px] text-[var(--color-text-muted)]">No credential types match “{query}”.</p>}
  </SettingsCard>
}

type Field = { key: string; label: string; type?: 'password' | 'number' | 'checkbox'; placeholder?: string }
const fields: Record<LocalCredentialType, Field[]> = {
  api_token: [{ key: 'api_token', label: 'API token', type: 'password' }],
  email_imap: [{ key: 'host', label: 'Mail server', placeholder: 'imap.example.com' }, { key: 'port', label: 'Port', type: 'number' }, { key: 'login', label: 'Login' }, { key: 'password', label: 'Password', type: 'password' }, { key: 'is_ssl', label: 'Use SSL', type: 'checkbox' }],
  email_smtp: [{ key: 'host', label: 'Mail server', placeholder: 'smtp.example.com' }, { key: 'port', label: 'Port', type: 'number' }, { key: 'username', label: 'Username' }, { key: 'password', label: 'Password', type: 'password' }, { key: 'from_email', label: 'Sender email' }, { key: 'use_tls', label: 'Use STARTTLS', type: 'checkbox' }, { key: 'use_ssl', label: 'Use SSL', type: 'checkbox' }],
  odoo: [{ key: 'url', label: 'Odoo URL', placeholder: 'https://odoo.example.com' }, { key: 'database_name', label: 'Database name' }, { key: 'login', label: 'Login' }, { key: 'api_token', label: 'API token', type: 'password' }],
  google_service_account: [],
  // A Secret file has no text fields: its form is a file picker (SecretFilePicker).
  file: []
}
function defaults(type: LocalCredentialType): Record<string, string | boolean> {
  if (type === 'api_token') return { api_token_type: 'bearer' }
  if (type === 'email_imap') return { port: '993', is_ssl: true }
  if (type === 'email_smtp') return { port: '587', use_tls: true, use_ssl: false }
  return {}
}
/**
 * `framed={false}` renders the form without its own card or title, for the body
 * of a list row whose header already names the record. `mustReplace`: the stored values cannot
 * be kept (another build sealed them), so the value fields are open from the start, with no
 * "Replace stored values" box, and a Secret file needs a file picked.
 */
export function LocalCredentialForm({ type, record, onBack, onClose, framed = true, mustReplace = false }: { type: LocalCredentialType; record?: ServiceCredentialDto; onBack?: () => void; onClose: () => void; framed?: boolean; mustReplace?: boolean }) {
  const id = useId()
  const [name, setName] = useState(record?.name ?? '')
  const [serviceUri, setServiceUri] = useState(record?.serviceUri ?? '')
  const [notes, setNotes] = useState(record?.notes ?? '')
  const [values, setValues] = useState<Record<string, string | boolean>>(() => ({ ...defaults(type), ...(type === 'api_token' && record?.apiToken ? { api_token_type: record.apiToken.scheme } : {}) }))
  // An api_token's declared fields come from the record (C9: server-owned), its stored free-form keys are rows with empty values.
  const declared = type === 'api_token' ? record?.apiToken?.declaredFields ?? [] : []
  const [declaredValues, setDeclaredValues] = useState<Record<string, string>>({})
  const [extraRows, setExtraRows] = useState<ExtraParamRow[]>(() => type === 'api_token' ? initialExtraRows(record?.apiToken) : [])
  // Advanced parameters: closed unless UI-D1 says the record uses them; a failed save opens it.
  const [advancedOpen, setAdvancedOpen] = useState(() => type === 'api_token' && shouldOpenAdvanced(record?.apiToken))
  const [moreOpen, setMoreOpen] = useState(false)
  const [replace, setReplace] = useState(!record || mustReplace)
  const [error, setError] = useState(''), [pending, setPending] = useState(false)
  // A Secret file: the file picked (its bytes go to main on Save, never on screen) and a refusal said beside the picker.
  const [picked, setPicked] = useState<PickedSecretFile | null>(null)
  const [fileError, setFileError] = useState<string | null>(null)
  const isFile = type === 'file'
  const form = <form className="space-y-3" onSubmit={async e => {
      e.preventDefault()
      if (isFile && (!record || mustReplace) && !picked) return
      setPending(true); setError(''); setFileError(null)
      try {
        let data: Record<string, unknown> | undefined
        if (isFile) {
          // Unchanged unless a file was picked: the record keeps its file.
          if (picked) data = { filename: picked.filename, content_base64: picked.contentBase64, ...(picked.mimeType ? { mime_type: picked.mimeType } : {}) }
        } else if (replace) {
          if (type === 'google_service_account') {
            try { data = JSON.parse(String(values.service_account_json ?? '{}')) } catch { throw new Error('Enter valid service account JSON.') }
          } else {
            data = type === 'api_token'
              ? { ...withoutInactiveSchemeInputs(values, values.api_token_type), params: apiTokenParams(declared, declaredValues, extraRows) }
              : { ...values }
            // The stored scheme's input is write-only: left empty it is not sent, and main keeps the stored one.
            const own = type === 'api_token' ? SCHEME_INPUTS[values.api_token_type as keyof typeof SCHEME_INPUTS] : undefined
            if (own && values.api_token_type === record?.apiToken?.scheme && String(data[own.key] ?? '').trim() === '') delete data[own.key]
          }
        }
        const result = await window.api.serviceCredentials.save({ id: record?.id, name, type, serviceUri: serviceUri.trim(), notes, values: data })
        // A refusal of the file itself is said beside the picker (rule 6); main's sentence for the total names the agent.
        if (!result.ok && isFile && Object.hasOwn(SECRET_FILE_REFUSAL_TEXT, result.code)) {
          setFileError(result.code === 'file_credentials_total_too_large' && result.message ? result.message : SECRET_FILE_REFUSAL_TEXT[result.code])
          return
        }
        credentialResult(result)
        setValues({}); setPicked(null); onClose()
      } catch (err) {
        const message = unwrapIpcError(err)
        setError(message)
        // Open Advanced only when the refusal is about the scheme or the parameters; the error stays under Save.
        if (type === 'api_token' && replace && isSchemeOrParamError(message)) setAdvancedOpen(true)
      } finally { setPending(false) }
    }}>
      {framed && <div className="flex items-center gap-2"><h3 className="flex-1 text-[14px] font-medium">{record ? 'Edit' : 'New'} {credentialTypeName(type)}</h3>{onBack && <SettingsButton disabled={pending} onClick={onBack}><ArrowLeft size={14} />Change type</SettingsButton>}</div>}
      <fieldset disabled={pending} className="space-y-3">
        <div className="space-y-1"><SettingsLabel htmlFor={`${id}-name`}>Name</SettingsLabel><input id={`${id}-name`} required autoFocus className={settingsInputClass} value={name} onChange={e => setName(e.target.value)} /></div>
        <div className="space-y-1"><SettingsLabel htmlFor={`${id}-service-uri`} info={serviceUriHelp}>Service URI</SettingsLabel><input id={`${id}-service-uri`} className={settingsInputClass} placeholder="e.g. slack.com or work-mail" value={serviceUri} onChange={e => setServiceUri(e.target.value)} /></div>
        {isFile && <SecretFilePicker id={`${id}-file`} shown={picked ?? record?.file ?? null} error={fileError} onPicked={file => {
          setPicked(file); setFileError(null)
          // A new record is named after its file until the user names it.
          if (!record && !name.trim()) setName(file.filename)
        }} onRefused={text => { setPicked(null); setFileError(text) }} />}
        {record && !mustReplace && !isFile && <label className="flex items-center gap-2 text-[13px]"><input type="checkbox" checked={replace} onChange={e => setReplace(e.target.checked)} />Replace stored values</label>}
        {replace && !isFile && <>
          {fields[type].map(field => <div key={field.key} className="space-y-1">
            {field.type === 'checkbox' ? <label className="flex items-center gap-2 text-[13px]"><input type="checkbox" checked={values[field.key] === true} onChange={e => setValues(v => ({ ...v, [field.key]: e.target.checked }))} />{field.label}</label>
              : <><SettingsLabel htmlFor={`${id}-${field.key}`}>{field.label}</SettingsLabel><input id={`${id}-${field.key}`} className={settingsInputClass} autoComplete="off" type={field.type ?? 'text'} placeholder={field.placeholder} value={String(values[field.key] ?? '')} onChange={e => setValues(v => ({ ...v, [field.key]: e.target.value }))} /></>}
          </div>)}
          {type === 'api_token' && <>
            <ApiTokenDeclaredFields id={id} declared={declared} values={declaredValues} onChange={(key, value) => setDeclaredValues(v => ({ ...v, [key]: value }))} />
            <ApiTokenAdvancedFields id={id} open={advancedOpen} onOpenChange={setAdvancedOpen} values={values} onValue={(key, value) => setValues(v => ({ ...v, [key]: value }))}
              rows={extraRows} onRows={setExtraRows} declaredCount={declared.length} keptScheme={record?.apiToken?.scheme} keptPlaceholder={WRITE_ONLY_PLACEHOLDER} />
          </>}
          {type === 'google_service_account' && <div className="space-y-1"><SettingsLabel htmlFor={`${id}-json`}>Service account JSON</SettingsLabel><textarea id={`${id}-json`} className={`${settingsInputClass} font-mono`} rows={7} autoComplete="off" value={String(values.service_account_json ?? '')} onChange={e => setValues(v => ({ ...v, service_account_json: e.target.value }))} /></div>}
        </>}
        <div>
          <button type="button" aria-expanded={moreOpen} aria-controls={`${id}-more`} onClick={() => setMoreOpen(o => !o)}
            className="flex w-full items-center gap-1.5 rounded py-0.5 text-left text-[13px] font-medium text-[var(--color-accent)] hover:text-[var(--color-accent-hover)] focus-visible:outline focus-visible:outline-2 focus-visible:outline-[var(--color-accent)]">
            {moreOpen ? <ChevronDown size={14} aria-hidden /> : <ChevronRight size={14} aria-hidden />}More options
          </button>
          {moreOpen && <div id={`${id}-more`} className="mt-2 space-y-1"><SettingsLabel htmlFor={`${id}-notes`}>Notes</SettingsLabel><textarea id={`${id}-notes`} className={settingsInputClass} value={notes} onChange={e => setNotes(e.target.value)} /></div>}
        </div>
      </fieldset>
      <div className="flex justify-end gap-2 pt-1"><SettingsButton disabled={pending} onClick={onClose}>Cancel</SettingsButton><button type="submit" disabled={pending || !name.trim() || (isFile && (!record || mustReplace) && !picked)} className="rounded-md bg-[var(--color-accent)] px-3 py-1.5 text-[14px] font-medium text-white transition-colors hover:bg-[var(--color-accent-hover)] disabled:cursor-not-allowed disabled:opacity-30">{pending ? 'Saving…' : 'Save'}</button></div>
      {error && <p role="alert" className="text-[var(--color-danger)] text-[13px]">{error}</p>}
    </form>
  return framed ? <SettingsCard>{form}</SettingsCard> : form
}

/**
 * A Secret file's control: the file kept or picked, as filename, size and short SHA-256 (the whole
 * hash in its title), never its content, and **Choose file…** / **Replace…** to pick one. The line
 * is filled in every state ("No file chosen"), so picking moves nothing (rule 1); a refusal is
 * said under it, beside the control (rule 6). The file is read here, as the user chose it, and
 * its bytes leave only as base64 on Save.
 */
function SecretFilePicker({ id, shown, error, onPicked, onRefused }: {
  id: string
  shown: Pick<ServiceCredentialFileInfo, 'filename' | 'size' | 'sha256'> | null
  error: string | null
  onPicked: (file: PickedSecretFile) => void
  onRefused: (text: string) => void
}) {
  const input = useRef<HTMLInputElement>(null)
  const [reading, setReading] = useState(false)
  return <div className="space-y-1">
    <SettingsLabel htmlFor={id}>File</SettingsLabel>
    <div data-secret-file className="flex h-9 items-center gap-2 rounded-md border border-[var(--color-border)] bg-[var(--color-bg-secondary)] px-3">
      <FileLock2 size={15} aria-hidden className="shrink-0 text-[var(--color-accent)]" />
      {shown
        ? <span className="flex min-w-0 flex-1 items-center gap-2">
          <code data-secret-file-name title={shown.filename} className="min-w-0 truncate font-mono text-[13px]">{shown.filename}</code>
          <span data-secret-file-size className="shrink-0 tabular-nums text-[12px] text-[var(--color-text-muted)]">{secretFileSizeText(shown.size)}</span>
          <code data-secret-file-sha256={shown.sha256} title={`SHA-256 ${shown.sha256}`} className="min-w-0 shrink-[2] truncate font-mono text-[12px] text-[var(--color-text-muted)]">{shortSha256(shown.sha256)}</code>
        </span>
        : <span className="min-w-0 flex-1 truncate text-[13px] text-[var(--color-text-muted)]">No file chosen</span>}
      <SettingsButton disabled={reading} aria-busy={reading || undefined} onClick={() => input.current?.click()}>{shown ? 'Replace…' : 'Choose file…'}</SettingsButton>
    </div>
    <input ref={input} id={id} type="file" aria-label="Secret file" tabIndex={-1} className="sr-only" onChange={async e => {
      const file = e.target.files?.[0]
      e.target.value = ''
      if (!file) return
      setReading(true)
      try {
        const read = await readSecretFile(file)
        if (read.ok) onPicked(read.file)
        else onRefused(SECRET_FILE_REFUSAL_TEXT[read.code])
      } catch { onRefused(SECRET_FILE_REFUSAL_TEXT.invalid_file_content) } finally { setReading(false) }
    }} />
    {error && <p role="alert" data-secret-file-error className="text-[13px] text-[var(--color-danger)]">{error}</p>}
  </div>
}

/** What a write-only field shows while empty: the stored value is kept. */
export const WRITE_ONLY_PLACEHOLDER = 'Unchanged'

/**
 * The value fields of a local credential `type`, write-only (Credentials Lock's Replace…): the
 * same labels and controls as {@link LocalCredentialForm}, every one empty with
 * {@link WRITE_ONLY_PLACEHOLDER}, nothing read back. A checkbox becomes Unchanged / On / Off,
 * the Auth scheme select starts at Unchanged, and a scheme's own input (Header template,
 * Username, Query parameter name) shows only once that scheme is chosen. An `api_token` also gets
 * one input per stored parameter: the lock's flat `params.<key>` among `fields`, masked when
 * listed in `secretFields`. `values` are what was typed (flat keys); {@link writeOnlyCredentialValues}
 * turns them into what to send. `compact` is the dialog scale (Finish setup), with `inputClass` its field style.
 */
export function WriteOnlyCredentialFields({ type, values, onChange, fields: stored = [], secretFields = [], fieldLabels = {}, autoFocus = false, compact = false, inputClass = settingsInputClass }: {
  type: LocalCredentialType
  values: Record<string, string>
  onChange: (key: string, value: string) => void
  /** The record's flat fields (Credentials Lock rows): `params.<key>` adds a parameter's input. */
  fields?: readonly string[]
  /** Those of `fields` that are secret: their inputs are masked. */
  secretFields?: readonly string[]
  /** Declared labels of those fields by name; a free-form parameter keeps its key. */
  fieldLabels?: Readonly<Record<string, string>>
  autoFocus?: boolean
  compact?: boolean
  inputClass?: string
}): React.JSX.Element {
  const id = useId()
  const label = (htmlFor: string, text: string, info?: string) => compact
    ? <label htmlFor={htmlFor} className="block text-xs font-medium text-[var(--color-text-secondary)]">{text}</label>
    : <SettingsLabel htmlFor={htmlFor} info={info}>{text}</SettingsLabel>
  const set = (key: string) => (e: { target: { value: string } }) => onChange(key, e.target.value)
  const own = fields[type] ?? []
  const first = own[0]?.key ?? (type === 'google_service_account' ? 'service_account_json' : '')
  return <div className="space-y-3">
    {own.map(field => <div key={field.key} className="space-y-1">
      {label(`${id}-${field.key}`, field.label)}
      {field.type === 'checkbox'
        ? <select id={`${id}-${field.key}`} autoFocus={autoFocus && field.key === first} className={inputClass} value={values[field.key] ?? ''} onChange={set(field.key)}>
          <option value="">{WRITE_ONLY_PLACEHOLDER}</option><option value="true">On</option><option value="false">Off</option>
        </select>
        : <input id={`${id}-${field.key}`} autoFocus={autoFocus && field.key === first} className={inputClass} autoComplete="off" spellCheck={false}
          type={field.type === 'password' ? 'password' : 'text'} inputMode={field.type === 'number' ? 'numeric' : undefined}
          placeholder={WRITE_ONLY_PLACEHOLDER} value={values[field.key] ?? ''} onChange={set(field.key)} />}
    </div>)}
    {type === 'api_token' && <>
      {stored.filter(field => field.startsWith('params.')).map(field => <div key={field} className="space-y-1" data-param-field={field}>
        {label(`${id}-${field}`, fieldLabels[field] ?? field.slice('params.'.length))}
        <input id={`${id}-${field}`} className={inputClass} autoComplete="off" spellCheck={false} type={secretFields.includes(field) ? 'password' : 'text'}
          placeholder={WRITE_ONLY_PLACEHOLDER} value={values[field] ?? ''} onChange={set(field)} />
      </div>)}
      <div className="space-y-1">{label(`${id}-header`, 'Auth scheme', AUTH_SCHEME_INFO)}<select id={`${id}-header`} className={inputClass} value={values.api_token_type ?? ''} onChange={set('api_token_type')}>
        <option value="">{WRITE_ONLY_PLACEHOLDER}</option>{API_TOKEN_SCHEME_OPTIONS.map(o => <option key={o.value} value={o.value}>{o.label}</option>)}
      </select></div>
      {(() => {
        const input = SCHEME_INPUTS[values.api_token_type as keyof typeof SCHEME_INPUTS]
        return input && <div className="space-y-1">{label(`${id}-${input.key}`, input.label, input.info)}<input id={`${id}-${input.key}`} className={`${inputClass}${input.mono ? ' font-mono' : ''}`} autoComplete="off" spellCheck={false} placeholder={WRITE_ONLY_PLACEHOLDER} value={values[input.key] ?? ''} onChange={set(input.key)} /></div>
      })()}
    </>}
    {type === 'google_service_account' && <div className="space-y-1">{label(`${id}-json`, 'Service account JSON')}<textarea id={`${id}-json`} autoFocus={autoFocus} className={`${inputClass} font-mono`} rows={7} autoComplete="off" spellCheck={false} placeholder={WRITE_ONLY_PLACEHOLDER} value={values.service_account_json ?? ''} onChange={set('service_account_json')} /></div>}
  </div>
}

/**
 * What {@link WriteOnlyCredentialFields} sends: only the fields filled in, as text (main reads
 * them as the kit does). A service account's JSON becomes its fields (only those in `keeps`,
 * the type's fields, when given); an `api_token` keeps only the chosen scheme's own input (none when the scheme is Unchanged).
 * @throws Error for service account JSON that does not parse.
 */
export function writeOnlyCredentialValues(type: LocalCredentialType, values: Record<string, string>, keeps?: readonly string[]): Record<string, string> {
  const filled = Object.fromEntries(Object.entries(values).filter(([, value]) => value.trim() !== ''))
  if (type === 'api_token') return withoutInactiveSchemeInputs(filled, filled.api_token_type)
  if (type !== 'google_service_account' || filled.service_account_json === undefined) return filled
  let parsed: unknown
  try { parsed = JSON.parse(filled.service_account_json) } catch { throw new Error('Enter valid service account JSON.') }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) throw new Error('Enter valid service account JSON.')
  const out: Record<string, string> = {}
  for (const [key, value] of Object.entries(parsed as Record<string, unknown>)) {
    if (keeps && !keeps.includes(key)) continue
    if (typeof value === 'string' || typeof value === 'number' || typeof value === 'boolean') out[key] = String(value)
  }
  return out
}
