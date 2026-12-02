import { runtimeHost } from '../host/runtimeHost'
/**
 * Finding an `opencode` binary to run folder agents with.
 *
 * Three sources, in this order:
 *
 * 1. **A path the user configured** in Settings → Local Agents. An explicit
 *    override always wins; no version pin is applied to it, because the whole
 *    point is "run the one I told you to" — only a major line Cinna no longer
 *    speaks to (an OpenCode older than 2) is refused, with a sentence
 *    ({@link RuntimeBinarySpec.usableVersion}).
 * 2. **A user-installed `opencode` on the login-shell PATH.** Preferred over
 *    downloading, because a developer who already has one keeps their own
 *    install, their own auth and their own update cadence — and because the
 *    download is ~90 MB the app then owns forever. A 1.x copy is skipped. The
 *    lookup is Phase 4's {@link which}; there is deliberately no second PATH
 *    walker in this repo.
 * 3. **The pinned version this app downloads** into
 *    `runtimeHost.getPath('userData')/engine/`, verified against a SHA-256 recorded in
 *    {@link ENGINE_ASSETS} before anything is unpacked.
 *
 * TODO(packaging): shipping per-platform `opencode` binaries inside the app as
 * `extraResources` is deliberately deferred to a later packaging task. It needs
 * three things this phase does not: an `extraResources` block in
 * `electron-builder.yml` (there is none today — see seam 14 of
 * `plans/local-agents.md`), proof that a Bun single-file executable launches
 * from a signed and notarised macOS bundle, and a fourth branch here that
 * prefers `runtimeHost.resourcesPath` over the download. Until then a bundled copy
 * would be a large untested asset in every installer, so the download path is
 * the shipping one and this note is the record of why.
 *
 * ## What "verify the download" means, and what it does not
 *
 * The digests below were computed by downloading each asset from the pinned
 * release and hashing it. They pin *these exact bytes*: a release re-tagged
 * under the same version, a compromised CDN edge, or a truncated transfer all
 * fail the check and nothing is unpacked. They are **not** a signature — they
 * establish that what arrives is what was pinned, not that what was pinned is
 * trustworthy. Bumping the version means recomputing all six.
 *
 * The staging, verifying and atomic publishing itself now lives in
 * `../managed/managedAsset.ts`, because the local-dev toolchain installs uv and
 * Mutagen the same way and a second copy of that logic is a second place for
 * the "nothing partial is ever published" invariant to be got wrong. This
 * module keeps what is genuinely about *the engine*: the pin table, the three
 * sources and their precedence, and the `--version` probe. The guarantee is
 * unchanged — the presence of `<engine>/opencode-<version>/opencode` *is* the
 * proof that its bytes were checked.
 */

import { spawn } from 'node:child_process'
import { access, chmod, constants as fsConstants, readdir, realpath, rename, rm, stat } from 'node:fs/promises'
import type { Dirent } from 'node:fs'
import { basename, dirname, join } from 'node:path'
import { appSettingsRepo } from '../db/appSettings'
import { createLogger } from '../logger/logger'
import {
  downloadToFile,
  extractArchive,
  findNamedFile,
  installPinnedAsset,
  isFile,
  ManagedAssetError,
  markUsed,
  sha256File,
  sweepSuperseded,
  type DownloadProgress,
  type ManagedAssetErrorCode,
  type PinnedAsset,
  withVerifiedFile
} from '../managed/managedAsset'
import { which } from '../shell/env'
import { opencodeMajorVersion, PINNED_ENGINE_VERSION, type EngineBinarySource } from '../../shared/engine'
import { RUNTIME_PINS, type RuntimePinCompanion } from '../../shared/runtimePins'
import { stripAnsi } from '../../shared/userCommands'
import { compareVersionStrings } from '../../shared/kit/contractVersion'

const logger = createLogger('engine-binary')

const EXE = process.platform === 'win32' ? '.exe' : ''

/**
 * Everything that differs between the runtimes this module installs.
 *
 * The three sources, the staging, the digest check and the single-flight are
 * the same for every tool; what differs is a name, a URL, whether the user's
 * PATH counts, and the sentences a user reads when it fails. Those live here so
 * a second runtime is a second *spec*, not a second resolver — the invariant
 * worth having exactly one copy of is "nothing unverified is ever published".
 */
export interface RuntimeBinarySpec {
  /** Install directory prefix and single-flight key: `<root>/<tool>-<version>/`. */
  tool: string
  /** Log label, and the noun in {@link installPinnedAsset}'s own messages. */
  label: string
  /** The executable's name once installed. */
  binaryName: string
  /**
   * Whether a copy on the login-shell PATH is used before downloading.
   *
   * True for OpenCode: a developer's own install is a fine engine. False for
   * Codex, where the version under test has to be the version that runs — the
   * user's PATH copy stays what "Open in…" launches and nothing else.
   */
  searchPath: boolean
  /**
   * Whether a copy on the login-shell PATH that reports **exactly the pinned
   * version** is used instead of downloading (source `path-pinned`).
   *
   * Not {@link searchPath}, which takes any runnable version. This one passes
   * the same {@link acceptsVersion} gate a managed install passes, so the
   * version under test is still the version that runs — it only saves an
   * up-to-date user a ~90 MB (Codex) or ~215 MB (Claude) download. Any other
   * version on PATH is ignored, exactly as before.
   */
  reusePinnedPath?: boolean
  url(version: string, asset: EngineAsset): string
  /**
   * The installed binary's `--version` output must satisfy this, or the install
   * is discarded before it is published. Absent means "any runnable version".
   */
  acceptsVersion?(probed: string | null, version: string): boolean
  /**
   * Whether a **configured or PATH** copy that answered `--version` with
   * `probed` is a version Cinna can drive at all. Not {@link acceptsVersion}:
   * any version passes except a line the app no longer speaks to. A configured
   * path that fails is refused with `messages.configuredUnsupported`; a PATH
   * copy that fails is skipped, as a PATH copy that will not run is. Absent
   * means every version is usable.
   */
  usableVersion?(probed: string): boolean
  /**
   * The binary is never asked for its version: Antigravity's `--version` prints
   * absl build info rather than a version line and takes seconds on a ~280 MB
   * par, and the pinned digest already proves the bytes. Its managed
   * install then reports the pinned version (the digest is the proof), a
   * configured path reports `null` and counts as runnable when it is an
   * executable file, and a null version is not read as "did not run".
   */
  versionless?: boolean
  /**
   * The sentences a user reads when a source fails. The three a Path field can
   * fix are said per {@link FailureSurface}: under the field itself a redirect
   * to Local Development would point at the tab the user is already on.
   */
  messages: {
    unsupportedPlatform(key: string, surface: FailureSurface): string
    configuredMissing(surface: FailureSurface): string
    configuredUnusable(surface: FailureSurface): string
    /** A configured path that runs but fails {@link RuntimeBinarySpec.usableVersion}. */
    configuredUnsupported?(surface: FailureSurface): string
    archiveMissingBinary: string
    versionMismatch(version: string): string
  }
}

