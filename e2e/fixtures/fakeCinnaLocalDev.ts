import { chmodSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { createServer, type Server } from 'node:http'
import type { AddressInfo } from 'node:net'
import { join } from 'node:path'
import { repoRoot } from '../playwright.config'
import { expect, type CinnaApp } from './app'

/**
 * A Cinna server and a cinna-cli that answer just enough for the local-development
 * reconciler to reach `ready` with no network and no toolchain download.
 *
 * What is real: the app's reconciler, its discovery fetch, its `/users/me` role
 * check, its setup-token mint with the profile's own bearer, the spawn of the
 * managed `cinna` with the real argv, the per-account folder naming, and the
 * workspace files `cinna account setup` leaves on disk. What is faked: the
 * server's answers, and the `cinna` binary itself (a `/bin/sh` script, below).
 *
 * The toolchain is pre-seeded the way a finished install looks (uv, Mutagen,
 * `bin/cinna`, and the `state.json` stamp), so `toolchain.ensure` takes its
 * cheap path and downloads nothing.
 */

export const FAKE_CLI_VERSION = '9.9.9'
/** Must be a Mutagen version the app has a digest table for. */
export const FAKE_MUTAGEN_VERSION = '0.18.1'

export interface FakeAccount {
  /** The token's `sub`, i.e. the backend user id that names the workspace folder. */
  id: string
  role: string
}

export interface FakeLocalDevServer {
  host: string
  /** `127.0.0.1:<port>` */
  hostPart: string
  server: Server
  /** `<METHOD> <path>` of every request, in order. */
  requests: string[]
}

/** An unsigned JWT-shaped access token; the app only reads its `sub`. */
export function fakeAccessToken(sub: string): string {
  const part = (value: object): string => Buffer.from(JSON.stringify(value)).toString('base64url')
  return `${part({ alg: 'none', typ: 'JWT' })}.${part({ sub })}.sig`
}

export async function fakeLocalDevServer(accounts: readonly FakeAccount[]): Promise<FakeLocalDevServer> {
  const requests: string[] = []
  let host = ''
  const server = createServer((req, res) => {
    const url = new URL(req.url ?? '/', 'http://localhost')
    requests.push(`${req.method} ${url.pathname}`)
    res.setHeader('content-type', 'application/json')
    const send = (value: unknown, status = 200): void => {
      res.statusCode = status
      res.end(JSON.stringify(value))
    }
    if (req.method === 'GET' && url.pathname === '/.well-known/cinna-desktop') {
      send({
        authorization_endpoint: `${host}/authorize`,
        token_endpoint: `${host}/token`,
        userinfo_endpoint: `${host}/userinfo`,
        local_dev: {
          setup_token_endpoint: '/api/v1/cli/account/setup-tokens',
          cinna_cli_version: FAKE_CLI_VERSION,
          mutagen_version: FAKE_MUTAGEN_VERSION
        }
      })
      return
    }
    const bearer = /^Bearer (.+)$/.exec(String(req.headers.authorization ?? ''))?.[1] ?? ''
    let sub = ''
    try {
      sub = (JSON.parse(Buffer.from(bearer.split('.')[1] ?? '', 'base64url').toString('utf8')) as { sub?: string }).sub ?? ''
    } catch {
      /* not one of ours */
    }
    const account = accounts.find((candidate) => candidate.id === sub)
    if (!account) {
      send({ detail: 'Not authenticated' }, 401)
      return
    }
    if (req.method === 'GET' && url.pathname === '/api/v1/users/me') {
      send({ id: account.id, email: `${account.id}@fake.test`, role: account.role, is_superuser: false })
      return
    }
    if (req.method === 'POST' && url.pathname === '/api/v1/cli/account/setup-tokens') {
      if (account.role !== 'agent-developer' && account.role !== 'admin') {
        send({ detail: 'Forbidden' }, 403)
        return
      }
      send({ setup_command: `${host}/cli-setup/account/${account.id}`, expires_at: new Date(Date.now() + 900_000).toISOString() })
      return
    }
    send({ detail: 'No fixture route for this request' }, 404)
  })
  await new Promise<void>((resolve, reject) => {
    server.once('error', reject)
    server.listen(0, '127.0.0.1', resolve)
  })
  const hostPart = `127.0.0.1:${(server.address() as AddressInfo).port}`
  host = `http://${hostPart}`
  return { host, hostPart, server, requests }
}

/**
 * Stands in for cinna-cli >= the version that reports `account.id`: `--version`,
 * the two `--help` probes the capability check reads, `account setup` (writes
 * `.cinna/account.json` naming the account from the setup URL's last segment),
 * and `account status` (reports that account back).
 */
const FAKE_CINNA = `#!/bin/sh
if [ "$1" = "--version" ]; then echo "cinna, version ${FAKE_CLI_VERSION}"; exit 0; fi
FX="$HOME/sync-fixture"
if [ "$1" = "sync" ] && [ "$2" = "sessions" ]; then
  printf '{"result":"ok","schema":1,"sessions":[%s]}\\n' "$(awk 'NR>1{printf ","} {printf "%s",$0}' "$FX/sessions.ndjson")"; exit 0
fi
if [ "$1" = "sync" ] && [ "$2" = "stop" ]; then
  id="$3"
  if grep -qx "$id" "$FX/stop-fail" 2>/dev/null; then
    printf '{"result":"error","code":"stop_failed","detail":"Mutagen could not pause the session %s"}\\n' "$id"; exit 1
  fi
  sed "/\\"identifier\\":\\"$id\\"/s/\\"state\\":\\"[a-z]*\\"/\\"state\\":\\"paused\\"/" "$FX/sessions.ndjson" > "$FX/sessions.tmp" && mv "$FX/sessions.tmp" "$FX/sessions.ndjson"
  printf '{"result":"ok","identifier":"%s","state":"paused"}\\n' "$id"; exit 0
fi
if [ "$1" = "account" ] && [ "$2" = "synced-agents" ]; then
  file="$FX/agents.ndjson"
  case " $* " in *" --sizes "*)
    file="$FX/agents-sized.ndjson"
    n=0; while [ -f "$FX/sizes-gate" ] && [ $n -lt 150 ]; do sleep 0.2; n=$((n+1)); done ;;
  esac
  printf '{"result":"ok","schema":1,"agents":[%s]}\\n' "$(awk 'NR>1{printf ","} {printf "%s",$0}' "$file")"; exit 0
fi
if [ "$1" = "agent" ] && [ "$2" = "free-space" ]; then
  printf '{"result":"ok","freed_bytes":12582912,"kept":[{"path":"notes.txt","reason":"only on this computer"}]}\\n'; exit 0
fi
if [ "$1" = "agent" ] && [ "$2" = "unsync" ]; then
  id="$3"
  if grep -qx "$id" "$FX/unsynced-id" 2>/dev/null; then
    printf '{"result":"error","code":"unsynced_changes","detail":"Unsynced changes","files":["src/a.py","src/b.py","notes/c.md","d.txt"],"file_count":4}\\n'; exit 1
  fi
  for f in agents agents-sized; do grep -v "\\"agent_id\\":\\"$id\\"" "$FX/$f.ndjson" > "$FX/$f.tmp"; mv "$FX/$f.tmp" "$FX/$f.ndjson"; done
  printf '{"result":"ok","agent_id":"%s","deleted":true,"kept":[]}\\n' "$id"; exit 0
fi
if [ "$1" = "account" ]; then
  case "$2" in
    --help)
      printf 'Commands:\\n  setup       Set up\\n  status      Status\\n  set-token   Refresh\\n'; exit 0 ;;
    setup)
      if [ "$3" = "--help" ]; then echo "Usage: cinna account setup [OPTIONS] COMMAND  --json  --no-input"; exit 0; fi
      cmd="$3"; dir=""; shift 3
      while [ $# -gt 0 ]; do if [ "$1" = "--dir" ]; then dir="$2"; fi; shift; done
      id="\${cmd##*/}"
      mkdir -p "$dir/.cinna" || exit 1
      printf '{"account_id":"%s","account_token":"fake-account-token","platform_url":"http://fake.invalid"}\\n' "$id" > "$dir/.cinna/account.json"
      echo '{"step":1,"total":1,"status":"start","message":"Creating the workspace"}'
      echo '{"result":"ok"}'
      exit 0 ;;
    status)
      id=$(sed -n 's/.*"account_id":"\\([^"]*\\)".*/\\1/p' .cinna/account.json 2>/dev/null)
      if [ -z "$id" ]; then echo '{"result":"error","code":"no_workspace","detail":"No workspace here"}'; exit 1; fi
      printf '{"result":"ok","workspace":"%s","token":"valid","account":{"id":"%s","email":"%s@fake.test"}}\\n' "$PWD" "$id" "$id"
      exit 0 ;;
  esac
fi
echo "fake cinna: unsupported: $*" >&2
exit 1
`

function pinnedUvVersion(): string {
  const source = readFileSync(join(repoRoot, 'src/main/localdev/toolchain.ts'), 'utf8')
  const match = /PINNED_UV_VERSION\s*=\s*'([^']+)'/.exec(source)
  if (!match) throw new Error('PINNED_UV_VERSION not found in toolchain.ts')
  return match[1]
}

