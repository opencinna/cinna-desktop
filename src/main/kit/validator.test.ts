import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest'
import {
  MAX_EXAMPLE_PROMPTS,
  MAX_EXAMPLE_PROMPT_CHARS
} from '../../shared/kit/manifest'
import {
  appendFileSync,
  cpSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  renameSync,
  rmSync,
  statSync,
  writeFileSync
} from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'

vi.mock('../logger/logger', () => ({
  createLogger: () => ({ debug: () => {}, info: () => {}, warn: () => {}, error: () => {} })
}))

import { createLayoutView, parseLayout } from './layout'
import {
  readCommandCatalog,
  validateAgentFolder,
  validateManifest,
  type Finding,
  type ValidationReport
} from './validator'
import type { CinnaAgentManifest } from '../../shared/kit/manifest'

const repoRoot = join(dirname(fileURLToPath(import.meta.url)), '../../..')
const contractDir = join(repoRoot, 'resources/cinna-agent-kit')
const CONTRACT_VERSION = readFileSync(join(contractDir, 'CONTRACT_VERSION'), 'utf8').trim()
const layout = createLayoutView(
  parseLayout(JSON.parse(readFileSync(join(contractDir, 'layout.json'), 'utf8')))
)

const OPTIONS = { layout, contractVersion: CONTRACT_VERSION }

/**
 * The scaffold Phase 2 will do for real: copy `templates/agent/`, restore the
 * dotted ignore files, substitute the tokens. Validating what the contract
 * actually ships is the point — a template that does not pass its own validator
 * is a broken contract.
 */
function scaffold(parent: string, slug: string): string {
  const agentDir = join(parent, slug)
  cpSync(join(contractDir, 'templates/agent'), agentDir, { recursive: true })
  // Read the dot-restore pairs from the contract, exactly as Phase 2's
  // scaffolder must — hard-coding them here would hide a missing pair.
  for (const [from, to] of layout.scaffoldIgnoreFiles('agent')) {
    renameSync(join(agentDir, from), join(agentDir, to))
  }

  const tokens: Record<string, string> = {
    SLUG: slug,
    NAME: 'Invoice Watcher',
    DESCRIPTION: 'Flags invoices that arrive without a purchase-order number.',
    ID: '3f2504e0-4f89-41d3-9a0c-0305e82c3301',
    CONTRACT_VERSION,
    KIT_VERSION: CONTRACT_VERSION,
    CREATED_AT: '2026-09-02T10:00:00Z'
  }
  const substitute = (dir: string): void => {
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      const abs = join(dir, entry.name)
      if (entry.isDirectory()) {
        substitute(abs)
        continue
      }
      const before = readFileSync(abs, 'utf8')
      const after = before.replace(/\{\{([A-Z_]+)\}\}/g, (match, token: string) => tokens[token] ?? match)
      if (after !== before) writeFileSync(abs, after)
    }
  }
  substitute(agentDir)
  return agentDir
}

function readManifest(agentDir: string): CinnaAgentManifest {
  return JSON.parse(readFileSync(join(agentDir, 'cinna-agent.json'), 'utf8'))
}

function patchManifest(agentDir: string, patch: (m: CinnaAgentManifest) => void): void {
  const manifest = readManifest(agentDir)
  patch(manifest)
  writeFileSync(join(agentDir, 'cinna-agent.json'), `${JSON.stringify(manifest, null, 2)}\n`)
}

const codes = (findings: Finding[]): string[] => findings.map((f) => f.code)

function expectError(report: ValidationReport, code: string): void {
  expect(codes(report.errors), `expected error ${code}`).toContain(code)
}

let home: string
let agentDir: string

beforeEach(() => {
  home = mkdtempSync(join(tmpdir(), 'cinna-validate-'))
  mkdirSync(join(home, 'Local'), { recursive: true })
  agentDir = scaffold(join(home, 'Local'), 'invoice-watcher')
})

afterEach(() => {
  rmSync(home, { recursive: true, force: true })
})

describe('validateAgentFolder — a freshly scaffolded agent', () => {
  it('passes with no errors', () => {
    const report = validateAgentFolder(agentDir, OPTIONS)
    expect(report.errors).toEqual([])
  })

  it('warns only about what is genuinely not filled in yet', () => {
    const report = validateAgentFolder(agentDir, OPTIONS)
    expect(codes(report.warnings).sort()).toEqual(['cloud.example_prompts.missing', 'cloud.unroutable'])
  })

  it('rejects more example prompts than the contract allows', () => {
    // Untested until now, and the bound is enforced twice: here, where the
    // author is told, and in `synthesizeFolderAgentMetadata`, which bounds what
    // actually reaches the composer and the agent-as-tool description. Both
    // read `MAX_EXAMPLE_PROMPTS` from the manifest module, so this test is also
    // what makes changing that constant visible on this side.
    patchManifest(agentDir, (m) => {
      m.example_prompts = Array.from(
        { length: MAX_EXAMPLE_PROMPTS + 1 },
        (_, i) => `prompt ${i}`
      )
    })
    expectError(validateAgentFolder(agentDir, OPTIONS), 'manifest.example_prompts.too_many')
  })

  it('accepts exactly as many example prompts as the contract allows', () => {
    // The boundary is `>`, not `>=`. Without this, tightening the check by one
    // would reject a legal manifest and the suite above would still pass.
    patchManifest(agentDir, (m) => {
      m.example_prompts = Array.from({ length: MAX_EXAMPLE_PROMPTS }, (_, i) => `prompt ${i}`)
    })
    expect(codes(validateAgentFolder(agentDir, OPTIONS).errors)).not.toContain(
      'manifest.example_prompts.too_many'
    )
  })

  it('rejects an example prompt longer than the contract allows', () => {
    patchManifest(agentDir, (m) => {
      m.example_prompts = ['x'.repeat(MAX_EXAMPLE_PROMPT_CHARS + 1)]
    })
    expectError(validateAgentFolder(agentDir, OPTIONS), 'manifest.example_prompts.item_too_long')
  })

  it('accepts an example prompt of exactly the allowed length', () => {
    patchManifest(agentDir, (m) => {
      m.example_prompts = ['x'.repeat(MAX_EXAMPLE_PROMPT_CHARS)]
    })
    expect(codes(validateAgentFolder(agentDir, OPTIONS).errors)).not.toContain(
      'manifest.example_prompts.item_too_long'
    )
  })

  it('is cloud-ready once it has example prompts', () => {
    patchManifest(agentDir, (m) => {
      m.example_prompts = ['What is my status today?', 'Check the invoices from <last week>']
    })
    const report = validateAgentFolder(agentDir, OPTIONS)
    expect(report.errors).toEqual([])
    expect(report.warnings).toEqual([])
  })

  it('resolves the /run: reference the template ships a command for', () => {
    patchManifest(agentDir, (m) => {
      m.status_refresh_command = '/run:status'
    })
    expect(validateAgentFolder(agentDir, OPTIONS).errors).toEqual([])
  })
})

