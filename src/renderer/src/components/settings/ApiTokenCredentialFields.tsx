import { useEffect, useRef, useState } from 'react'
import { ChevronDown, ChevronRight, Plus, X } from 'lucide-react'
import type { ApiTokenDeclaredField, ApiTokenParam, ApiTokenScheme, ApiTokenShape } from '../../../../shared/serviceCredentials'
import { SettingsButton, SettingsHint, SettingsIconButton, SettingsLabel, settingsInputClass } from './SettingsLayout'

/**
 * The `api_token` parts of the local credential form (contract 1.39.0, C7 + UI-D1): the declared
 * fields under the token, and **Advanced parameters** — the auth scheme, its one input, and the
 * free-form extra parameters. Values are write-only, as everywhere in the form: nothing stored is
 * read back, only the record's shape (`ServiceCredentialDto.apiToken`).
 */

/** Core's limit (C1): declared and free-form entries together. */
export const MAX_API_TOKEN_PARAMS = 20
/** What Custom header starts with when chosen with no template typed. */
export const DEFAULT_HEADER_TEMPLATE = 'Authorization: Bearer {TOKEN}'

export const API_TOKEN_SCHEME_OPTIONS: { value: ApiTokenScheme; label: string }[] = [
  { value: 'bearer', label: 'Bearer' },
  { value: 'custom', label: 'Custom header' },
  { value: 'basic', label: 'Basic' },
  { value: 'query', label: 'Query parameter' }
]
export const AUTH_SCHEME_INFO = 'How the token is sent. Bearer: Authorization: Bearer <token>. Custom header: your own header template. Basic: a username with the token as the password. Query parameter: ?<name>=<token> on every request.'

/** The one input that belongs to a non-bearer scheme: its record key and wording. */
export interface SchemeInput { key: 'api_token_template' | 'basic_username' | 'query_param_name'; label: string; placeholder: string; info: string; mono?: boolean }
export const SCHEME_INPUTS: Partial<Record<ApiTokenScheme, SchemeInput>> = {
  custom: { key: 'api_token_template', label: 'Header template', placeholder: DEFAULT_HEADER_TEMPLATE, info: 'Use {TOKEN} for the token and {param.<key>} for a parameter. Never type the token itself here. This template is not secret.' },
  basic: { key: 'basic_username', label: 'Username', placeholder: '{param.email} or a fixed username', info: 'Sent as Authorization: Basic, with this username and the token as the password. Use {param.<key>} to take it from a parameter.' },
  query: { key: 'query_param_name', label: 'Query parameter name', placeholder: 'api_key', info: 'The token is added to every request as ?<name>=<token>.', mono: true }
}
/** Every scheme input's key: only the chosen scheme's is ever sent. */
export const SCHEME_INPUT_KEYS = Object.values(SCHEME_INPUTS).map(input => input!.key)

/** Whether a refused save's message is about the scheme or the parameters (core's validation text, or main's missing scheme input): what Advanced parameters holds. */
export function isSchemeOrParamError(message: string): boolean {
  return /\bparams?\b|api_token_type|api_token_template|basic_username|query_param_name|^Enter the (Header template|Username|Query parameter name)/i.test(message)
}

/** Drop the inputs of every scheme but `scheme` (all of them when it is not a known scheme). */
export function withoutInactiveSchemeInputs<T>(values: Record<string, T>, scheme: unknown): Record<string, T> {
  const keep = typeof scheme === 'string' ? SCHEME_INPUTS[scheme as ApiTokenScheme]?.key : undefined
  const out = { ...values }
  for (const key of SCHEME_INPUT_KEYS) if (key !== keep) delete out[key]
  return out
}

/**
 * Advanced auto-open (UI-D1), read once on mount from the stored shape: open when a non-bearer
 * scheme was chosen without a slot's declared fields, or a param is not a declared one. A
 * slot-preset scheme with its declared fields therefore stays closed.
 */
export function shouldOpenAdvanced(shape: ApiTokenShape | undefined): boolean {
  if (!shape) return false
  const declared = new Set(shape.declaredFields.map(f => f.key))
  if (shape.scheme && shape.scheme !== 'bearer' && declared.size === 0) return true
  return shape.params.some(p => p.key !== '' && !declared.has(p.key))
}

/** A free-form parameter row; `id` keeps React's key and focus on the row while keys are typed. */
export interface ExtraParamRow { id: number; key: string; value: string; secret: boolean }
let rowSeq = 0
export const newExtraRow = (patch: Partial<Omit<ExtraParamRow, 'id'>> = {}): ExtraParamRow => ({ id: ++rowSeq, key: '', value: '', secret: false, ...patch })