/** Lay a finished-looking toolchain into the sandbox's `<userData>/localdev` before the app reads it. */
export function seedFakeToolchain(userData: string): void {
  const root = join(userData, 'localdev')
  mkdirSync(join(root, `uv-${pinnedUvVersion()}`), { recursive: true })
  writeFileSync(join(root, `uv-${pinnedUvVersion()}`, 'uv'), '#!/bin/sh\nexit 0\n')
  chmodSync(join(root, `uv-${pinnedUvVersion()}`, 'uv'), 0o755)
  mkdirSync(join(root, `mutagen-${FAKE_MUTAGEN_VERSION}`), { recursive: true })
  writeFileSync(join(root, `mutagen-${FAKE_MUTAGEN_VERSION}`, 'mutagen'), '#!/bin/sh\nexit 0\n')
  chmodSync(join(root, `mutagen-${FAKE_MUTAGEN_VERSION}`, 'mutagen'), 0o755)
  mkdirSync(join(root, 'bin'), { recursive: true })
  writeFileSync(join(root, 'bin', 'cinna'), FAKE_CINNA)
  chmodSync(join(root, 'bin', 'cinna'), 0o755)
  writeFileSync(join(root, 'state.json'), JSON.stringify({ cinnaCliVersion: FAKE_CLI_VERSION }))
}