describe('validateAgentFolder — manifest errors', () => {
  it('never throws on a truncated manifest, and reports it', () => {
    writeFileSync(join(agentDir, 'cinna-agent.json'), '{ "name": "half a mani')
    let report: ValidationReport | undefined
    expect(() => {
      report = validateAgentFolder(agentDir, OPTIONS)
    }).not.toThrow()
    expectError(report!, 'manifest.manifest_invalid_json')
  })

  it('reports a manifest that is not an object', () => {
    writeFileSync(join(agentDir, 'cinna-agent.json'), '["not", "a", "manifest"]')
    expectError(validateAgentFolder(agentDir, OPTIONS), 'manifest.manifest_not_object')
  })

  it('reports a missing manifest', () => {
    rmSync(join(agentDir, 'cinna-agent.json'))
    expectError(validateAgentFolder(agentDir, OPTIONS), 'manifest.manifest_not_found')
  })

  it('requires the stable id', () => {
    patchManifest(agentDir, (m) => {
      delete m.id
    })
    expectError(validateAgentFolder(agentDir, OPTIONS), 'manifest.id.missing')
  })

  it('requires the id to be a UUID', () => {
    patchManifest(agentDir, (m) => {
      m.id = 'invoice-watcher'
    })
    expectError(validateAgentFolder(agentDir, OPTIONS), 'manifest.id.invalid')
  })

  it('requires a description', () => {
    patchManifest(agentDir, (m) => {
      m.description = ''
    })
    expectError(validateAgentFolder(agentDir, OPTIONS), 'manifest.description.empty')
  })

  it('requires the slug to match the folder name', () => {
    patchManifest(agentDir, (m) => {
      m.slug = 'payout-reconciler'
    })
    expectError(validateAgentFolder(agentDir, OPTIONS), 'manifest.slug.folder_mismatch')
  })

  it('rejects a slug that is not a slug', () => {
    patchManifest(agentDir, (m) => {
      m.slug = 'Invoice Watcher'
    })
    expectError(validateAgentFolder(agentDir, OPTIONS), 'manifest.slug.pattern')
  })

  it('rejects a credential env_prefix that is not upper snake case', () => {
    patchManifest(agentDir, (m) => {
      m.credentials = [{ name: 'Vendor Portal', type: 'api_token', env_prefix: 'vendor-portal' }]
    })
    expectError(validateAgentFolder(agentDir, OPTIONS), 'manifest.credentials.env_prefix')
  })

  it('warns about a credential type it does not recognise but does not reject it', () => {
    patchManifest(agentDir, (m) => {
      m.credentials = [{ name: 'Something New', type: 'quantum_oauth', env_prefix: 'SOMETHING_NEW_' }]
    })
    const report = validateAgentFolder(agentDir, OPTIONS)
    expect(report.errors).toEqual([])
    expect(codes(report.warnings)).toContain('manifest.credentials.type_unknown')
  })

  it('knows every credential type the shipped schema lists, Google Meet and Google Tasks included', () => {
    const schema = JSON.parse(readFileSync(join(contractDir, 'schema/cinna-agent.schema.json'), 'utf8'))
    const types: string[] = schema.properties.credentials.items.properties.type.examples
    expect(types).toEqual(expect.arrayContaining(['gmeet_oauth', 'gmeet_oauth_readonly', 'gtasks_oauth']))
    patchManifest(agentDir, (m) => {
      m.credentials = types.map((type, i) => ({ name: `Slot ${i}`, type, env_prefix: `SLOT_${i}_` }))
    })
    const report = validateAgentFolder(agentDir, OPTIONS)
    expect(report.warnings.filter((f) => f.code === 'manifest.credentials.type_unknown')).toEqual([])
  })

  it('warns, as kit.py does, about an api_token template declared without a type', () => {
    const warned = (fields: string[]): boolean => {
      patchManifest(agentDir, (m) => {
        m.credentials = [{ name: 'Vendor', type: 'api_token', env_prefix: 'VENDOR_', fields }]
      })
      const report = validateAgentFolder(agentDir, OPTIONS)
      expect(report.errors).toEqual([])
      return codes(report.warnings).includes('manifest.credentials.fields.template_without_type')
    }
    expect(warned(['api_token_template', 'api_token'])).toBe(true)
    expect(warned(['api_token'])).toBe(false)
    expect(warned(['api_token_type', 'api_token_template', 'api_token'])).toBe(false)
  })

  it('warns, as kit.py does, about a malformed api_token auth or declared_fields, never an error', () => {
    const warnings = (slot: Record<string, unknown>): string[] => {
      patchManifest(agentDir, (m) => { m.credentials = [{ name: 'Vendor', env_prefix: 'VENDOR_', fields: ['api_token'], type: 'api_token', ...slot }] })
      const report = validateAgentFolder(agentDir, OPTIONS)
      expect(report.errors).toEqual([])
      return codes(report.warnings).filter((c) => c.startsWith('manifest.credentials.auth') || c.startsWith('manifest.credentials.declared_fields'))
    }
    expect(warnings({ auth: { scheme: 'basic', username: '{param.email}' }, declared_fields: [{ key: 'email' }] })).toEqual([])
    expect(warnings({ auth: { scheme: 'basic' } })).toEqual(['manifest.credentials.auth.username.required'])
    expect(warnings({ auth: { scheme: 'query', query_param: 'api key' } })).toEqual(['manifest.credentials.auth.query_param.pattern'])
    expect(warnings({ auth: { scheme: 'custom', template: 'X-Key: {param.k}' } })).toEqual(['manifest.credentials.auth.template.unknown_param'])
    expect(warnings({ auth: { scheme: 'oauth' } })).toEqual(['manifest.credentials.auth.scheme'])
    expect(warnings({ declared_fields: [{ key: 'Email' }, { key: 'a', secret: true, default: 'x' }, { key: 'a' }] }))
      .toEqual(['manifest.credentials.declared_fields.key', 'manifest.credentials.declared_fields.default', 'manifest.credentials.declared_fields.key.duplicate'])
    expect(warnings({ type: 'email_imap', auth: { scheme: 'basic' } })).toEqual(['manifest.credentials.auth.ignored'])
  })

  it('warns about an engine it does not recognise but does not reject the folder', () => {
    // Contract 1.2.0's tolerant read, at the one layer that can brick a folder:
    // an *error* here makes `scannerService` mark the agent `invalid` and
    // `collectEngineAgents` drop it from the engine entirely, which is exactly
    // what "minor bumps are additive and safe to ignore" promises against.
    patchManifest(agentDir, (m) => {
      m.runtime = { engine: 'future-engine' }
    })
    const report = validateAgentFolder(agentDir, OPTIONS)
    expect(report.errors).toEqual([])
    expect(codes(report.warnings)).toContain('manifest.runtime.engine')
    // And it says where the agent runs instead: OpenCode, not the user's default.
    expect(report.warnings.find((f) => f.code === 'manifest.runtime.engine')?.message).toMatch(/runs on OpenCode/)
  })

  it('warns when the Claude engine is paired with a credential', () => {
    patchManifest(agentDir, (m) => {
      m.runtime = { engine: 'claude', credential: 'Anthropic' }
    })
    const report = validateAgentFolder(agentDir, OPTIONS)
    expect(report.errors).toEqual([])
    expect(codes(report.warnings)).toContain('manifest.runtime.engine')
  })

  it('warns when the Antigravity engine is paired with a credential: it runs on its own Google login', () => {
    patchManifest(agentDir, (m) => {
      m.runtime = { engine: 'antigravity', credential: 'Gemini' }
    })
    const report = validateAgentFolder(agentDir, OPTIONS)
    expect(report.errors).toEqual([])
    expect(report.warnings.find((f) => f.code === 'manifest.runtime.engine')?.message).toMatch(/own CLI login, so runtime.credential is ignored/)
  })

  it('says nothing about an engine it knows, on its own', () => {
    patchManifest(agentDir, (m) => {
      m.runtime = { engine: 'claude' }
    })
    const report = validateAgentFolder(agentDir, OPTIONS)
    expect(report.errors).toEqual([])
    expect(codes(report.warnings)).not.toContain('manifest.runtime.engine')
  })

  it('warns, never errors, about an effort with no model beside it, and is silent with one', () => {
    patchManifest(agentDir, (m) => {
      m.runtime = { engine: 'claude', effort: 'high', complexity: 'complex' }
    })
    const alone = validateAgentFolder(agentDir, OPTIONS)
    expect(alone.errors).toEqual([])
    expect(alone.warnings.find((f) => f.code === 'manifest.runtime.effort')?.message).toMatch(/without `runtime.model`/)
    patchManifest(agentDir, (m) => {
      m.runtime = { engine: 'claude', model: 'opus', effort: 'high' }
    })
    const paired = validateAgentFolder(agentDir, OPTIONS)
    expect(paired.errors).toEqual([])
    expect(codes(paired.warnings)).not.toContain('manifest.runtime.effort')
  })

  it('rejects a non-string engine', () => {
    patchManifest(agentDir, (m) => {
      m.runtime = { engine: 7 as never }
    })
    expectError(validateAgentFolder(agentDir, OPTIONS), 'manifest.runtime.engine.type')
  })

  it('requires a prompt on a static_prompt schedule and a command on a script_trigger', () => {
    patchManifest(agentDir, (m) => {
      m.schedules = [
        { name: 'daily', cron_string: '0 9 * * *', schedule_type: 'static_prompt' },
        { name: 'watch', cron_string: '*/5 * * * *', schedule_type: 'script_trigger' },
        { name: 'broken', cron_string: 'every day', schedule_type: 'static_prompt', prompt: 'go' }
      ]
    })
    const report = validateAgentFolder(agentDir, OPTIONS)
    expectError(report, 'manifest.schedules.prompt_required')
    expectError(report, 'manifest.schedules.command_required')
    expectError(report, 'manifest.schedules.cron')
  })

  it('rejects a handover target that is not a slug and warns when the sibling is absent', () => {
    patchManifest(agentDir, (m) => {
      m.handovers = [{ target_slug: 'Payout Reconciler' }, { target_slug: 'payout-reconciler' }]
    })
    const report = validateAgentFolder(agentDir, OPTIONS)
    expectError(report, 'manifest.handovers.target_slug')
    expect(codes(report.warnings)).toContain('manifest.handovers.target_missing')

    mkdirSync(join(home, 'Local/payout-reconciler'))
    patchManifest(agentDir, (m) => {
      m.handovers = [{ target_slug: 'payout-reconciler' }]
    })
    expect(codes(validateAgentFolder(agentDir, OPTIONS).warnings)).not.toContain(
      'manifest.handovers.target_missing'
    )
  })

  it('recognizes the explicit coordinator pair without treating it as a sibling folder', () => {
    patchManifest(agentDir, (m) => { m.handovers = [{ target_slug: 'coordinator', target_kind: 'coordinator' }] })
    let report = validateAgentFolder(agentDir, OPTIONS)
    expect(codes(report.errors).filter((code) => code.startsWith('manifest.handovers'))).toEqual([])
    expect(codes(report.warnings)).not.toContain('manifest.handovers.target_missing')
    patchManifest(agentDir, (m) => { m.handovers = [{ target_slug: 'coordinator' }] })
    report = validateAgentFolder(agentDir, OPTIONS)
    expect(codes(report.warnings)).toContain('manifest.handovers.target_missing')
    patchManifest(agentDir, (m) => { m.handovers = [{ target_slug: 'writer', target_kind: 'coordinator' }] })
    expectError(validateAgentFolder(agentDir, OPTIONS), 'manifest.handovers.target_kind.coordinator_target')
  })

  it('rejects a publication with no platform', () => {
    patchManifest(agentDir, (m) => {
      m.publications = [{ agent_id: 'a1' } as never]
    })
    expectError(validateAgentFolder(agentDir, OPTIONS), 'manifest.publications.required')
  })

  it('rejects an API key parked in runtime.credential', () => {
    patchManifest(agentDir, (m) => {
      m.runtime = { model: 'claude-sonnet-4-5', credential: 'sk-ant-not-a-reference' }
    })
    expectError(validateAgentFolder(agentDir, OPTIONS), 'manifest.runtime.credential_looks_like_secret')
  })

  it('accepts a runtime that references a credential by name', () => {
    patchManifest(agentDir, (m) => {
      m.runtime = { model: 'claude-sonnet-4-5', credential: 'anthropic', permissions: { bash: 'ask' } }
    })
    expect(validateAgentFolder(agentDir, OPTIONS).errors).toEqual([])
  })
})