/**
 * Where a failure sentence is read. `pathField` is the runtime's own Path field
 * in Settings → Local Development; `elsewhere` is every other surface (a chat
 * error, the Runs-with panel, the Runtime settings row), which needs telling
 * where the fix is.
 */
export type FailureSurface = 'elsewhere' | 'pathField'

/** The remedy that ends a configured-path failure, on each surface. */
const pathRemedy = (surface: FailureSurface): string =>
  surface === 'pathField' ? 'fix or clear it' : 'fix it in Local Development'

/** Where to set a path, said only where the user is not already looking at it. */
const pathWhere = (surface: FailureSurface): string =>
  surface === 'pathField' ? '' : ' in Settings → Local Development'

export const OPENCODE_SPEC: RuntimeBinarySpec = {
  tool: 'opencode',
  label: 'engine',
  binaryName: `opencode${EXE}`,
  searchPath: true,
  url: (_version, asset) => {
    if (!asset.url) throw new EngineBinaryError('unsupported_platform', 'The OpenCode pin has no download URL for this platform.')
    return asset.url
  },
  acceptsVersion: (probed, version) => probed === `opencode v${version}`,
  // Cinna drives OpenCode 2 only (Code Mode, elicitation, the session MCP
  // timing). A line that names no major is let through: it ran, and the user
  // chose it.
  usableVersion: (probed) => (opencodeMajorVersion(probed) ?? 2) >= 2,
  messages: {
    // Remedy first, and short: this is the longest of the three and measured
    // 1039px problem-first, which clips at every window width.
    unsupportedPlatform: (key, surface) =>
      surface === 'pathField'
        ? `Install opencode yourself, or set its path: Cinna has no verified build for ${key}.`
        : `Install opencode yourself, or set the engine path in Settings: Cinna has no verified build for ${key}.`,
    // The Codex and Claude form: short enough for the Runs-with panel's
    // reserved line (414px at the 800px minimum) with the remedy still in it.
    configuredMissing: (surface) => `OpenCode path is not a file — ${pathRemedy(surface)}.`,
    configuredUnusable: (surface) => `OpenCode path will not run — ${pathRemedy(surface)}.`,
    configuredUnsupported: (surface) =>
      // By the line Cinna needs, not the one found: `usableVersion` refuses a
      // 0.x build as well as 1.x.
      `OpenCode path is older than OpenCode 2 — ${surface === 'pathField' ? 'update or clear it' : 'update it or clear it in Local Development'}.`,
    archiveMissingBinary: 'The downloaded engine archive did not contain an opencode executable.',
    versionMismatch: (version) => `The downloaded engine was not opencode ${version}, so it was discarded.`
  }
}

export const CODEX_SPEC: RuntimeBinarySpec = {
  tool: 'codex',
  label: 'Codex',
  binaryName: `codex${EXE}`,
  searchPath: false,
  reusePinnedPath: true,
  url: (_version, asset) => {
    // Codex rows always carry their URL; a row without one is a manifest bug,
    // and guessing a URL for bytes whose digest is pinned helps nobody.
    if (!asset.url) throw new EngineBinaryError('unsupported_platform', 'The Codex pin has no download URL for this platform.')
    return asset.url
  },
  acceptsVersion: (probed, version) => probed === `codex-cli ${version}`,
  messages: {
    unsupportedPlatform: (key, surface) =>
      `Set a Codex path${pathWhere(surface)}: Cinna has no verified Codex build for ${key}.`,
    configuredMissing: (surface) => `Codex path is not a file — ${pathRemedy(surface)}.`,
    configuredUnusable: (surface) => `Codex path will not run — ${pathRemedy(surface)}.`,
    archiveMissingBinary: 'The downloaded Codex archive did not contain a codex executable.',
    versionMismatch: (version) => `The downloaded Codex was not version ${version}, so it was discarded. Try again.`
  }
}

export const CLAUDE_SPEC: RuntimeBinarySpec = {
  tool: 'claude',
  label: 'Claude Code',
  binaryName: `claude${EXE}`,
  searchPath: false,
  reusePinnedPath: true,
  url: (_version, asset) => {
    if (!asset.url) throw new EngineBinaryError('unsupported_platform', 'The Claude Code pin has no download URL for this platform.')
    return asset.url
  },
  acceptsVersion: (probed, version) => probed === `${version} (Claude Code)`,
  messages: {
    unsupportedPlatform: (key, surface) =>
      `Set a Claude path${pathWhere(surface)}: Cinna has no verified Claude Code build for ${key}.`,
    configuredMissing: (surface) => `Claude path is not a file — ${pathRemedy(surface)}.`,
    configuredUnusable: (surface) => `Claude path will not run — ${pathRemedy(surface)}.`,
    archiveMissingBinary: 'The Claude Code download did not contain a claude executable.',
    versionMismatch: (version) => `The downloaded Claude Code was not version ${version}, so it was discarded. Try again.`
  }
}

/**
 * Google Antigravity's ACP server. Installed under its own name,
 * `agy_acp_server.par`, with `localharness_external` from the same zip beside
 * it (the row's `siblings`). Never on PATH: it is not a CLI anyone installs.
 */