/**
 * Register a local profile and turn it into a Cinna account on `host` with a
 * token whose `sub` is `accountId`, written straight into the sandbox database
 * (a real sign-in is a browser round trip). The profile is not logged in.
 */
export async function addCinnaProfile(
  cinna: CinnaApp,
  host: string,
  accountId: string,
  name: string
): Promise<string> {
  const created = await cinna.page.evaluate(
    (n) => window.api.auth.register({ accountType: 'local', username: `${n.toLowerCase()}@fake.test`, displayName: n }),
    name
  )
  expect(created.success, JSON.stringify(created)).toBe(true)
  const userId = created.user!.id
  await cinna.electronApp.evaluate(
    async ({ app, safeStorage }, input) => {
      if (app.getPath('userData') !== input.userData) throw new Error('Not the isolated test profile')
      const requireFromApp = process.getBuiltinModule('node:module').createRequire(`${app.getAppPath()}/package.json`)
      const Database = requireFromApp('better-sqlite3') as typeof import('better-sqlite3')
      const db = new Database(`${input.userData}/cinna.db`)
      try {
        const access = await safeStorage.encryptStringAsync(input.token)
        const refresh = await safeStorage.encryptStringAsync('fake-refresh-token')
        db.prepare(`UPDATE users SET type = 'cinna_user', cinna_server_url = ?, cinna_hosting_type = 'self_hosted',
          cinna_access_token_enc = ?, cinna_refresh_token_enc = ?, cinna_token_expires_at = ?
          WHERE id = ?`).run(input.host, access, refresh, Date.now() + 3_600_000, input.userId)
      } finally {
        db.close()
      }
    },
    { host, token: fakeAccessToken(accountId), userId, userData: cinna.sandbox.userData }
  )
  return userId
}