describe('validateAgentFolder — the contract gate', () => {
  it('refuses a folder built against a newer major', () => {
    patchManifest(agentDir, (m) => {
      m.contract_version = '2.0.0'
    })
    expectError(validateAgentFolder(agentDir, OPTIONS), 'contract.app_too_old')
  })

  it('tolerates a legacy schema_version-only manifest with a warning', () => {
    patchManifest(agentDir, (m) => {
      delete m.contract_version
      delete m.id
      m.schema_version = 1
    })
    const report = validateAgentFolder(agentDir, OPTIONS)
    expect(report.errors).toEqual([])
    expect(codes(report.warnings)).toContain('manifest.schema_version.restamp')
  })

  it('notes the deprecated cloud stamp', () => {
    patchManifest(agentDir, (m) => {
      m.cloud = { platform_url: 'https://acme.test', agent_id: 'a1' }
    })
    expect(codes(validateAgentFolder(agentDir, OPTIONS).infos)).toContain('manifest.cloud.deprecated')
  })
})

describe('validateAgentFolder — file-level checks', () => {
  it('reports a prompt file the manifest points at but that is gone', () => {
    rmSync(join(agentDir, 'docs/WORKFLOW_PROMPT.md'))
    expectError(validateAgentFolder(agentDir, OPTIONS), 'files.prompt_missing')
  })

  it('reports a /run: reference that resolves to nothing', () => {
    patchManifest(agentDir, (m) => {
      m.status_refresh_command = '/run:nightly'
    })
    expectError(validateAgentFolder(agentDir, OPTIONS), 'commands.run_reference_unresolved')
  })

  it('a catalogued command with no Makefile produces no warning', () => {
    // Contract 1.18.0 ships no Makefile; commands run through layout.json
    // `local_command_runner`. A missing Makefile must not be reported.
    expect(existsSync(join(agentDir, 'Makefile'))).toBe(false)
    appendFileSync(
      join(agentDir, 'docs/CLI_COMMANDS.yaml'),
      '  - name: reconcile\n    description: Reconcile\n    command: python scripts/reconcile.py\n'
    )
    const report = validateAgentFolder(agentDir, OPTIONS)
    expect(report.errors).toEqual([])
    expect(codes(report.warnings).filter((c) => c.startsWith('commands.'))).toEqual([])
    expect(report.warnings.filter((w) => w.path === 'Makefile')).toEqual([])
  })

  it('ignores a legacy Makefile that lacks a catalogued command', () => {
    // An agent from a kit older than 1.18.0 still has one; it is neither read
    // nor reported, so it validates as before minus the old parity warning.
    writeFileSync(join(agentDir, 'Makefile'), '.PHONY: other\nother:\n\techo other\n')
    appendFileSync(
      join(agentDir, 'docs/CLI_COMMANDS.yaml'),
      '  - name: reconcile\n    description: Reconcile\n    command: python scripts/reconcile.py\n'
    )
    const report = validateAgentFolder(agentDir, OPTIONS)
    expect(report.errors).toEqual([])
    expect(codes(report.warnings).filter((c) => c.startsWith('commands.'))).toEqual([])
  })

  it('warns about a script that is not in scripts/README.md', () => {
    writeFileSync(join(agentDir, 'scripts/fetch_invoices.py'), 'print(1)\n')
    const report = validateAgentFolder(agentDir, OPTIONS)
    expect(codes(report.warnings)).toContain('scripts.uncatalogued')
  })

  it('does not ask for cinna_repos.py, which Cinna may have put there', () => {
    // A catalog from before the helper existed, and no catalog at all.
    writeFileSync(join(agentDir, 'scripts/README.md'), '- cinna_credentials.py\n- update_status.py\n')
    writeFileSync(join(agentDir, 'scripts/cinna_repos.py'), 'print(1)\n')
    expect(codes(validateAgentFolder(agentDir, OPTIONS).warnings)).not.toContain('scripts.uncatalogued')
    mkdirSync(join(agentDir, 'scripts/sub'))
    writeFileSync(join(agentDir, 'scripts/sub/cinna_repos.py'), 'print(1)\n')
    expect(codes(validateAgentFolder(agentDir, OPTIONS).warnings)).toContain('scripts.uncatalogued')
  })

  it('accepts a script once it is catalogued', () => {
    writeFileSync(join(agentDir, 'scripts/fetch_invoices.py'), 'print(1)\n')
    writeFileSync(
      join(agentDir, 'scripts/README.md'),
      `${readFileSync(join(agentDir, 'scripts/README.md'), 'utf8')}\n| \`fetch_invoices.py\` | Fetches invoices. |\n`
    )
    expect(codes(validateAgentFolder(agentDir, OPTIONS).warnings)).not.toContain('scripts.uncatalogued')
  })

  it('reports a .env that no ignore rule covers', () => {
    writeFileSync(join(agentDir, 'credentials/.env'), 'VENDOR_PORTAL_TOKEN=secret\n')
    // The scaffolded .gitignore covers it.
    expect(codes(validateAgentFolder(agentDir, OPTIONS).errors)).not.toContain('secrets.not_ignored')

    writeFileSync(join(agentDir, '.gitignore'), '# somebody emptied this\n')
    rmSync(join(agentDir, 'credentials/.gitignore'))
    expectError(validateAgentFolder(agentDir, OPTIONS), 'secrets.not_ignored')
  })

  it('flags a root credentials.json, which holds live values from the cloud', () => {
    writeFileSync(
      join(agentDir, 'credentials.json'),
      '{"Vendor Portal": {"token": "live-secret"}}\n'
    )
    // The scaffolded .gitignore names it, and the contract excludes it from export.
    const clean = validateAgentFolder(agentDir, OPTIONS)
    expect(codes(clean.errors)).not.toContain('secrets.not_ignored')
    expect(codes(clean.errors)).not.toContain('secrets.exported')

    writeFileSync(join(agentDir, '.gitignore'), 'app-data/\n')
    expectError(validateAgentFolder(agentDir, OPTIONS), 'secrets.not_ignored')
  })

  it('treats every dotenv shape as secret, and leaves examples, samples and templates alone', () => {
    // core's `secret_files` dotenv rule: `.env`, `.env.<suffix>`, `<name>.env`.
    writeFileSync(join(agentDir, '.env.production'), 'TOKEN=secret\n')
    writeFileSync(join(agentDir, 'config/.env.sample'), 'TOKEN=\n')
    writeFileSync(join(agentDir, 'config/vendor.env.template'), 'TOKEN=\n')
    // The scaffolded .gitignore covers it and the contract keeps it home.
    let report = validateAgentFolder(agentDir, OPTIONS)
    expect(codes(report.errors)).not.toContain('secrets.not_ignored')
    expect(codes(report.errors)).not.toContain('secrets.exported')

    writeFileSync(join(agentDir, '.gitignore'), 'app-data/\n')
    report = validateAgentFolder(agentDir, OPTIONS)
    expect(report.warnings.filter((f) => f.code === 'secrets.not_ignored').map((f) => f.path)).toEqual([
      '.env.production'
    ])
  })

  it('keeps an agent scaffolded with the pre-1.5.0 .gitignore valid over a .env.<suffix>', () => {
    // The secret rules of the agent `.gitignore` template bundled before
    // contract 1.5.0, verbatim: they ignore `.env` and `*.env` but not `.env.local`. An ERROR here would turn
    // every such folder `invalid` and drop it from the engine over a gap in its
    // own template, so it warns and names the rule to add.
    const preUnificationRules = [
      'credentials.json',
      '.env',
      '*.env',
      '!.env.example',
      '!*.env.example',
      '*.pem',
      '*.key',
      '*.p12',
      'app-data/',
      '*.tmp'
    ].join('\n')
    writeFileSync(join(agentDir, '.gitignore'), `${preUnificationRules}\n`)
    writeFileSync(join(agentDir, '.env.local'), 'TOKEN=secret\n')
    writeFileSync(join(agentDir, 'credentials/.env'), 'TOKEN=secret\n')
    const report = validateAgentFolder(agentDir, OPTIONS)
    expect(codes(report.errors)).not.toContain('secrets.not_ignored')
    expect(codes(report.errors)).not.toContain('secrets.exported')
    const warning = report.warnings.find((f) => f.code === 'secrets.not_ignored')
    expect(warning?.path).toBe('.env.local')
    expect(warning?.message).toContain("Add `.env.*` to the agent's .gitignore")
  })

  it('still errors for the shapes the old template covered, once their rule is gone', () => {
    writeFileSync(join(agentDir, '.gitignore'), 'app-data/\n')
    writeFileSync(join(agentDir, '.env'), 'TOKEN=secret\n')
    writeFileSync(join(agentDir, 'config/vendor.env'), 'TOKEN=secret\n')
    writeFileSync(join(agentDir, 'config/id.key'), 'k\n')
    const report = validateAgentFolder(agentDir, OPTIONS)
    expect(report.errors.filter((f) => f.code === 'secrets.not_ignored').map((f) => f.path).sort()).toEqual([
      '.env',
      'config/id.key',
      'config/vendor.env'
    ])
  })

  it('flags private key material the same way', () => {
    writeFileSync(join(agentDir, 'config/service-account.pem'), '-----BEGIN PRIVATE KEY-----\n')
    writeFileSync(join(agentDir, '.gitignore'), 'app-data/\n')
    const report = validateAgentFolder(agentDir, OPTIONS)
    expect(codes(report.errors)).toContain('secrets.not_ignored')
    expect(report.errors.find((f) => f.code === 'secrets.not_ignored')?.path).toBe(
      'config/service-account.pem'
    )
  })

  it('reports a secret the contract would let travel', () => {
    writeFileSync(join(agentDir, 'credentials.json'), '{"Vendor Portal": {"token": "x"}}\n')
    // A contract whose exclude list has lost the rule: the validator is the
    // second line of defence and must say so.
    const holed = createLayoutView(
      parseLayout(
        JSON.parse(readFileSync(join(contractDir, 'layout.json'), 'utf8'), (key, value) =>
          key === 'cloud_import_excludes' ? [] : value
        )
      )
    )
    expectError(validateAgentFolder(agentDir, { ...OPTIONS, layout: holed }), 'secrets.exported')
  })

  it('warns about a STATUS.md with no frontmatter', () => {
    writeFileSync(join(agentDir, 'app-data/storage/STATUS.md'), 'everything is fine\n')
    expect(codes(validateAgentFolder(agentDir, OPTIONS).warnings)).toContain(
      'status.frontmatter_missing'
    )
  })

  it('accepts the STATUS.md shape update_status.py writes', () => {
    writeFileSync(
      join(agentDir, 'app-data/storage/STATUS.md'),
      '---\nstatus: ok\nsummary: "42 invoices checked"\ntimestamp: 2026-09-02T10:15:00Z\n---\n'
    )
    const report = validateAgentFolder(agentDir, OPTIONS)
    expect(codes(report.warnings)).not.toContain('status.frontmatter_missing')
    expect(codes(report.warnings)).not.toContain('status.field_missing')
  })

  it('survives a folder that is not there at all', () => {
    let report: ValidationReport | undefined
    expect(() => {
      report = validateAgentFolder(join(home, 'Local/ghost'), OPTIONS)
    }).not.toThrow()
    expect(report!.errors.length).toBeGreaterThan(0)
  })
})