export const ANTIGRAVITY_SPEC: RuntimeBinarySpec = {
  tool: 'antigravity',
  label: 'Antigravity',
  binaryName: 'agy_acp_server.par',
  searchPath: false,
  versionless: true,
  url: (_version, asset) => {
    if (!asset.url) throw new EngineBinaryError('unsupported_platform', 'The Antigravity pin has no download URL for this platform.')
    return asset.url
  },
  messages: {
    unsupportedPlatform: (key, surface) =>
      `Set an Antigravity path${pathWhere(surface)}: Cinna has no verified Antigravity build for ${key}.`,
    configuredMissing: (surface) => `Antigravity path is not a file — ${pathRemedy(surface)}.`,
    configuredUnusable: (surface) => `Antigravity path will not run — ${pathRemedy(surface)}.`,
    archiveMissingBinary: 'The downloaded Antigravity archive did not contain agy_acp_server.par.',
    // Never said: a versionless spec has no version gate.
    versionMismatch: (version) => `The downloaded Antigravity was not version ${version}, so it was discarded. Try again.`
  }
}

/** Ceiling on the `--version` probe. A wedged binary must not wedge a start. */
const VERSION_TIMEOUT_MS = 10_000

/**
 * Re-exported so existing callers (and the tests) keep one import site for the
 * engine's download machinery, even though it is generic now.
 */
export { downloadToFile, extractArchive, sha256File }

/**
 * The engine's name for {@link PinnedAsset}; kept so callers read naturally.
 *
 * Widened with the two optional fields a pin-manifest row may carry: an
 * explicit download `url`, and the `executable` name inside the archive when it
 * is not the name the binary is installed under (Codex ships
 * `codex-<target triple>`).
 */
export type EngineAsset = PinnedAsset & {
  url?: string
  executable?: string
  format?: 'archive' | 'executable'
  size?: number
  /** Files installed beside the binary; see {@link installCompanions}. */
  companions?: readonly RuntimePinCompanion[]
  /** Files the same archive puts beside the binary; see {@link managedInstallComplete}. */
  siblings?: readonly string[]
}

/**
 * The pinned release assets, keyed `${process.platform}-${process.arch}`.
 *
 * Only the platforms listed here can be auto-installed. A platform that is
 * absent is not a crash — {@link resolveEngineBinary} says plainly that the
 * user has to install `opencode` themselves, which is a supportable answer.
 * Inventing a digest for a platform nobody verified would not be.
 *
 * Linux uses the glibc builds. A musl-only distribution (Alpine) is the known
 * gap: npm has `-musl` variants, but detecting libc reliably from Node
 * is its own small project, and Alpine is not a target this desktop app builds
 * for today. Such a user installs `opencode` themselves and source 2 finds it.
 */
export const ENGINE_ASSETS: Readonly<Record<string, EngineAsset>> = RUNTIME_PINS.opencode.assets

/**
 * The pinned Codex CLI assets, from the same manifest. POSIX only — see
 * `shared/runtimePins.ts` for why the Windows release is not listed.
 */
export const CODEX_ASSETS: Readonly<Record<string, EngineAsset>> = RUNTIME_PINS.codex.assets

export interface ResolvedEngineBinary {
  path: string
  source: EngineBinarySource
  /** `opencode --version`, or null when the probe failed but the file runs. */
  version: string | null
  /**
   * `path-pinned` only: the identity of the file that passed the version gate
   * (real path, size, mtime). A PATH copy is the user's and updates itself —
   * `~/.local/bin/claude` is a symlink its updater retargets — so a remembered
   * answer is only good while this still matches; see {@link binaryFingerprint}.
   */
  fingerprint?: string
}

/**
 * The identity of the file behind `path`, or null when it cannot be read.
 * Cheap (two syscalls, no spawn), which is what lets the binary service ask it
 * once per turn where re-running `--version` would cost a process each time.
 */
export async function binaryFingerprint(path: string): Promise<string | null> {
  try {
    const real = await realpath(path)
    const info = await stat(real)
    return `${real}:${info.size}:${info.mtimeMs}`
  } catch {
    return null
  }
}

/**
 * Everything this module touches that a test wants to replace.
 *
 * Injected rather than module-mocked because the interesting cases here are
 * *failures* — a digest that does not match, an extraction that produces no
 * binary, a download that dies half way — and each of those has to be
 * reproducible without a network.
 */
export interface BinaryResolverDeps {
  /** Explicit path from Settings, or null/empty for "resolve one for me". */
  configuredPath: () => string | null
  /** Phase 4's login-shell PATH lookup. */
  which: (bin: string) => Promise<string | null>
  /** `<userData>/engine`. */
  engineRoot: () => string
  /**
   * Stream a URL to a file. Must not create the file unless bytes arrive.
   *
   * The third parameter is what {@link installPinnedAsset} has always passed;
   * it was simply not declared here while nothing in this module had anywhere
   * to put a byte count. Local development's pre-fetch row does.
   *
   * The fourth is the pin row's recorded `size`, when it has one: the download's
   * size ceiling, its progress denominator when the server declares no length,
   * and what its time ceiling is scaled from.
   */
  download: (url: string, dest: string, onProgress?: DownloadProgress, expectedBytes?: number) => Promise<void>
  /** Unpack `archive` into the (already created) directory `dest`. */
  extract: (archive: string, dest: string) => Promise<void>
  /** `<binary> --version`, or null when it will not run. */
  probeVersion: (path: string) => Promise<string | null>
  /** Key into {@link assets}. Injected so a test can ask for any platform. */
  platformKey: () => string
  /**
   * The pin table. Injected rather than read from the module constant so a test
   * can pin a digest it computed itself — the failure that matters here is a
   * *mismatch*, and a test that cannot produce one is not testing verification.
   */
  assets: Readonly<Record<string, EngineAsset>>
  version: string
  /**
   * Which runtime this is. Optional, and OpenCode when absent, so the engine's
   * existing callers and tests are unchanged by the generalisation.
   */
  spec?: RuntimeBinarySpec
}

/**
 * Failure codes on top of {@link ManagedAssetErrorCode}: two about the path a
 * user typed into Settings rather than about a download, and one for a verified
 * archive whose binary then reported a version other than the pin.
 */
export type EngineBinaryErrorCode =
  | ManagedAssetErrorCode
  | 'configured_missing'
  | 'configured_unusable'
  | 'configured_unsupported'
  | 'version_mismatch'

/**
 * Errors this module raises itself.
 *
 * The install path now throws {@link ManagedAssetError} directly — same `code`
 * strings, same messages, and `instanceof ManagedAssetError` catches both — so
 * anything branching on `err.code` is unaffected by the extraction.
 */