/** The stored free-form keys as rows with empty values (values are write-only); declared keys are never listed. */
export function initialExtraRows(shape: ApiTokenShape | undefined): ExtraParamRow[] {
  if (!shape) return []
  const declared = new Set(shape.declaredFields.map(f => f.key))
  return shape.params.filter(p => !declared.has(p.key)).map(p => newExtraRow({ key: p.key, secret: p.secret }))
}

/**
 * The `params` an `api_token` save sends: every declared field (its secret flag the declaration's), then the
 * free-form rows minus those left completely blank. Core replaces the whole list, so all of them go.
 */
export function apiTokenParams(declared: readonly ApiTokenDeclaredField[], declaredValues: Readonly<Record<string, string>>, rows: readonly ExtraParamRow[]): ApiTokenParam[] {
  return [
    ...declared.map(f => ({ key: f.key, value: declaredValues[f.key] ?? '', secret: f.secret })),
    ...rows.filter(r => r.key.trim() !== '' || r.value !== '').map(({ key, value, secret }) => ({ key, value, secret }))
  ]
}

/**
 * The declared fields (C5) under the token, in declaration order: label, `*` when required, a masked input
 * when secret, the placeholder, and the description as a hint that is there in every state.
 */
export function ApiTokenDeclaredFields({ id, declared, values, onChange }: {
  id: string
  declared: readonly ApiTokenDeclaredField[]
  values: Readonly<Record<string, string>>
  onChange: (key: string, value: string) => void
}): React.JSX.Element {
  return <>
    {declared.map(field => <div key={field.key} className="space-y-1" data-declared-field={field.key}>
      <SettingsLabel htmlFor={`${id}-param-${field.key}`} infoLabel={field.label}>
        {field.label}{field.required && <span aria-hidden className="ml-0.5 text-[var(--color-danger)]">*</span>}
      </SettingsLabel>
      <input id={`${id}-param-${field.key}`} className={settingsInputClass} autoComplete="off" spellCheck={false}
        type={field.secret ? 'password' : 'text'} aria-required={field.required || undefined} placeholder={field.placeholder}
        value={values[field.key] ?? ''} onChange={e => onChange(field.key, e.target.value)} />
      {field.description && <SettingsHint>{field.description}</SettingsHint>}
    </div>)}
  </>
}

/**
 * **Advanced parameters**: a full-width disclosure (the parent owns `open`: UI-D1 on mount, a failed save),
 * then the Auth scheme, the scheme's own input and the extra parameters. Switching scheme keeps what was
 * typed for the others in `values`; only the chosen scheme's input is sent.
 */
export function ApiTokenAdvancedFields({ id, open, onOpenChange, values, onValue, rows, onRows, declaredCount, keptScheme, keptPlaceholder = 'Unchanged' }: {
  id: string
  open: boolean
  onOpenChange: (open: boolean) => void
  values: Readonly<Record<string, string | boolean>>
  onValue: (key: string, value: string) => void
  rows: readonly ExtraParamRow[]
  onRows: (rows: ExtraParamRow[]) => void
  declaredCount: number
  /** The stored record's scheme: while it is chosen, its input is write-only (empty keeps the stored one, shown as `keptPlaceholder`). */
  keptScheme?: ApiTokenScheme
  keptPlaceholder?: string
}): React.JSX.Element {
  const scheme = (typeof values.api_token_type === 'string' && values.api_token_type ? values.api_token_type : 'bearer') as ApiTokenScheme
  const input = SCHEME_INPUTS[scheme]
  return <div>
    <button type="button" aria-expanded={open} aria-controls={`${id}-advanced`} onClick={() => onOpenChange(!open)}
      className="flex w-full items-center gap-1.5 rounded py-0.5 text-left text-[13px] font-medium text-[var(--color-accent)] hover:text-[var(--color-accent-hover)] focus-visible:outline focus-visible:outline-2 focus-visible:outline-[var(--color-accent)]">
      {open ? <ChevronDown size={14} aria-hidden /> : <ChevronRight size={14} aria-hidden />}Advanced parameters
    </button>
    {open && <div id={`${id}-advanced`} className="mt-2 space-y-3">
      <div className="space-y-1">
        <SettingsLabel htmlFor={`${id}-scheme`} info={AUTH_SCHEME_INFO}>Auth scheme</SettingsLabel>
        <select id={`${id}-scheme`} className={settingsInputClass} value={scheme} onChange={e => {
          const next = e.target.value
          onValue('api_token_type', next)
          if (next === 'custom' && next !== keptScheme && !String(values.api_token_template ?? '').trim()) onValue('api_token_template', DEFAULT_HEADER_TEMPLATE)
        }}>
          {API_TOKEN_SCHEME_OPTIONS.map(o => <option key={o.value} value={o.value}>{o.label}</option>)}
        </select>
      </div>
      {input && <div className="space-y-1">
        <SettingsLabel htmlFor={`${id}-${input.key}`} info={input.info}>{input.label}</SettingsLabel>
        <input id={`${id}-${input.key}`} className={`${settingsInputClass}${input.mono ? ' font-mono' : ''}`} autoComplete="off" spellCheck={false}
          placeholder={scheme === keptScheme ? keptPlaceholder : input.placeholder} value={String(values[input.key] ?? '')} onChange={e => onValue(input.key, e.target.value)} />
      </div>}
      <ApiTokenExtraParams id={id} rows={rows} onRows={onRows} declaredCount={declaredCount} />
    </div>}
  </div>
}