describe('the contract drives the scaffold', () => {
  it('names every dotless ignore file, including the one under app-data', () => {
    const pairs = layout.scaffoldIgnoreFiles('agent').map(([from, to]) => `${from} -> ${to}`)
    expect(pairs).toEqual([
      'gitignore -> .gitignore',
      'app-data/cache/gitignore -> app-data/cache/.gitignore'
    ])
    expect(layout.scaffoldIgnoreFiles('root').map(([from]) => from)).toEqual(['gitignore'])
  })

  it('leaves no dotless ignore file behind in a scaffolded agent', () => {
    expect(statSync(join(agentDir, '.gitignore')).isFile()).toBe(true)
    expect(statSync(join(agentDir, 'app-data/cache/.gitignore')).isFile()).toBe(true)
    expect(readdirSync(agentDir)).not.toContain('gitignore')
    expect(readdirSync(join(agentDir, 'app-data/cache'))).not.toContain('gitignore')
    // credentials/.gitignore keeps its dot in the template and is not a pair.
    expect(statSync(join(agentDir, 'credentials/.gitignore')).isFile()).toBe(true)
  })

  it('ships the pyproject.toml the local command rule tests for', () => {
    expect(statSync(join(agentDir, 'pyproject.toml')).isFile()).toBe(true)
    const command = readCommandCatalog(agentDir).commands[0].command
    expect(command).toBe('python scripts/update_status.py --status ok --summary "Ready"')
    expect(layout.localizeCommand(command, { hasPyproject: true })).toBe(
      'uv run scripts/update_status.py --status ok --summary "Ready"'
    )
  })
})