export class EngineBinaryError extends ManagedAssetError<EngineBinaryErrorCode> {
  /**
   * The same failure as said under the runtime's own Path field, when it has a
   * wording of its own there (see {@link FailureSurface}). `message` is the
   * wording for every other surface.
   */
  readonly pathFieldMessage?: string

  constructor(code: EngineBinaryErrorCode, message: string, pathFieldMessage?: string) {
    super(code, message)
    if (pathFieldMessage !== undefined) this.pathFieldMessage = pathFieldMessage
  }

  /** One failure, both wordings, from one message function. */
  static said(code: EngineBinaryErrorCode, say: (surface: FailureSurface) => string): EngineBinaryError {
    return new EngineBinaryError(code, say('elsewhere'), say('pathField'))
  }
}

/**
 * Install the pinned engine into `<engineRoot>/opencode-<version>/`, if it is
 * not already there.
 *
 * Concurrency and crash safety belong to {@link installPinnedAsset}: work
 * happens under a per-attempt staging directory and a single `rename`
 * publishes it, so a crash leaves junk no code path treats as an install and a
 * lost race keeps the winner. What is decided *here* is the engine's own part
 * — which asset this platform gets, where it is published, and how the binary
 * is found inside whatever shape the archive turned out to have.
 */
/**
 * The engine install currently running, so two callers share one download.
 *
 * There are genuinely two now: local development pre-fetches the binary, and
 * the engine resolves it again when a turn starts. Those overlap in the obvious
 * case — a user who sends a message while first-run setup is still going — and
 * again when a failed reconcile is retried while its engine download is still
 * in flight. {@link installPinnedAsset} makes a second download *safe* (the
 * loser's rename fails and the winner's tree is kept), but safe is not the
 * point: the pre-fetch exists to spend the bandwidth once, and spending it
 * twice at the moment the user is waiting is the whole failure.
 *
 * The entry is dropped when it settles rather than memoised, for the same
 * reason the toolchain drops its own: a remembered "already installed" would
 * make the app confidently wrong about a directory the user has since deleted.
 */
const installsInFlight = new Map<string, Promise<ResolvedEngineBinary>>()

/**
 * Where the running install reports its bytes. The most recent caller to ask
 * for progress wins, because a caller that *joins* an install did not create
 * the closure that is running — and a row stuck at 0% for a download that is
 * visibly happening is worse than no row. Same reasoning as the toolchain's
 * reporter slot.
 *
 * Keyed by tool, like the single-flight above: an OpenCode install and a Codex
 * install are different downloads and must neither join nor report for each
 * other.
 */
const installReports = new Map<string, DownloadProgress>()

function installPinned(
  deps: BinaryResolverDeps,
  onDownloadProgress?: DownloadProgress
): Promise<ResolvedEngineBinary> {
  const tool = (deps.spec ?? OPENCODE_SPEC).tool
  if (onDownloadProgress) installReports.set(tool, onDownloadProgress)
  const running = installsInFlight.get(tool)
  if (running) return running
  const run = runInstall(deps).finally(() => {
    if (installsInFlight.get(tool) === run) {
      installsInFlight.delete(tool)
      installReports.delete(tool)
    }
  })
  installsInFlight.set(tool, run)
  return run
}

/** `<root>/<tool>-<version>/<binary>` — where a managed install is, or will be. */
export function managedBinaryPath(deps: Pick<BinaryResolverDeps, 'engineRoot' | 'version' | 'spec'>): string {
  const spec = deps.spec ?? OPENCODE_SPEC
  return join(deps.engineRoot(), `${spec.tool}-${deps.version}`, spec.binaryName)
}

/**
 * The newest managed copy of `spec.tool` on disk under `root`, any version —
 * `<root>/<tool>-<version>/<binary>`, an executable file — or null.
 *
 * For a question the **login** answers, not the binary: after an app update
 * moved the pin, the new version is not downloaded until a turn needs it, and
 * `sweepSuperseded` keeps the previous one for a week. A login probe may ask
 * that copy, since the login follows HOME. Never downloads; never a PATH copy;
 * never a turn's binary. Directories as `sweepSuperseded` reads them
 * (`<tool>-<digit>…`), newest version first.
 */
export async function newestManagedBinary(root: string, spec: Pick<RuntimeBinarySpec, 'tool' | 'binaryName'>): Promise<string | null> {
  const entries: Dirent[] = await readdir(root, { withFileTypes: true }).catch((): Dirent[] => [])
  const prefix = `${spec.tool}-`
  const versions = entries
    .filter((entry) => entry.isDirectory() && entry.name.startsWith(prefix) && /^\d/.test(entry.name.slice(prefix.length)))
    .map((entry) => entry.name.slice(prefix.length))
    .sort((a, b) => compareVersionStrings(b, a))
  for (const version of versions) {
    const path = join(root, `${prefix}${version}`, spec.binaryName)
    if ((await isFile(path)) && (await isExecutable(path))) return path
  }
  return null
}

/**
 * Whether the managed install at `<root>/<tool>-<version>/` is whole: the
 * binary, and every sibling file its archive row names beside it. A directory
 * holding the binary without a sibling — published half-way, or pruned since —
 * is **not** installed, and {@link runInstall} replaces it.
 */
export async function managedInstallComplete(
  deps: Pick<BinaryResolverDeps, 'engineRoot' | 'version' | 'spec' | 'assets' | 'platformKey'>
): Promise<boolean> {
  const binary = managedBinaryPath(deps)
  if (!(await isFile(binary))) return false
  for (const sibling of deps.assets[deps.platformKey()]?.siblings ?? []) {
    if (!(await isFile(join(dirname(binary), sibling)))) return false
  }
  return true
}

/**
 * Re-exported: it lives beside `sweepSuperseded` in `managedAsset.ts` so the
 * managed git (`../shell/managedGit.ts`) can stamp its tree without importing
 * this module, which imports the shell layer.
 */
export { markUsed }