type FocusTarget = { row: number } | 'add' | null

/** The free-form rows: key, value (masked when Secret), Secret and Remove, then Add parameter. */
function ApiTokenExtraParams({ id, rows, onRows, declaredCount }: {
  id: string
  rows: readonly ExtraParamRow[]
  onRows: (rows: ExtraParamRow[]) => void
  declaredCount: number
}): React.JSX.Element {
  const atLimit = declaredCount + rows.length >= MAX_API_TOKEN_PARAMS
  const box = useRef<HTMLDivElement>(null)
  const [focus, setFocus] = useState<FocusTarget>(null)
  useEffect(() => {
    if (!focus || !box.current) return
    const target = focus === 'add' ? box.current.querySelector<HTMLElement>('[data-add-param] button') : box.current.querySelector<HTMLElement>(`[data-param-key="${focus.row}"]`)
    target?.focus()
    setFocus(null)
  }, [focus])
  const update = (rowId: number, patch: Partial<ExtraParamRow>): void => onRows(rows.map(r => r.id === rowId ? { ...r, ...patch } : r))
  const add = (): void => {
    const row = newExtraRow()
    onRows([...rows, row])
    setFocus({ row: row.id })
  }
  const remove = (rowId: number): void => {
    const at = rows.findIndex(r => r.id === rowId)
    const next = rows[at + 1]
    onRows(rows.filter(r => r.id !== rowId))
    setFocus(next ? { row: next.id } : 'add')
  }
  return <div ref={box} className="space-y-2">
    <div>
      <h4 className="text-[14px] font-medium text-[var(--color-text)]">Extra parameters</h4>
      <SettingsHint>Named values scripts read by key. Use {'{param.<key>}'} in a template or username.</SettingsHint>
    </div>
    {rows.length === 0
      ? null
      : rows.map(row => <div key={row.id} className="flex items-center gap-2" data-extra-param>
        <input data-param-key={row.id} aria-label="Parameter key" placeholder="key" autoComplete="off" spellCheck={false}
          className={`${settingsInputClass} !w-32 shrink-0 font-mono`} value={row.key} onChange={e => update(row.id, { key: e.target.value })} />
        <input id={`${id}-param-value-${row.id}`} aria-label={`Value of ${row.key || 'parameter'}`} placeholder="value" autoComplete="off" spellCheck={false}
          type={row.secret ? 'password' : 'text'} className={`${settingsInputClass} min-w-0 flex-1`} value={row.value} onChange={e => update(row.id, { value: e.target.value })} />
        <label className="flex shrink-0 items-center gap-1.5 text-[13px]"><input type="checkbox" checked={row.secret} onChange={e => update(row.id, { secret: e.target.checked })} />Secret</label>
        <SettingsIconButton title="Remove parameter" aria-label={`Remove ${row.key || 'parameter'}`} onClick={() => remove(row.id)}><X size={14} aria-hidden /></SettingsIconButton>
      </div>)}
    {/* The limit note sits beside the button, so reaching it moves nothing (rule 1). */}
    <div className="flex items-center gap-2" data-add-param>
      <SettingsButton disabled={atLimit} onClick={add}><Plus size={14} aria-hidden />Add parameter</SettingsButton>
      {atLimit && <span className="text-[13px] text-[var(--color-text-muted)]">20 parameters is the limit.</span>}
    </div>
  </div>
}