describe('validateAgentFolder — the command catalog', () => {
  it('refuses a command whose line this reader would mis-read', () => {
    writeFileSync(
      join(agentDir, 'docs/CLI_COMMANDS.yaml'),
      [
        'commands:',
        '  - name: status',
        '    description: Refresh the status file.',
        '    command: python scripts/update_status.py',
        '  - name: tag',
        '    description: Tag a run.',
        '    command: python scripts/tag.py --tag #1 --keep',
        ''
      ].join('\n')
    )
    const report = validateAgentFolder(agentDir, OPTIONS)
    expectError(report, 'commands.unparseable')
    expect(report.errors.find((f) => f.code === 'commands.unparseable')?.message).toContain('"tag"')

    // The good command is still read; only the unreadable entry is dropped.
    const catalog = readCommandCatalog(agentDir)
    expect(catalog.commands.map((c) => c.name)).toEqual(['status'])
    expect(catalog.unreadable.map((u) => u.name)).toEqual(['tag'])
  })

  it('reads the shipped catalog with nothing to refuse', () => {
    const catalog = readCommandCatalog(agentDir)
    expect(catalog.unreadable).toEqual([])
    expect(catalog.commands.map((c) => c.name)).toEqual(['status'])
  })
})

describe('validateAgentFolder — the ignore check decides per path', () => {
  it('does not let a rule scoped to credentials/ cover a stray root .env', () => {
    writeFileSync(join(agentDir, '.gitignore'), 'credentials/.env\n')
    writeFileSync(join(agentDir, 'notes.env'), 'TOKEN=leaked\n')
    const report = validateAgentFolder(agentDir, OPTIONS)
    expect(report.errors.find((f) => f.code === 'secrets.not_ignored')?.path).toBe('notes.env')
  })

  it('accepts the ignore patterns people actually write', () => {
    writeFileSync(join(agentDir, 'credentials/.env'), 'TOKEN=x\n')
    for (const rule of ['*.env*', '**/*.env', 'credentials/*', 'credentials/.env']) {
      writeFileSync(join(agentDir, '.gitignore'), `${rule}\n`)
      rmSync(join(agentDir, 'credentials/.gitignore'), { force: true })
      const codesFor = codes(validateAgentFolder(agentDir, OPTIONS).errors)
      expect(codesFor, `rule ${rule} should cover credentials/.env`).not.toContain(
        'secrets.not_ignored'
      )
    }
  })

  it('anchors a leading-slash pattern instead of treating it as slashless', () => {
    // Regression: `/credentials.json` is anchored to the ignore file's directory
    // in git. Reading it as slashless made it "cover" a nested credentials.json
    // that git would happily commit — a false negative in a secret check.
    writeFileSync(join(agentDir, 'scripts/credentials.json'), '{"S":{"k":"x"}}')
    writeFileSync(join(agentDir, '.gitignore'), '/credentials.json\n')
    const anchored = validateAgentFolder(agentDir, OPTIONS)
    expect(anchored.errors.find((f) => f.code === 'secrets.not_ignored')?.path).toBe(
      'scripts/credentials.json'
    )

    // Without the slash the same pattern matches at any depth, as git does.
    writeFileSync(join(agentDir, '.gitignore'), 'credentials.json\n')
    expect(codes(validateAgentFolder(agentDir, OPTIONS).errors)).not.toContain(
      'secrets.not_ignored'
    )
  })

  it('does not let a negation exonerate a secret', () => {
    writeFileSync(join(agentDir, 'credentials.json'), '{"S":{"k":"x"}}')
    writeFileSync(join(agentDir, '.gitignore'), 'credentials.json\n!credentials.json\n')
    expectError(validateAgentFolder(agentDir, OPTIONS), 'secrets.not_ignored')

    // ...including when the re-include is in the deeper of two ignore files.
    writeFileSync(join(home, 'Local/.gitignore'), 'credentials.json\n')
    writeFileSync(join(agentDir, '.gitignore'), '!credentials.json\n')
    expectError(validateAgentFolder(agentDir, OPTIONS), 'secrets.not_ignored')
  })

  it('reads a workshop-level ignore but not a sibling agent’s', () => {
    writeFileSync(join(agentDir, 'credentials.json'), '{"S":{"k":"x"}}')
    writeFileSync(join(agentDir, '.gitignore'), 'app-data/\n')

    writeFileSync(join(home, '.gitignore'), 'credentials.json\n')
    expect(codes(validateAgentFolder(agentDir, OPTIONS).errors)).not.toContain(
      'secrets.not_ignored'
    )

    rmSync(join(home, '.gitignore'))
    mkdirSync(join(home, 'Local/payout-reconciler'), { recursive: true })
    writeFileSync(join(home, 'Local/payout-reconciler/.gitignore'), 'credentials.json\n')
    expectError(validateAgentFolder(agentDir, OPTIONS), 'secrets.not_ignored')
  })

  it('honours a negation the way git does', () => {
    writeFileSync(join(agentDir, 'credentials/.env'), 'TOKEN=x\n')
    writeFileSync(join(agentDir, '.gitignore'), '*.env\n!credentials/.env\n')
    rmSync(join(agentDir, 'credentials/.gitignore'), { force: true })
    expectError(validateAgentFolder(agentDir, OPTIONS), 'secrets.not_ignored')
  })
})