/**
 * Put each of `asset`'s companions that `dir` lacks into `dir`, under its
 * `installAs` name; returns the names it placed.
 *
 * Every companion is its own pinned archive, downloaded into its own
 * `.staging-*` under `root` and digest-checked there; only the verified file
 * is renamed into `dir`, one atomic rename per file, and its archive never
 * leaves staging. A file that is already there — a concurrent repair got there
 * first — is kept: it passed the same check.
 *
 * Called twice, with one meaning: on a fresh install `dir` is the staged
 * directory, before the publishing rename, so a published install always has
 * every file; on an install that is already published it is the repair of one
 * made before the companion existed (Codex 0.155.0 installs that hold only
 * `codex`). A mismatch throws `checksum_mismatch` in the asset's own words, and
 * — on a fresh install — publishes nothing.
 */
async function installCompanions(
  deps: BinaryResolverDeps,
  spec: RuntimeBinarySpec,
  asset: EngineAsset,
  root: string,
  dir: string,
  /**
   * Bytes already reported to the install's progress slot before the first
   * companion — the main asset's size on a fresh install, 0 on a repair — or
   * null to report nothing (a main asset of unknown size). Companion bytes are
   * reported on from there, against `base` plus the missing companions' sizes,
   * so one bar runs 0→100% across every download.
   */
  base: number | null
): Promise<string[]> {
  const placed: string[] = []
  const missing: RuntimePinCompanion[] = []
  for (const companion of asset.companions ?? []) {
    if (!(await isFile(join(dir, companion.installAs)))) missing.push(companion)
  }
  const total = base === null ? null : missing.reduce((sum, companion) => sum + companion.size, base)
  let done = base ?? 0
  for (const companion of missing) {
    const target = join(dir, companion.installAs)
    if (await isFile(target)) {
      done += companion.size
      continue
    }
    const offset = done
    const onProgress: DownloadProgress | undefined =
      total === null ? undefined : (received) => installReports.get(spec.tool)?.(offset + received, total)
    const moved = await withVerifiedFile(
      {
        root,
        label: spec.label,
        archiveName: companion.file,
        url: companion.url,
        sha256: companion.sha256,
        name: companion.executable,
        download: (url, dest) => deps.download(url, dest, onProgress, companion.size),
        extract: deps.extract,
        notFoundMessage: `The downloaded ${spec.label} archive did not contain ${companion.executable}.`
      },
      async (file) => {
        if (await isFile(target)) return false
        await rename(file, target)
        return true
      }
    )
    if (moved) placed.push(companion.installAs)
    done += companion.size
  }
  return placed
}

async function runInstall(deps: BinaryResolverDeps): Promise<ResolvedEngineBinary> {
  const spec = deps.spec ?? OPENCODE_SPEC
  const key = deps.platformKey()
  const asset = deps.assets[key]
  if (!asset) {
    throw EngineBinaryError.said('unsupported_platform', (surface) => spec.messages.unsupportedPlatform(key, surface))
  }

  const root = deps.engineRoot()
  const installed = managedBinaryPath(deps)
  const installDir = dirname(installed)
  /** Set by `locate` when the version gate is what rejected the archive. */
  let rejectedVersion = false
  let didInstall = false
  /**
   * What the progress bar counts to on a fresh install: the main asset and
   * every companion, when the pin row records the main asset's size. Null keeps
   * the download's own total (the server's length, or nothing).
   */
  const combinedBytes = pinnedAssetBytes(deps)
  const siblings = asset.siblings ?? []

  // A published directory that lacks a sibling is not an install, but the
  // publishing rename cannot replace a non-empty directory: clear it first.
  // Only when the binary is there — otherwise there is nothing published.
  if (siblings.length > 0 && (await isFile(installed)) && !(await managedInstallComplete(deps))) {
    logger.warn('a managed runtime is missing a file beside its binary; installing it again', { tool: spec.tool })
    await rm(installDir, { recursive: true, force: true })
  }

  try {
    ;({ installed: didInstall } = await installPinnedAsset({
      root,
      installDir,
      label: spec.label,
      archiveName: asset.file,
      url: spec.url(deps.version, asset),
      sha256: asset.sha256,
      // The published directory is whichever one holds the binary, so
      // `<root>/<tool>-<version>/<binary>` is the path no matter how the
      // archive nested it — which keeps "is it installed" one `stat`, not a walk.
      locate: async (dir) => {
        const found = await findNamedFile(dir, asset.executable ?? spec.binaryName)
        if (!found) return null
        // An archive may name its executable after its target triple. It is
        // renamed *inside staging*, so what gets published has one name on
        // every platform and the install path never depends on the asset row.
        const target = join(dirname(found), spec.binaryName)
        if (found !== target) await rename(found, target)
        if (spec.acceptsVersion) {
          // Probed before the publishing rename: the digest proves these are
          // the pinned bytes, and this proves the pinned bytes are the version
          // the manifest says they are. A wrong answer publishes nothing.
          if (process.platform !== 'win32') await chmod(target, 0o755)
          const probed = await deps.probeVersion(target)
          if (!spec.acceptsVersion(probed, deps.version)) {
            // What it answered (null: no line, non-zero exit or timeout) is
            // the only clue to why the pinned bytes were refused.
            logger.warn('downloaded runtime failed its version check', { tool: spec.tool, expected: deps.version, probed })
            rejectedVersion = true
            return null
          }
        }
        // The archive's own other files must be in the directory that is
        // published; an archive without one publishes nothing.
        for (const sibling of siblings) {
          const path = join(dirname(target), sibling)
          if (!(await isFile(path))) {
            throw new EngineBinaryError('extract_failed', `The downloaded ${spec.label} archive did not contain ${sibling}.`)
          }
          // Not every unzip keeps the mode bits (Python's `zipfile` drops them).
          if (process.platform !== 'win32') await chmod(path, 0o755)
        }
        // Inside staging, before the publishing rename: the directory that
        // appears at `installDir` already holds every companion.
        await installCompanions(deps, spec, asset, root, dirname(target), asset.size ?? null)
        return target
      },
      isInstalled: () => managedInstallComplete(deps),
      onDownloadProgress: (received, total) => installReports.get(spec.tool)?.(received, combinedBytes ?? total),
      // The asset's recorded size is its ceiling: exact for a pinned file, and
      // what lets a ~215 MB executable past a guard sized for archives.
      download: (url, dest, onProgress) => deps.download(url, dest, onProgress, asset.size),
      // An `executable` asset is the binary itself, not an archive. The
      // verified file is moved into the unpack directory under the tool's name,
      // and everything after it — locate, the version gate, the publishing
      // rename — is unchanged.
      extract: asset.format === 'executable'
        ? (archive, dest) => rename(archive, join(dest, spec.binaryName))
        : deps.extract,
      notFoundMessage: spec.messages.archiveMissingBinary
    }))
    if (didInstall) logger.info('runtime installed', { tool: spec.tool, version: deps.version, platform: key })
  } catch (err) {
    if (rejectedVersion) {
      throw new EngineBinaryError('version_mismatch', spec.messages.versionMismatch(deps.version))
    }
    throw err
  }

  // An install published before its companions were pinned has the binary and
  // nothing beside it. `installPinnedAsset` skips it as installed, so it is
  // completed here — without downloading the main asset again. After a fresh
  // install this is one `stat` per companion.
  //
  // A repair that fails is logged and skipped, never thrown: the binary is
  // there and runs, only without what the companion adds (for Codex, Code
  // Mode) — which is how it ran before the companion was pinned. The next
  // resolve tries again.
  if (!didInstall) {
    try {
      const repaired = await installCompanions(deps, spec, asset, root, installDir, 0)
      if (repaired.length > 0) {
        logger.info('repaired a managed runtime', { tool: spec.tool, version: deps.version, companions: repaired })
      }
    } catch (error) {
      logger.warn('could not repair a managed runtime', {
        tool: spec.tool,
        version: deps.version,
        error: error instanceof Error ? error.message : String(error)
      })
    }
  }

  // A versionless binary is never asked; its digest-verified install is the
  // pinned version, and that answer is what lets it be stamped and swept.
  const version = spec.versionless ? deps.version : await deps.probeVersion(installed)
  if (version !== null) {
    await markUsed(installDir)
    // Only after the new copy has answered: a fresh install that will not run
    // must not cost the user the older version that does.
    if (didInstall) await sweepSuperseded(root, spec.tool, basename(installDir))
  }
  return { path: installed, source: 'managed', version }
}