describe('validateAgentFolder — the compatibility gate cannot be lost', () => {
  it('never compares a version with itself', () => {
    patchManifest(agentDir, (m) => {
      m.contract_version = '99.0.0'
    })
    // A caller must pass the active contract version; the gate then fires.
    expectError(validateAgentFolder(agentDir, OPTIONS), 'contract.app_too_old')
  })

  it('says so rather than silently passing when no contract version is known', () => {
    const report = validateManifest(readManifest(agentDir), {})
    expect(codes(report.infos)).toContain('contract.unchecked')
    expect(codes(report.errors)).not.toContain('contract.app_too_old')
  })
})

describe('the shipped schema', () => {
  const schema = JSON.parse(
    readFileSync(join(contractDir, 'schema/cinna-agent.schema.json'), 'utf8')
  ) as {
    required: string[]
    allOf: { if: unknown; else: { required: string[] } }[]
  }

  it('does not require identity at the top level, so a legacy folder parses', () => {
    expect(schema.required).toEqual(['name', 'slug', 'description'])
  })

  it('requires identity of everything that is not legacy, exactly as checkIdentity does', () => {
    expect(schema.allOf[0].else.required).toEqual(['contract_version', 'id'])
    expect(JSON.stringify(schema.allOf[0].if)).toBe(
      JSON.stringify({
        allOf: [
          { required: ['schema_version'] },
          { not: { required: ['contract_version'] } },
          { not: { required: ['id'] } }
        ]
      })
    )
  })

  it('agrees with the validator on both sides of that rule', () => {
    // Legacy: parses under the schema's `then`, warns in the validator.
    patchManifest(agentDir, (m) => {
      delete m.contract_version
      delete m.id
      m.schema_version = 1
    })
    const legacy = validateAgentFolder(agentDir, OPTIONS)
    expect(legacy.errors).toEqual([])
    expect(codes(legacy.warnings)).toContain('manifest.schema_version.restamp')

    // Re-stamped but missing the id: the schema's `else` requires it, so does the validator.
    patchManifest(agentDir, (m) => {
      m.contract_version = CONTRACT_VERSION
      delete m.id
    })
    expectError(validateAgentFolder(agentDir, OPTIONS), 'manifest.id.missing')
  })
})

describe('the shipped templates', () => {
  it('ships the dotless ignore files the contract changelog describes', () => {
    expect(statSync(join(contractDir, 'templates/agent/gitignore')).isFile()).toBe(true)
    expect(statSync(join(contractDir, 'templates/agent/app-data/cache/gitignore')).isFile()).toBe(true)
    expect(statSync(join(contractDir, 'templates/root/gitignore')).isFile()).toBe(true)
    // credentials/.gitignore keeps its dot on purpose.
    expect(statSync(join(contractDir, 'templates/agent/credentials/.gitignore')).isFile()).toBe(true)
  })

  it('leaves no unsubstituted token behind after a scaffold', () => {
    const unresolved: string[] = []
    const walk = (dir: string, rel = ''): void => {
      for (const entry of readdirSync(dir, { withFileTypes: true })) {
        const next = rel === '' ? entry.name : `${rel}/${entry.name}`
        if (entry.isDirectory()) walk(join(dir, entry.name), next)
        else if (/\{\{[A-Z_]+\}\}/.test(readFileSync(join(dir, entry.name), 'utf8'))) {
          unresolved.push(next)
        }
      }
    }
    walk(agentDir)
    expect(unresolved).toEqual([])
  })
})

it('validates the sibling publication ledger rather than obsolete embedded history', () => {
  patchManifest(agentDir, m => { m.publications = [{ agent_id: 'missing-platform' } as never] })
  writeFileSync(join(agentDir, 'publications.json'), JSON.stringify({ publications: [{ platform_url: 'https://fixture.test', agent_id: 'fixture' }] }))
  expect(validateAgentFolder(agentDir, OPTIONS).errors).toEqual([])
  writeFileSync(join(agentDir, 'publications.json'), JSON.stringify({ publications: [{ agent_id: 'fixture' }] }))
  expect(validateAgentFolder(agentDir, OPTIONS).errors).toContainEqual(expect.objectContaining({ code: 'manifest.publications.required', path: 'publications.json' }))
  writeFileSync(join(agentDir, 'publications.json'), '{broken')
  expectError(validateAgentFolder(agentDir, OPTIONS), 'publications.invalid_json')
})

describe('skills (contract 1.10.0, kit.py validate parity)', () => {
  const PIN = {
    package_id: 'io.example.team.skill.pdf-report',
    package_uuid: '0b5c1f8e-6a43-4d7e-9a51-2f0c7d1e9b34',
    name: 'pdf-report',
    revision_number: 1,
    archive_sha256: 'c'.repeat(64)
  }

  function skill(name: string, text: string): void {
    mkdirSync(join(agentDir, 'skills', name), { recursive: true })
    writeFileSync(join(agentDir, 'skills', name, 'SKILL.md'), text)
  }

  it('reports a broken SKILL.md as an error under the platform’s issue code, and a valid one not at all', () => {
    skill('pdf-tools', '---\nname: pdf-tools\ndescription: Fill PDFs.\n---\n')
    skill('broken', '---\nname: other\ndescription: x\n---\n')
    skill('no-description', '---\nname: no-description\n---\n')
    const report = validateAgentFolder(agentDir, OPTIONS)
    expect(report.errors.map((f) => [f.code, f.path])).toEqual([
      ['skills.name_mismatch', 'skills/broken/SKILL.md'],
      ['skills.missing_description', 'skills/no-description/SKILL.md']
    ])
    expect(report.errors[0].message).toBe('skills/broken/SKILL.md: The name in SKILL.md does not match the folder name.')
  })

  it('warns about a version the platform would not keep and a body over 64 KB, without an error', () => {
    skill('listy', '---\nname: listy\ndescription: x\nversion: [1, 2]\n---\n')
    skill('long-version', `---\nname: long-version\ndescription: x\nversion: ${'v'.repeat(65)}\n---\n`)
    skill('numbered', '---\nname: numbered\ndescription: x\nversion: 2\n---\n')
    skill('big', `---\nname: big\ndescription: x\n---\n${'a'.repeat(64 * 1024 + 1)}`)
    const report = validateAgentFolder(agentDir, OPTIONS)
    expect(report.errors).toEqual([])
    expect(report.warnings.filter((f) => f.code.startsWith('skills.')).map((f) => [f.code, f.path])).toEqual([
      ['skills.oversized', 'skills/big/SKILL.md'],
      ['skills.version', 'skills/listy/SKILL.md'],
      ['skills.version', 'skills/long-version/SKILL.md']
    ])
  })

  it('reports a skill past the 50-skill budget as an error, in name order', () => {
    for (let index = 0; index < 51; index++) {
      const name = `s${String(index).padStart(2, '0')}`
      skill(name, `---\nname: ${name}\ndescription: x\n---\n`)
    }
    const report = validateAgentFolder(agentDir, OPTIONS)
    expect(report.errors.map((f) => [f.code, f.path])).toEqual([['skills.budget', 'skills/s50']])
  })

  it('reports a pin named like a skill of this folder, or like a platform skill, as an error', () => {
    skill('pdf-report', '---\nname: pdf-report\ndescription: Reports.\n---\n')
    patchManifest(agentDir, (m) => {
      m.catalog_skills = [
        PIN,
        { ...PIN, package_id: 'io.example.skill.cinna-tasks', package_uuid: '6f1e2d3c-4b5a-4968-8776-655443322110', name: 'cinna-tasks' }
      ]
    })
    const report = validateAgentFolder(agentDir, OPTIONS)
    expect(codes(report.errors).sort()).toEqual([
      'manifest.catalog_skills.name.authored_clash',
      'manifest.catalog_skills.name.platform_clash'
    ])
  })

  it('reports a marketplace pin named like a skill of this folder, like a platform skill, like a catalog pin, or twice', () => {
    skill('pdf-report', '---\nname: pdf-report\ndescription: Reports.\n---\n')
    const MPIN = {
      entry_uuid: '3c9a7e21-5b4d-4f60-8e12-7a9b0c1d2e3f',
      marketplace_uuid: '8d2f4a6b-1c3e-4a5b-9c7d-0e1f2a3b4c5d',
      marketplace_name: 'Team skills',
      name: 'pdf-report',
      archive_sha256: 'd'.repeat(64)
    }
    patchManifest(agentDir, (m) => {
      m.catalog_skills = [{ ...PIN, name: 'csv-export', package_id: 'io.example.skill.csv-export' }]
      m.marketplace_skills = [
        MPIN,
        { ...MPIN, entry_uuid: '5e1d2c3b-4a59-4687-9a6b-5c4d3e2f1a0b', name: 'cinna-tasks' },
        { ...MPIN, entry_uuid: '6f2e3d4c-5b6a-4798-8a7b-6c5d4e3f2a1b', name: 'csv-export' },
        { ...MPIN, entry_uuid: MPIN.entry_uuid.toUpperCase(), name: 'ledger' },
        { ...MPIN, entry_uuid: '7a3f4e5d-6c7b-48a9-9b8c-7d6e5f4a3b2c', name: 'ledger' }
      ]
    })
    const report = validateAgentFolder(agentDir, OPTIONS)
    expect(codes(report.errors).sort()).toEqual([
      'manifest.marketplace_skills.entry_uuid.duplicate',
      'manifest.marketplace_skills.name.authored_clash',
      'manifest.marketplace_skills.name.catalog_clash',
      'manifest.marketplace_skills.name.duplicate',
      'manifest.marketplace_skills.name.platform_clash'
    ])
  })

  it('reports a second pin of the same name or the same package', () => {
    const report = validateManifest(
      { ...readManifest(agentDir), catalog_skills: [PIN, { ...PIN, package_uuid: PIN.package_uuid.toUpperCase() }, { ...PIN, package_uuid: '6f1e2d3c-4b5a-4968-8776-655443322110' }] },
      OPTIONS
    )
    expect(codes(report.errors).sort()).toEqual([
      'manifest.catalog_skills.name.duplicate',
      'manifest.catalog_skills.name.duplicate',
      'manifest.catalog_skills.package_uuid.duplicate'
    ])
  })

  it('reads a package_uuid the way Python’s uuid.UUID does', () => {
    const check = (uuid: unknown): string[] =>
      codes(validateManifest({ ...readManifest(agentDir), catalog_skills: [{ ...PIN, package_uuid: uuid }] }, OPTIONS).errors)
    expect(check('{0B5C1F8E6A434D7E9A512F0C7D1E9B34}')).toEqual([])
    expect(check('urn:uuid:0b5c1f8e-6a43-4d7e-9a51-2f0c7d1e9b34')).toEqual([])
    expect(check('0b5c1f8e-6a43-4d7e-9a51-2f0c7d1e9b3')).toEqual(['manifest.catalog_skills.package_uuid'])
    expect(check(42)).toEqual(['manifest.catalog_skills.package_uuid'])
  })

  it('checks publications.json → skills[] like publications[]', () => {
    writeFileSync(join(agentDir, 'publications.json'), JSON.stringify({
      publications: [],
      skills: [
        { platform_url: 'https://fixture.test', name: 'pdf-report', package_id: 'p', package_uuid: 'u', revision_number: 2, content_hash: 'h' },
        { platform_url: 'https://fixture.test', name: 'Bad_Name', package_id: '', package_uuid: 'u', revision_number: 0, content_hash: 'h' },
        'nope'
      ]
    }))
    const report = validateAgentFolder(agentDir, OPTIONS)
    expect(report.errors.map((f) => [f.code, f.message])).toEqual([
      ['publications.skills.required', '`skills[1].package_id` is required.'],
      ['publications.skills.name', '`skills[1].name` must be a skill folder name under skills/.'],
      ['publications.skills.revision_number', '`skills[1].revision_number` must be a whole number of 1 or more.'],
      ['publications.skills.item', '`skills[2]` must be an object.']
    ])
  })

  it('warns, never errs, about a publications.json that records only skills', () => {
    writeFileSync(join(agentDir, 'publications.json'), JSON.stringify({ skills: [] }))
    const report = validateAgentFolder(agentDir, OPTIONS)
    expect(report.errors).toEqual([])
    expect(codes(report.warnings)).toContain('publications.missing')
  })
})