/**
 * Resolve a binary through the three sources, in order.
 *
 * A configured path that is not a runnable file is an **error**, not a silent
 * fallback: the user pointed at something specific, and quietly running a
 * different engine than the one they named is worse than saying the path is
 * wrong.
 *
 * `onDownloadProgress` reports bytes only for the third source, and only when
 * it actually downloads. The first two resolve in milliseconds and have nothing
 * to report — a caller drawing a bar for this must be ready for it to be
 * answered instantly and never move, because the commonest good outcome is
 * "the user already has one".
 */
export async function resolveEngineBinaryWith(
  deps: BinaryResolverDeps,
  onDownloadProgress?: DownloadProgress
): Promise<ResolvedEngineBinary> {
  const resolved = await resolveFromSources(deps, onDownloadProgress)
  // Once per resolution, for every tool and every source. The reuse paths
  // (`configured`, `path`, `path-pinned`) used to leave no trace at all, so a
  // log could not say which file a session had actually run.
  logger.info('runtime binary resolved', {
    tool: (deps.spec ?? OPENCODE_SPEC).tool,
    source: resolved.source,
    version: resolved.version,
    path: resolved.path
  })
  return resolved
}

async function resolveFromSources(
  deps: BinaryResolverDeps,
  onDownloadProgress?: DownloadProgress
): Promise<ResolvedEngineBinary> {
  const spec = deps.spec ?? OPENCODE_SPEC
  const configured = deps.configuredPath()?.trim()
  if (configured) {
    // The sentences are the spec's, in both wordings (see FailureSurface).
    if (!(await isFile(configured))) {
      throw EngineBinaryError.said('configured_missing', spec.messages.configuredMissing)
    }
    if (spec.versionless) {
      // Nothing to ask it: an executable file is as runnable as can be told.
      if (!(await isExecutable(configured))) {
        throw EngineBinaryError.said('configured_unusable', spec.messages.configuredUnusable)
      }
      return { path: configured, source: 'configured', version: null }
    }
    const version = await deps.probeVersion(configured)
    if (version === null) {
      throw EngineBinaryError.said('configured_unusable', spec.messages.configuredUnusable)
    }
    // No version pin on a configured path: "run the one I told you to" is the
    // whole point of the override, and the UI labels it unverified rather than
    // refusing it. Only a line the app cannot drive at all is refused.
    if (spec.usableVersion && !spec.usableVersion(version)) {
      const say = spec.messages.configuredUnsupported ?? spec.messages.configuredUnusable
      throw EngineBinaryError.said('configured_unsupported', say)
    }
    return { path: configured, source: 'configured', version }
  }

  if (spec.searchPath) {
    const onPath = await deps.which(spec.tool)
    if (onPath) {
      const version = await deps.probeVersion(onPath)
      // A `which` hit that will not run is not fatal — fall through to the
      // managed copy rather than stranding the user on a broken install.
      if (version !== null && (!spec.usableVersion || spec.usableVersion(version))) {
        return { path: onPath, source: 'path', version }
      }
      if (version === null) {
        logger.warn('a runtime on PATH would not run; falling back to the managed copy', { tool: spec.tool })
      } else {
        logger.info('a runtime on PATH is a version Cinna cannot drive; using the managed copy', { tool: spec.tool, version, path: onPath })
      }
    }
  }

  // An exact-version PATH copy, but only when there is no managed copy yet:
  // once Cinna has its own verified file that is one `stat`, and it cannot
  // change under a running app the way a self-updating install can.
  if (spec.reusePinnedPath && spec.acceptsVersion && !(await isFile(managedBinaryPath(deps)))) {
    const pinned = await pinnedOnPath(deps, spec)
    if (pinned) return pinned
  }

  return installPinned(deps, onDownloadProgress)
}

/**
 * The PATH copy, when it reports exactly the pinned version; else null. Never downloads.
 *
 * **The path returned is the real file, not the PATH entry.** `~/.local/bin/claude`
 * is a symlink the vendor's updater retargets, and a pooled adapter process
 * keeps the path it was given (`CLAUDE_CODE_EXECUTABLE`) for every later spawn:
 * handed the symlink, its next spawn after an update would run a version that
 * never passed the gate. The real path is the file that was probed and
 * fingerprinted, so what runs is what was gated — and when the updater removes
 * it, the service's existence check resolves again.
 */