describe('marketplace plugins and MCP servers (contract 1.17.0, kit.py validate parity)', () => {
  const PLUGIN = {
    entry_uuid: '7a1b2c3d-4e5f-4a6b-8c7d-9e0f1a2b3c4d',
    marketplace_uuid: '9b8c7d6e-5f4a-4b3c-8d2e-1f0a9b8c7d6e',
    marketplace_name: 'Team plugins',
    name: 'pdf-report',
    archive_sha256: 'a'.repeat(64)
  }

  it('reports a second plugin pin of the same entry or name, but not one named like a skill', () => {
    mkdirSync(join(agentDir, 'skills', 'pdf-report'), { recursive: true })
    writeFileSync(join(agentDir, 'skills', 'pdf-report', 'SKILL.md'), '---\nname: pdf-report\ndescription: Reports.\n---\n')
    patchManifest(agentDir, (m) => {
      m.marketplace_plugins = [
        PLUGIN,
        { ...PLUGIN, entry_uuid: PLUGIN.entry_uuid.toUpperCase(), name: 'ledger' },
        { ...PLUGIN, entry_uuid: '2f3e4d5c-6b7a-4980-a1b2-c3d4e5f6a7b8' },
        { ...PLUGIN, entry_uuid: '3a4b5c6d-7e8f-4a0b-9c1d-2e3f4a5b6c7d', name: 'cinna-tasks', disabled: { hooks: true, skills: [], extra: 1 } }
      ]
    })
    const report = validateAgentFolder(agentDir, OPTIONS)
    expect(codes(report.errors).sort()).toEqual([
      'manifest.marketplace_plugins.entry_uuid.duplicate',
      'manifest.marketplace_plugins.name.duplicate'
    ])
  })

  it('reports a plugin pin that is not an object, and a disabled entry of the wrong type', () => {
    const check = (pins: unknown): string[] =>
      codes(validateManifest({ ...readManifest(agentDir), marketplace_plugins: pins }, OPTIONS).errors)
    expect(check('nope')).toEqual(['manifest.marketplace_plugins.type'])
    const pin = { entry_uuid: '3c9a7e21-5b4d-4f60-8e12-7a9b0c1d2e3f', marketplace_uuid: '8d2f4a6b-1c3e-4a5b-9c7d-0e1f2a3b4c5d', marketplace_name: 'Official', name: 'writer', archive_sha256: 'a'.repeat(64) }
    expect(check([{ ...pin, repositories: { specs: 'https://github.com/a/b' } }])).toEqual([])
    for (const repositories of [[], 'x', { specs: 5 }, null]) expect(check([{ ...pin, repositories }])).toEqual(['manifest.marketplace_plugins.repositories'])
    expect(check([7])).toEqual(['manifest.marketplace_plugins.item'])
    expect(check([{ ...PLUGIN, disabled: null }])).toEqual([])
    expect(check([{ ...PLUGIN, disabled: { hooks: null } }])).toEqual(['manifest.marketplace_plugins.disabled.hooks'])
  })

  const server = (extra: Record<string, unknown>): Record<string, unknown> => ({
    name: 'docs',
    transport: 'stdio',
    command: 'npx',
    ...extra
  })
  const check = (servers: unknown): string[] =>
    codes(validateManifest({ ...readManifest(agentDir), mcp_servers: servers }, OPTIONS).errors).sort()

  it('reports a second server of the same name and an env name given twice', () => {
    expect(
      check([
        server({ env: [{ name: 'TOKEN' }, { name: 'TOKEN', secret: true }] }),
        server({ transport: 'http', command: null, url: 'https://x.test/mcp' }),
        server({ name: 'Docs' })
      ])
    ).toEqual(['manifest.mcp_servers.env.name.duplicate', 'manifest.mcp_servers.name.duplicate'])
  })

  it('treats null and an empty args as absent, and matches each transport to its own fields', () => {
    expect(check([server({ url: null, args: [], auth: null, ref: null })])).toEqual([])
    expect(check([server({ command: null })])).toEqual(['manifest.mcp_servers.command.missing'])
    expect(check([server({ command: '', args: [1] })])).toEqual(['manifest.mcp_servers.args.type', 'manifest.mcp_servers.command.type'])
    expect(check([server({ transport: 'sse', command: null, url: '' })])).toEqual(['manifest.mcp_servers.url.type'])
    expect(check([server({ transport: 'sse', command: null, args: ['x'], url: 'https://${HOST}/sse' })])).toEqual([
      'manifest.mcp_servers.args.wrong_transport'
    ])
    expect(check([{ name: 'docs', transport: 'websocket', url: 'https://x.test', command: 'npx' }])).toEqual([
      'manifest.mcp_servers.transport'
    ])
  })

  it('refuses an env value of any kind, even null, and a server or env item that is not an object', () => {
    expect(check([server({ env: [{ name: 'LEVEL', value: null }] })])).toEqual(['manifest.mcp_servers.env.value'])
    expect(check([server({ env: ['LEVEL'] })])).toEqual(['manifest.mcp_servers.env.item'])
    expect(check([server({ env: 'LEVEL' })])).toEqual(['manifest.mcp_servers.env.type'])
    expect(check(['docs'])).toEqual(['manifest.mcp_servers.item'])
    expect(check({ docs: {} })).toEqual(['manifest.mcp_servers.type'])
  })
})