async function pinnedOnPath(deps: BinaryResolverDeps, spec: RuntimeBinarySpec): Promise<ResolvedEngineBinary | null> {
  const onPath = await deps.which(spec.tool).catch(() => null)
  if (!onPath) return null
  // Unresolvable stays as it was found; the probe below then decides.
  const path = await realpath(onPath).catch(() => onPath)
  const version = await deps.probeVersion(path)
  if (!spec.acceptsVersion?.(version, deps.version)) return null
  const fingerprint = await binaryFingerprint(path)
  return { path, source: 'path-pinned', version, ...(fingerprint ? { fingerprint } : {}) }
}

/**
 * The byte length of this platform's pinned asset plus its companions, when its
 * pin row records one — what "installs on first use, about N MB" is said from.
 * Null for a platform with no row, or a row with no size.
 */
export function pinnedAssetBytes(deps: Pick<BinaryResolverDeps, 'assets' | 'platformKey'>): number | null {
  const asset = deps.assets[deps.platformKey()]
  if (asset?.size === undefined) return null
  return asset.size + (asset.companions ?? []).reduce((sum, companion) => sum + companion.size, 0)
}

/**
 * What a session would run **if nothing had to be downloaded**, or null: the
 * configured path when it is a file, else the managed copy when it is on disk,
 * else — only when `probePath` — an exact-version PATH copy.
 *
 * For the callers that must never start a download: readiness, which runs for a
 * list, and the login probe, which runs on window focus. `probePath` spawns one
 * `--version`, so it is for the caller that paints a row (rule 9: "installs on
 * first use" above an install that would be reused is a false claim), not for
 * the ones that run per list item.
 */
export async function knownRuntimeBinary(
  deps: BinaryResolverDeps,
  options: { probePath?: boolean } = {}
): Promise<ResolvedEngineBinary | null> {
  const spec = deps.spec ?? OPENCODE_SPEC
  const configured = deps.configuredPath()?.trim()
  if (configured) return (await isFile(configured)) ? { path: configured, source: 'configured', version: null } : null
  const managed = managedBinaryPath(deps)
  if (await managedInstallComplete(deps)) return { path: managed, source: 'managed', version: null }
  return options.probePath && spec.reusePinnedPath ? pinnedOnPath(deps, spec) : null
}

/** Whether `path` may be executed by this process (always true on Windows, which has no mode bit). */
async function isExecutable(path: string): Promise<boolean> {
  if (process.platform === 'win32') return true
  return access(path, fsConstants.X_OK).then(() => true, () => false)
}

/** `<binary> --version`, or null when the file will not run. */
export function probeEngineVersion(path: string): Promise<string | null> {
  return new Promise((resolve) => {
    let child: ReturnType<typeof spawn>
    try {
      // No colour: OpenCode 2.2 paints its version line when the environment
      // forces colour (`FORCE_COLOR`, as a test runner or a user's shell sets).
      const env: NodeJS.ProcessEnv = { ...process.env, NO_COLOR: '1' }
      delete env['FORCE_COLOR']
      delete env['CLICOLOR_FORCE']
      child = spawn(path, ['--version'], { stdio: ['ignore', 'pipe', 'ignore'], env })
    } catch {
      resolve(null)
      return
    }
    let out = ''
    let settled = false
    const finish = (value: string | null): void => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      resolve(value)
    }
    const timer = setTimeout(() => {
      try {
        child.kill('SIGKILL')
      } catch {
        /* already gone */
      }
      finish(null)
    }, VERSION_TIMEOUT_MS)
    child.stdout?.setEncoding('utf8')
    child.stdout?.on('data', (chunk: string) => {
      out += chunk
    })
    child.on('error', () => finish(null))
    child.on('close', (code) => {
      const line = versionLine(out)
      finish(code === 0 && line !== '' ? line : null)
    })
  })
}

/**
 * The first line a `--version` printed, without terminal escapes: the line the
 * pins compare exactly (`opencode v2.2.5`), and a release that starts painting
 * it must not read as a different version.
 */
export function versionLine(stdout: string): string {
  return stripAnsi(stdout).trim().split('\n')[0]?.trim() ?? ''
}

/** The engine's own directory inside the app data dir. Never the agents home. */
export function engineRootDir(): string {
  return join(runtimeHost.getPath('userData'), 'engine')
}

/**
 * The engine path a user pinned in Settings, or null.
 *
 * Lives here rather than in the manager because two callers now need the same
 * answer — starting the engine, and pre-fetching its binary — and the setting
 * key is exactly the kind of string that gets copied once and then changed in
 * one place. The resolver core still takes the getter as an injected dep; this
 * is the app's own wiring of it, not a shortcut past it.
 */
export function configuredEnginePath(): string | null {
  const value = appSettingsRepo.get('localAgentsEnginePath')
  return typeof value === 'string' && value.trim() !== '' ? value.trim() : null
}

/**
 * Make sure a usable engine binary is on this machine, without starting one.
 *
 * Left alone, the engine arrives *lazily* — at the moment somebody presses send
 * — which is the worst time for a 46 MB download and the one time the user is
 * certainly watching. Local development calls this so the fetch happens inside
 * a wait that is already going on. Nothing else changes: the three sources are
 * unchanged and in the same order, so a configured path or a developer's own
 * `opencode` answers instantly and downloads nothing. Pre-caching must never
 * mean acquiring a second copy of a tool the user already installed.
 *
 * **Never throws.** This is an optimisation; a machine that cannot fetch the
 * engine now fetches it at first use exactly as it did before this existed, and
 * the caller's job is to say so rather than to fail whatever it was doing.
 */
export async function prefetchEngineBinary(
  onDownloadProgress?: DownloadProgress
): Promise<{ ok: true; source: EngineBinarySource } | { ok: false; error: string }> {
  try {
    const resolved = await resolveEngineBinaryWith(
      realBinaryResolverDeps(configuredEnginePath),
      onDownloadProgress
    )
    return { ok: true, source: resolved.source }
  } catch (err) {
    const error = err instanceof Error ? err.message : String(err)
    logger.warn('engine prefetch failed; the first turn will fetch it', { error })
    return { ok: false, error }
  }
}

export function realBinaryResolverDeps(configuredPath: () => string | null): BinaryResolverDeps {
  return {
    configuredPath,
    which,
    engineRoot: engineRootDir,
    download: downloadToFile,
    extract: extractArchive,
    probeVersion: probeEngineVersion,
    platformKey: () => `${process.platform}-${process.arch}`,
    assets: ENGINE_ASSETS,
    version: PINNED_ENGINE_VERSION
  }
}

/* ------------------------------------------------------------------ Codex */

/**
 * Where managed CLI runtimes live: `<userData>/runtimes/<tool>-<version>/`.
 *
 * Not `engine/`, which stays OpenCode's: that directory's layout is what the
 * E2E engine cache copies in and out, and a second tool landing beside it would
 * change what "the engine directory" means to code that lists it.
 */
export function runtimesRootDir(): string {
  return join(runtimeHost.getPath('userData'), 'runtimes')
}

/** The Codex path a user set in Settings, or null. Unpinned, shown as unverified. */
export function configuredCodexPath(): string | null {
  const value = appSettingsRepo.get('localAgentsCodexPath')
  return typeof value === 'string' && value.trim() !== '' ? value.trim() : null
}

/**
 * `CINNA_CODEX_DOWNLOAD=off` turns the download into a failure with a sentence.
 *
 * The E2E fixture sets it on every launch. A sandboxed test points the Codex
 * path at its scripted CLI, so nothing should ever reach this — and that is the
 * point: a spec that forgot to would otherwise pull 90 MB from the network
 * into a throwaway profile and then run the *real* CLI under a test's name.
 */
const codexDownload: BinaryResolverDeps['download'] = (url, dest, onProgress, expectedBytes) => {
  if (process.env['CINNA_CODEX_DOWNLOAD'] === 'off') {
    return Promise.reject(
      new EngineBinaryError(
        'download_failed',
        'Set a Codex path in Settings: downloading the Codex CLI is switched off in this environment.'
      )
    )
  }
  return downloadToFile(url, dest, onProgress, expectedBytes)
}

export function realCodexResolverDeps(configuredPath: () => string | null): BinaryResolverDeps {
  return {
    configuredPath,
    // Never consulted — `CODEX_SPEC.searchPath` is false — but the dep is not
    // optional, and wiring the real one keeps this object honest if that flips.
    which,
    engineRoot: runtimesRootDir,
    download: codexDownload,
    extract: extractArchive,
    probeVersion: probeEngineVersion,
    platformKey: () => `${process.platform}-${process.arch}`,
    assets: CODEX_ASSETS,
    version: RUNTIME_PINS.codex.cli,
    spec: CODEX_SPEC
  }
}

/* ----------------------------------------------------------------- Claude */

/** The pinned Claude Code assets — single executables, not archives, from Anthropic's release bucket. */
export const CLAUDE_ASSETS: Readonly<Record<string, EngineAsset>> = RUNTIME_PINS.claude.assets

/** The Claude path a user set in Settings, or null. Unpinned, shown as unverified. */
export function configuredClaudePath(): string | null {
  const value = appSettingsRepo.get('localAgentsClaudePath')
  return typeof value === 'string' && value.trim() !== '' ? value.trim() : null
}

/**
 * `CINNA_CLAUDE_DOWNLOAD=off`, for the reason {@link codexDownload} gives — at
 * ~215 MB per throwaway profile, more so.
 */
const claudeDownload: BinaryResolverDeps['download'] = (url, dest, onProgress, expectedBytes) => {
  if (process.env['CINNA_CLAUDE_DOWNLOAD'] === 'off') {
    return Promise.reject(
      new EngineBinaryError(
        'download_failed',
        'Set a Claude path in Settings: downloading Claude Code is switched off in this environment.'
      )
    )
  }
  return downloadToFile(url, dest, onProgress, expectedBytes)
}

export function realClaudeResolverDeps(configuredPath: () => string | null): BinaryResolverDeps {
  return {
    configuredPath,
    which,
    engineRoot: runtimesRootDir,
    download: claudeDownload,
    // Never reached: every Claude row is `format: 'executable'`. Wired for the same
    // honesty as Codex's unused `which` was.
    extract: extractArchive,
    probeVersion: probeEngineVersion,
    platformKey: () => `${process.platform}-${process.arch}`,
    assets: CLAUDE_ASSETS,
    version: RUNTIME_PINS.claude.cli,
    spec: CLAUDE_SPEC
  }
}

/* ------------------------------------------------------------ Antigravity */

/** The pinned Antigravity ACP server zips — the server and its harness, from Google's release path. */
export const ANTIGRAVITY_ASSETS: Readonly<Record<string, EngineAsset>> = RUNTIME_PINS.antigravity.assets

/** The Antigravity server path a user set in Settings, or null. Unpinned, shown as unverified. */
export function configuredAntigravityPath(): string | null {
  const value = appSettingsRepo.get('localAgentsAntigravityPath')
  return typeof value === 'string' && value.trim() !== '' ? value.trim() : null
}

/** `CINNA_ANTIGRAVITY_DOWNLOAD=off`, for the reason {@link codexDownload} gives — up to ~330 MB on Linux. */
const antigravityDownload: BinaryResolverDeps['download'] = (url, dest, onProgress, expectedBytes) => {
  if (process.env['CINNA_ANTIGRAVITY_DOWNLOAD'] === 'off') {
    return Promise.reject(
      new EngineBinaryError(
        'download_failed',
        'Set an Antigravity path in Settings: downloading Antigravity is switched off in this environment.'
      )
    )
  }
  return downloadToFile(url, dest, onProgress, expectedBytes)
}

export function realAntigravityResolverDeps(configuredPath: () => string | null): BinaryResolverDeps {
  return {
    configuredPath,
    // Never consulted — `ANTIGRAVITY_SPEC.searchPath` is false.
    which,
    engineRoot: runtimesRootDir,
    download: antigravityDownload,
    extract: extractArchive,
    // Never called — the spec is versionless; wired so the object stays whole.
    probeVersion: probeEngineVersion,
    platformKey: () => `${process.platform}-${process.arch}`,
    assets: ANTIGRAVITY_ASSETS,
    version: RUNTIME_PINS.antigravity.cli,
    spec: ANTIGRAVITY_SPEC
  }
}
