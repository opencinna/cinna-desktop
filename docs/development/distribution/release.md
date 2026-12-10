# Release & Distribution

End-to-end guide for cutting a Cinna Desktop release: macOS code signing + notarization, Linux packaging via GitHub Actions, GitHub Releases upload, and in-app auto-update via `electron-updater`.

App identity:
- **App ID:** `io.opencinna.desktop`
- **Product name:** `Cinna Desktop`
- **Release artifacts per version:**
  - **macOS:** `cinna-desktop-${version}-x64.dmg` + `cinna-desktop-${version}-arm64.dmg` (user downloads), `cinna-desktop-${version}-x64-mac.zip` + `cinna-desktop-${version}-arm64-mac.zip` (auto-update payload, mandatory — see below), `.blockmap` files for each, + `latest-mac.yml`
  - **Linux:** `cinna-desktop-${version}-x86_64.AppImage`, `cinna-desktop-${version}-amd64.deb`, + `latest-linux.yml`
- **Channels:**
  - macOS: signed + notarized, auto-updates via `electron-updater`.
  - Linux AppImage: auto-updates via `electron-updater`.
  - Linux `.deb`: manual reinstall (apt-driven channel, no in-app update).

## What "signable + distributable" actually means

Three independent things have to happen, in order:

1. **Code signing** — every binary inside the `.app` is signed with your Apple **Developer ID Application** certificate. Proves the app came from you and hasn't been tampered with.
2. **Notarization** — Apple scans your signed app for malware and returns a "ticket." Without this, macOS 10.15+ shows the "cannot be opened" dialog on first launch.
3. **Stapling** — the notarization ticket is attached to the `.app` and to the DMG so Gatekeeper can verify offline. `electron-builder` does it for the `.app` only; the DMGs go through `npm run notarize:dmgs` (see [Also notarize the DMG containers](#also-notarize-the-dmg-containers)).

`electron-builder` handles all three when the right credentials are present in your environment.

## One-time setup

### 1. Enroll in the Apple Developer Program

- Go to https://developer.apple.com/programs/ → Enroll (~$99/yr).
- Use an Apple ID dedicated to this purpose if possible (the same Apple ID is later used for notarization).
- Enrollment takes 24–48h to be approved.

### 2. Create the Developer ID Application certificate

Two ways. Pick **one**.

**Option A — Xcode (easiest, recommended):**
1. Install Xcode from the App Store.
2. Open Xcode → Settings → Accounts → add your Apple ID.
3. Select the team → Manage Certificates → `+` → **Developer ID Application**.
4. The cert + private key are installed into your login Keychain atomically — no chance of the cert/key mismatch you can hit with Option B.

**Option B — developer.apple.com (no Xcode):**

1. **Generate the CSR locally** (the `.certSigningRequest` file is generated on YOUR Mac — it's not a download):
   - Open **Keychain Access** (⌘+Space → "Keychain Access").
   - Top menu: **Keychain Access → Certificate Assistant → Request a Certificate From a Certificate Authority…**
   - Fill in:
     - **User Email Address:** your Apple ID email
     - **Common Name:** your name (or product name like "Cinna Desktop")
     - **CA Email Address:** leave empty
     - **Request is:** select **Saved to disk** (NOT "Emailed to the CA")
   - Click **Continue** → save as `CertificateSigningRequest.certSigningRequest`.
   - **What happened:** Keychain generated an RSA key pair, kept the private key in your login Keychain, and wrote the public key + identity into the CSR file.

2. **Submit the CSR to Apple:**
   - https://developer.apple.com/account/resources/certificates → `+`
   - Pick **Developer ID Application** (NOT "Apple Development", "Mac Developer", or "Mac Installer" — those are different cert types and won't work for outside-the-App-Store distribution).
   - Upload the `.certSigningRequest` from step 1.
   - Download the resulting `.cer` file.

3. **Import the cert:**
   - Double-click the `.cer`. When asked which Keychain, pick **login**.

> ⚠️ **Critical:** the private key never leaves the Mac that generated the CSR. If you generated the CSR on Mac A and import the `.cer` on Mac B, the cert appears in Keychain but is useless — there's no matching key on Mac B. Either generate the CSR on the build machine, or export the resulting cert as a `.p12` (with password) from Mac A and import that `.p12` on Mac B.

### 3. Verify the signing identity works

```bash
security find-identity -v -p codesigning
# Expect a line like:
#   1) ABCD1234...  "Developer ID Application: Your Name (TEAMID123)"
#      1 valid identities found
```

Note the **Team ID** in parentheses — you'll need it for the env file.

**If you see `0 valid identities found`:**

This usually means *either* the private key is missing *or* the trust chain is broken. Diagnose:

```bash
# List identities including invalid ones
security find-identity -p codesigning
```

- **Identity not listed at all** → the cert isn't in your Keychain, or the private key is on a different Mac/user account. Re-import the `.cer` (into **login** Keychain) or regenerate the cert per Option B.
- **Identity is listed but as "invalid"** → trust chain problem. macOS can't link your cert up to a trusted Apple root because an intermediate cert is missing. See next section.

> Note: the "This certificate has not been verified by a third party" or red badge that Keychain Access shows on Developer ID certs is a known UI quirk and is usually **cosmetic** — what matters is whether `security find-identity -v -p codesigning` returns the identity as valid. Do NOT manually right-click → "Always Trust"; that actually breaks code signing.

### 3a. Install Apple's intermediate certs (if trust chain fails)

A fresh macOS install often doesn't have the **Developer ID Certification Authority (G2)** intermediate that signs current Developer ID certs. You need to install it (and the matching root) by hand.

1. Go to https://www.apple.com/certificateauthority/
2. Download:
   - **Developer ID - G2** (currently labeled e.g. "Expiring 09/17/2031") — the direct issuer of your cert.
   - **Apple Root CA - G2** (SHA-2) — the root.
3. Double-click each downloaded `.cer` → install into **login** Keychain.
4. Re-run `security find-identity -v -p codesigning` — should now show `1 valid identities found`.

**Real-world test case (Cinna Desktop, May 2026):** even with cert + private key paired correctly in Keychain Access, `find-identity -v` returned 0 identities until `Developer ID - G2 (Expiring 09/17/2031)` was installed. Installing just that one was enough.

### 4. Create an app-specific password for notarization

Notarization needs to authenticate as your Apple ID. Use an app-specific password (not your real password, not 2FA).

1. https://account.apple.com → Sign-In and Security → App-Specific Passwords → `+`.
2. Label it `cinna-desktop-notarize`.
3. Copy the password (`xxxx-xxxx-xxxx-xxxx`). You'll only see it once.

### 5. Store credentials locally

Create `~/.cinna-desktop-signing.env` (outside the repo, never commit):
```bash
export APPLE_ID="your-apple-id@example.com"
export APPLE_APP_SPECIFIC_PASSWORD="xxxx-xxxx-xxxx-xxxx"
export APPLE_TEAM_ID="TEAMID123"
# Optional: pin to a specific cert if you have multiple in Keychain
# export CSC_NAME="Developer ID Application: Your Name (TEAMID123)"
```

Lock it down:
```bash
chmod 600 ~/.cinna-desktop-signing.env
```

Source it before each build:
```bash
source ~/.cinna-desktop-signing.env
```

(If you'd rather not type that every time, add the `source` line to your `~/.zshrc` — but be aware those env vars then leak into every shell.)

## Building a signed + notarized DMG

```bash
source ~/.cinna-desktop-signing.env
npm run build:mac
```

This script (defined in `package.json`) runs `electron-vite build && sh scripts/build-speech-helper.sh && electron-builder --mac` and, with the env vars present, will:
1. Compile main/preload/renderer, and build the [voice input helper](#voice-input-helper).
2. Discover ACP dependencies and prepare target-native payloads, package the app for both `x64` and `arm64`, and validate required ACP manifests and Canvas payloads in each shipped unpacked tree (hooks in `electron-builder.yml`; see [Packaged Runtime Dependencies](packaged_runtime.md)).
3. Sign every binary with your Developer ID cert.
4. Upload to Apple's notary service and wait (typically 2–10 min per arch).
5. Staple the notarization ticket onto the `.app`, then build the DMGs around it (the DMG containers themselves are not notarized — see below).
6. Write artifacts to `dist/`.

First build will be the slowest because Apple notary needs the full upload; subsequent ones are quicker.

### Also notarize the DMG containers

`electron-builder` with `notarize: true` only notarizes the `.app` *inside* the DMG, not the outer DMG container. The app works when dragged to /Applications (the inner `.app` has its stapled ticket), but a downloaded DMG is only clean for Gatekeeper — and `xcrun stapler validate <dmg>` only passes — once the container is notarized and stapled too:

```bash
source ~/.cinna-desktop-signing.env
npm run notarize:dmgs
```

The `notarize:dmgs` script (in `package.json`) loops over every `dist/cinna-desktop-*.dmg`, submits it to Apple notary with `--wait`, and staples the returned ticket. Each DMG submission takes ~2–5 min. Expect `status: Accepted` from notarytool, then `The staple and validate action worked!` from stapler. The loop's exit code is the last DMG's only, so read every line.

For a local build that is all. For a release it is [step 3a](#3a-notarize-and-staple-the-dmgs-before-publishing) of the runbook: `release:mac` has already uploaded the unstapled DMGs, and stapling changes their bytes, so the step also rebuilds their blockmaps and their `latest-mac.yml` entries and replaces the draft's copies.

### Voice input helper

Composer [voice input](../../chat/voice_input/voice_input.md) runs a native program, `cinna-speech`, that the app ships at `Contents/Resources/speech/cinna-speech`.

- **Built, not committed.** `scripts/build-speech-helper.sh` (also `make speech-helper`) compiles `native/speech/` into the gitignored `resources/speech/`. `build:mac`, `build:mac:unsigned`, `release:mac`, `release:all` and `scripts/bare-mac/package-app.sh` run it before electron-builder; off macOS it does nothing.
- **The release machine needs Xcode 26.** The macOS 26 backend (SpeechAnalyzer) compiles only against the macOS 26 SDK, which only Xcode 26 ships; the Command Line Tools SDKs stop at 15.x. With an older SDK the script prints a `WARNING` and builds an SFSpeechRecognizer-only helper, which still works everywhere but never uses the better recognizer on macOS 26. Read the build log for that warning before publishing. Select Xcode with `xcode-select`; check with `xcrun --sdk macosx --show-sdk-version`. The deployment target stays macOS 12.
- **Mac-only `extraResources`.** The entry lives under `mac:` in `electron-builder.yml`, so Linux and Windows builds never look for a directory only a Mac can build. `resources/speech/**` is excluded from `files`, because an executable must sit outside the asar.
- **`afterPack` refuses a darwin package without it.** `extraResources` copies whatever the directory holds and says nothing when it is empty, so a build that skipped the script would lose voice input silently. `verifySpeechHelper` in `scripts/packaged-dependencies.cjs` fails the build unless the shipped helper is an executable file. So `release:all` and any `--mac` packaging need a Mac, since only a Mac can build the helper.
- **Signing.** The script ad-hoc signs the helper with the identifier `io.opencinna.desktop.speech`; electron-builder re-signs it with the app's Developer ID and hardened runtime. A notarized `build:mac` with the helper inside has not been run yet; check the notary log for it on the first release that carries it.
- **Permissions.** `build/entitlements.mac.plist` grants `com.apple.security.device.audio-input` (the hardened runtime blocks the microphone without it, whatever the user answers), and `mac.extendInfo` declares `NSSpeechRecognitionUsageDescription`. macOS charges speech recognition to the *app that launched the helper*, and kills the helper outright when that app has no such string. The helper also embeds its own copy in an `__info_plist` section.
- **Testing needs a packaged build.** From a terminal (`npm run dev`) the terminal is the responsible process and the helper dies with SIGABRT, so voice input can only be exercised in a packaged app started with `open`. See [Voice Input — LLM Reference](../../chat/voice_input/voice_input_llm.md#testing).

### Agent Vault helper and guest image

[Agent Vault](../../agents/vault/vault.md) ships a second signed program, `VaultHelper.app`, at `Contents/Library/Helpers/VaultHelper.app`, plus a guest image that is **not** in the app: the kernel and initrd are inside the helper, and the read-only rootfs is a release asset the pins name; the app downloads it into `SecureAgents/.images/` on a user's first move and checks its sha256. The per-engine adapter tars (`out/vault/claude-adapter.tar`, `codex-adapter.tar`) are written by `electron-vite build` and ship inside `app.asar`; `afterPack` verifies them against `RUNTIME_PINS`. Neither `build:mac` nor `release:mac` builds them; build them first, in this order.

- **Image.** Built only when the guest changed: `npx electron-vite build`, then `make vault-image RELEASE=1 VERSION=<x.y.z-n>` (Apple silicon, Command Line Tools, network). It refuses to build without the real `out/main/vaultd.js`. `npm run vault:pin-guest -- --app-version <next version>` then stages the four assets (`vault-guest-<version>-Image`, `-initrd.img`, `-rootfs.img`, `vault-guest-<version>.lock.json`) and prints the `VAULT_GUEST` pin block and the `gh release upload` line. The assets live on the app release that first ships that guest, so their URLs are known before the upload. All three files are pinned (version, root hash, hash offset, sha256 and size each), so the release helper can be rebuilt later from the published assets alone.
- **Helper.** `make vault-release`, for every release: it builds the release helper strictly from the published pin (from `build/vault-guest/` when its lock is exactly the pin, else from the pinned assets it downloads and checks). It needs the team's Developer ID Application identity in the login keychain and Xcode, and it talks to Apple to fetch the "Mac Team Direct" provisioning profile, which carries the `keychain-access-groups` entitlement the Secure Enclave key depends on. The script fails if the entitlement does not survive the export, and `build-helper.sh` refuses a release flavor built from any guest but the pinned one.
- **Packaging.** `mac.extraFiles` copies the helper in and `mac.signIgnore` keeps electron-builder from re-signing it: a re-sign would drop the entitlement and with it the key's access group. `verifyVaultHelper` in `scripts/packaged-dependencies.cjs` fails an arm64 package unless the helper is the release flavor, free of the test-gate marker, carries its profile and group, verifies with `codesign --strict --deep`, and has the kernel, initrd and `guest.lock.json` inside, and (with a published pin) unless that lock's version, root hash and hash offset are the pin's. The x64 packages have the helper removed, because it is arm64-only; the app reports the vault unavailable there. A `--dir` build only warns.
- **The signing caveat.** The helper's keychain group protects the Secure Enclave key only as well as the Developer ID key does. On a machine that holds that key with codesign set to "Always allow" (the release machine, normally), a process running as the user can sign its own binary into the group. Take that permission back on any machine that also runs agents.
- **Upgrades.** Every unlock boots the guest the app pins now, whatever image the vault was created with (dm-verity checks it against the root hash in the helper), downloading it first when it is missing. At start a packaged app deletes the other `rootfs-*.img` files and partial downloads in `<SecureAgents>/.images/`, so users' Macs keep one image.
- **A release carries vaults only with a published pin.** With `RUNTIME_PINS.vaultGuest` at `published: false` a release ships without the vault helper and a packaged app offers no vault; a published pin names the release that hosts its assets. See the [vault runbook](../../agents/vault/vault_llm.md#release).

#### Agent Vault in a release

Where the vault steps go in the [release runbook](#release-runbook):

1. **Before `npm version` (step 2), only if the guest changed** since the published one (`git log <last tag>.. -- native/vault/guest scripts/vault/build-guest.*` shows commits): `npx electron-vite build`, `make vault-image RELEASE=1 VERSION=<x.y.z-n>`, `npm run vault:pin-guest -- --app-version <the version step 2 will create>`, paste the printed block into `src/shared/runtimePins.ts`, run `npm test` (the pin test parses it), commit. `npm version` needs the clean tree.
2. **Before publishing, only if the guest or the helper changed** (`git log <last tag>.. -- native/vault scripts/vault`): `make vault-upgrade-smoke` — the last release's vault must open with this checkout's helper and guest (test flavor, unattended; it does not touch the real keychain, see step 7 for that).
3. **Before `npm run release:mac` (step 3), always:** `make vault-release`. A dry run first is cheap: `make vault-release DRY_RUN=1`. While the pin is unpublished it removes `resources/vault/VaultHelper.app` and says so: that release ships no vault helper and the app reports Agent Vault unavailable. Packaging accepts a missing helper only with an unpublished pin; a helper that is there must always be the release one.
4. **After `release:mac` has made the draft, only with a new guest:** run the printed `gh release upload v<version> …` line, so the guest assets ship on the same draft.
5. **Step 6** checks the guest assets are on the draft (new guest) or that the pinned URLs answer (`curl -sIL <rootfs url> | head -1` → 200).
6. **Step 9** cleans the vault build leftovers.

### Usage strings: `extendInfo` is a map

`mac.extendInfo` in `electron-builder.yml` must be a YAML **map**. It used to be a list, which electron-builder wrote into `Info.plist` under numbered keys (`"0"`, `"1"`, …); macOS never saw `NSCameraUsageDescription`, `NSMicrophoneUsageDescription`, `NSDocumentsFolderUsageDescription`, `NSDownloadsFolderUsageDescription` or `NSAppleEventsUsageDescription`, and every one of those prompts showed the system's generic wording instead of Cinna's. To check a build: `plutil -p "<app>/Contents/Info.plist" | grep UsageDescription` must list the keys by name.

### Hardening: Electron fuses and what the asar may hold

**Electron fuses.** `electronFuses` in `electron-builder.yml` flips the fuses right before signing:

| Fuse | Value | Why |
|---|---|---|
| `enableNodeCliInspectArguments` | off | Otherwise any process running as the user can start the app with `--inspect-brk`, run code in its main process and use `safeStorage`. The keychain hands `safeStorage` to Cinna's signature without a prompt, so that means every stored API key and OAuth token. This was verified against 0.11.3 on 2026-11-13. |
| `enableNodeOptionsEnvironmentVariable` | off | `NODE_OPTIONS=--require …` is the same door. The same fuse also makes Electron delete `NODE_EXTRA_CA_CERTS` from `process.env`, in the main process and in run-as-node children; [see below](#node_extra_ca_certs-in-the-packaged-app) for how it is restored. |
| `enableEmbeddedAsarIntegrityValidation`, `onlyLoadAppFromAsar` | on | The app runs only the `app.asar` whose hash electron-builder stamped into the build: the signed Info.plist (`ElectronAsarIntegrity`) on macOS, a resource on Windows. Electron enforces the hash on macOS and Windows only; on Linux this fuse does nothing. A copy with a changed byte exits with "ASAR Integrity Violation". Files in `app.asar.unpacked` are outside the check. |
| `runAsNode` | **on** | The ACP adapters, the `node` shim, dashboard endpoints and the PDF extractor run as `process.execPath` with `ELECTRON_RUN_AS_NODE=1`. That mode has no Electron APIs and loads only team-signed native libraries, but it still runs code under Cinna's signature, and `--inspect` still works in it. Retiring it means giving those children a runtime of their own. |

`com.apple.security.cs.allow-dyld-environment-variables` is gone from `build/entitlements.mac.plist`, so `DYLD_*` variables don't reach the hardened app. `resetAdHocDarwinSignature` re-signs Electron Framework ad hoc after the flip: `build:mac:unsigned` never signs, and an app with the broken signature is killed at launch. `src/shared/packagingSecurity.test.ts` fails if any of this is undone.

**What `app.asar` may hold.** `files` in `electron-builder.yml` only removes things from the whole repo, so any local folder it doesn't list gets packed. The macOS assets of 0.11.3, built on a developer Mac, shipped `drafts/`, `plans/`, `.claude/` (including an agent worktree and `settings.local.json`), `docs/` and `cinna.log`. Linux assets are built by CI from a clean checkout and don't have those folders. `verifyAppContents`, at the end of `afterPack`, now fails the build unless the asar's top level is exactly `out/`, `node_modules/`, `package.json`, `resources/` and `LICENSE`. If the app ever needs a new top-level name, add it to `APP_TOP_LEVEL` in `scripts/packaged-dependencies.cjs` together with the code that reads it.

### NODE_EXTRA_CA_CERTS in the packaged app

With the NodeOptions fuse off, Electron deletes `NODE_EXTRA_CA_CERTS` from `process.env`. Left alone, every Node fetch (the LLM SDKs, the adapters) fails behind a TLS-inspecting proxy on the proxy's certificate. Three pieces put it back:

- **Recovery (main, packaged only).** `recoverExtraCaCertsEnv` in `src/main/host/desktop/extraCaRecovery.ts` re-reads the value from the OS: Linux `/proc/self/environ`, macOS `/bin/launchctl getenv`, Windows `reg.exe` (by absolute path) on `HKCU\Environment`, then `HKLM`. A value already present is kept. Dev and E2E builds skip it, so a sandbox never picks up the developer's value. Each lookup is bounded to 1.5 s and never throws. Once back in `process.env`, `envMerge` forwards it to non-Electron children unchanged.
- **Main.** `installExtraCaCertificates` adds the file's certificates with `tls.setDefaultCACertificates` before any connection opens.
- **Run-as-node children.** Only when a file is set, `runtimeHost.nodeRuntime` adds `--require resources/node-extra-ca/preload.cjs` and passes the path as `CINNA_EXTRA_CA_CERTS`, a name Electron leaves alone. The preload applies it and restores `NODE_EXTRA_CA_CERTS` for the child's own children (the Claude and Codex CLIs, MCP servers). With no file set, children start exactly as before, so a missing preload cannot stop them. The `cinna-node` shim forwards the caller's `NODE_EXTRA_CA_CERTS` as `CINNA_EXTRA_CA_CERTS` and leaves the host's own value out of its content, so launch keys do not depend on it.

The preload must be a real file, so `resources/**` stays in `asarUnpack`; `afterPack` fails the build if `preload.cjs` or `extra-ca.cjs` is missing there, and `check-packaged-acp` spawns the adapter with the same `--require`.

**Known misses.** macOS: a value exported only in the shell that started the binary directly (set it with `launchctl setenv`; a `.zshrc` export cannot introduce it). Windows: a value set only in a parent shell, and a non-ASCII `REG_SZ` path, because `reg.exe` output is decoded as UTF-8. Verified on a packaged arm64 build with the fuses: the full bare-Mac suite (12 specs, including a real OpenCode turn) and a real Claude turn through the packaged ACP adapter passed, with and without an extra CA set through `launchctl`.

## Verifying the result

After the build, run the [packaged runtime checks](packaged_runtime.md#commands-and-coverage) against the artifact on a compatible host before publishing. `afterPack` automatically validates the required ACP manifest tree and target Canvas payload (and, for a macOS package, the [voice input helper](#voice-input-helper)) before signing, including cross-builds; it does not execute either smoke check. The ACP check uses packaged Electron, while the main check uses project Electron by default, or an explicitly supplied matching target Electron, against copied packaged files. A cross-built artifact needs a runtime matching its architecture and Electron/native ABI. Record the tested platform/architecture and keep untested targets explicit; measured runtime coverage includes signed macOS arm64 and x64 under Rosetta, with explicit Canvas drawing passing on both. Linux CI passed the packaging tests and build guards; Linux runtime remains unverified. See the guide's [evidence table](packaged_runtime.md#evidence-and-limits) before extending that claim to another artifact.

Cross-build native validation is separate from the manifest guard: `npmRebuild: true` prepares SQLite for each target ABI/CPU, and target-specific optional Canvas payloads need their own preparation. Inspect the shipped native files and run the matching target Electron, because an ARM64 host runtime can successfully load an ARM64 binding mistakenly packaged for Intel. See [Native dependencies across targets](packaged_runtime.md#native-dependencies-across-targets).

Then sanity-check signing and notarization:

```bash
# Fuses as configured: RunAsNode Enabled, NodeOptions and NodeCliInspect Disabled,
# EmbeddedAsarIntegrityValidation and OnlyLoadAppFromAsar Enabled
npx @electron/fuses read --app "dist/mac-arm64/Cinna Desktop.app"

# The build log has: Verified app.asar top level: LICENSE, node_modules, out, package.json, resources

# Signature is valid and chains to Apple root
codesign --verify --deep --strict --verbose=2 "dist/mac-arm64/Cinna Desktop.app"

# Gatekeeper would accept it
spctl -a -t exec -vvv "dist/mac-arm64/Cinna Desktop.app"
# Expect: source=Notarized Developer ID

# Ticket is stapled to the DMG
stapler validate dist/cinna-desktop-0.1.0-arm64.dmg
# Expect: The validate action worked!
```

End-to-end smoke test:
```bash
# Simulate downloading from the internet (sets the quarantine bit)
xattr -w com.apple.quarantine "0181;00000000;Safari;|com.apple.Safari" \
  dist/cinna-desktop-0.1.0-arm64.dmg

# Mount and open the app — should launch without any warning
open dist/cinna-desktop-0.1.0-arm64.dmg
```

If you see "cannot be opened because the developer cannot be verified," notarization didn't succeed — check the build log for the notary submission ID and run `xcrun notarytool log <submission-id> --apple-id ... --team-id ... --password ...`.

## Unsigned builds (development / personal use)

For local testing without certs:
```bash
npm run build:mac:unsigned
```

Users opening an unsigned DMG must right-click the app → Open → confirm, or run `xattr -d com.apple.quarantine /Applications/Cinna\ Desktop.app`.

## Distributing the DMG

Once you have signed+notarized DMGs in `dist/`:

- **GitHub Releases (recommended, configured)** — see "Releasing & auto-update" below. Free, automated, integrates with auto-update.
- **Object storage + download page** — host on S3/GCS/R2 and link from a landing page. Add a small JS sniff to auto-suggest the right arch. To use this path, switch `publish:` in `electron-builder.yml` to `provider: generic` with your URL.

## Releasing & auto-update

Auto-update is wired up via `electron-updater` (in `src/main/host/desktop/updater.ts`) and `electron-builder`'s GitHub publish provider. Each release goes through the same 9-step runbook below.

At a glance:
1. **Pre-flight** — clean tree on `main`, typecheck/build/dev sanity-checks pass.
2. **Bump version** — `npm version patch|minor|major` commits + tags.
3. **Build, sign, notarize, upload** — `npm run release:mac` produces a GitHub **draft** release with both DMGs + manifest.
   3a. **Notarize the DMGs** — `npm run notarize:dmgs`, rebuild the DMG blockmaps and manifest entries, replace them on the draft.
4. **Push** the version-bump commit **and the tag** — `git push --follow-tags`. This is what triggers...
5. **Linux build (automated)** — GitHub Actions runs on `ubuntu-latest`, appends `.AppImage` + `.deb` to the same release.
6. **Verify the draft** — `gh release view`, isolated packaged runtime checks on compatible hosts, optional download-and-launch smoke test.
7. **(Optional) Test auto-update** before users see it.
8. **Write notes & publish** — `gh release edit ... --draft=false`.
9. **Clean up** — local build output, vault leftovers, stray drafts.

### One-time setup: GitHub token

`electron-builder --publish always` needs a GitHub Personal Access Token to upload assets.

1. https://github.com/settings/tokens (classic) → **Generate new token** → scope: `repo` (full).
2. Add to your signing env file:
   ```bash
   # ~/.cinna-desktop-signing.env
   export GH_TOKEN="ghp_xxxxxxxxxxxxxxxxxxxx"
   ```

The repo (`opencinna/cinna-desktop`) is configured in `electron-builder.yml`'s `publish:` block.

### Release runbook

Step-by-step for cutting a new release. The whole flow takes ~20–30 min on a clean machine (most of it Apple's notary service).

#### 1. Pre-flight checks

```bash
# On main, clean tree, up to date with origin
git checkout main
git pull
git status               # should show: clean
git diff origin/main     # should be empty

# Start from an empty dist/: artifacts of earlier builds (several GB) only get in the way
rm -rf dist

# Build + typecheck succeed (release:mac runs this, but fail fast here)
npm install
npm run typecheck
npx electron-vite build

# Sanity-run the dev build to make sure the app still launches
npm run dev              # Ctrl+C once the window opens cleanly
```

Check dependencies before tagging (see [Dependency Updates](../dependencies/dependencies_llm.md#cadence)):

```bash
npm audit --omit=dev     # no unexplained high/critical advisory in a direct dependency
npm outdated             # Electron must still be one of the three supported majors
```

A high or critical advisory is fixed (usually an in-range `npm update <pkg>`) or named with its reason in the release notes draft.

Run `npm run test:packaging` as a separate pre-flight check. It runs the dependency/hook and environment fixtures without a package; neither `npm test` nor the Vite build includes it.

If anything fails, fix it on `main` before continuing — every release tag is a permanent reference point.

> **The `npm run dev` check is normally already done.** In practice the maintainer has been running the app in dev while finishing the work that's being released, so by the time a release is requested this step is redundant and gets skipped. It needs an interactive window + Ctrl+C, so it's also the one step an agent driving this runbook can't meaningfully perform — skipping it is fine as long as `typecheck` and `electron-vite build` pass. Run it explicitly only when the release contains changes you haven't exercised in a live app.

#### 2. Pick the version bump

```bash
# Bug fixes only:
npm version patch        # 0.1.1 -> 0.1.2

# New features, backwards-compatible:
npm version minor        # 0.1.1 -> 0.2.0

# Breaking changes (rare):
npm version major        # 0.1.1 -> 1.0.0
```

`npm version` updates `package.json`, creates a commit, and tags it (`vX.Y.Z`). It **refuses if the tree is dirty** — see Recovery below if you hit this.

#### 3. Build, sign, notarize, upload

```bash
source ~/.cinna-desktop-signing.env
make vault-release        # the release Agent Vault helper, from the pinned guest (see "Agent Vault in a release")
npm run release:mac
# Only when this release ships a new guest image: the line npm run vault:pin-guest printed
# gh release upload "v<version>" build/vault-guest-release/<guest version>/* --repo opencinna/cinna-desktop
```

This single command (`release:mac`):
- Compiles main/preload/renderer.
- Creates the `v${version}` draft release first (`scripts/release-draft.cjs`), or reuses the one draft already there, and stops if the tag has more than one. electron-builder 26 creates its GitHub publisher behind an `await` before caching it, so two artifacts finishing together each got their own publisher, and each created a draft: 0.11.0 and 0.11.1 shipped from two drafts with the assets split between them, and the Linux workflow uploaded to whichever came first. With the draft already there, every publisher reuses it. `release:linux` and `release:all` run the same step.
- Prepares target Canvas payloads, discovers/unpacks the ACP runtime dependency trees, rebuilds native addons per target, and validates shipped manifests/payloads while packaging `.app` bundles for `x64` and `arm64`.
- Signs everything with the Developer ID cert.
- Submits each `.app` to Apple notary and **waits** for `Accepted` (2–10 min per arch).
- Staples the notarization ticket onto the `.app`.
- Builds DMGs containing the stapled `.app`s.
- Generates blockmaps (for differential auto-update).
- Generates `latest-mac.yml` (the auto-update manifest).
- Uploads everything to a **draft GitHub Release** at `v${version}` (created automatically).

Watch the log for `notarization successful` (twice — once per arch) and final `uploading ... provider=github` lines for each artifact.

> ⚠️ **electron-builder does NOT push the git tag.** A *draft* release only reserves the tag name on GitHub — no git ref is created until the release is published. So nothing is watching for `v*` yet, and the Linux workflow stays idle until you push the tag yourself in step 4. (Verify with `git ls-remote --tags origin v${version}` — empty at this point is expected.)

#### 3a. Notarize and staple the DMGs before publishing

`release:mac` notarizes the `.app`s but not the DMG containers around them (see [Also notarize the DMG containers](#also-notarize-the-dmg-containers)), and it has already uploaded those DMGs, their `.blockmap`s and `latest-mac.yml` to the draft. Notarize the local copies, then replace all three on the draft — the draft must never be published with the unstapled DMGs:

```bash
# Same shell as step 3 (signing env sourced). Both DMGs must print status: Accepted
# and "The staple and validate action worked!"
npm run notarize:dmgs
for f in dist/cinna-desktop-*.dmg; do xcrun stapler validate "$f" || echo "NOT STAPLED: $f"; done

# Stapling appended the ticket to each DMG, so its .blockmap and its sha512/size in
# dist/latest-mac.yml describe the old bytes. Rebuild both with electron-builder's own
# blockmap code; the zip entries and the top-level path/sha512 (the zip) stay as they are.
node -e '
const fs = require("fs"), yaml = require("js-yaml")
const { buildBlockMap } = require("app-builder-lib/out/targets/blockmap/blockmap")
;(async () => {
  const y = yaml.load(fs.readFileSync("dist/latest-mac.yml", "utf8"))
  for (const f of y.files.filter((f) => f.url.endsWith(".dmg"))) {
    const p = "dist/" + f.url
    const r = await buildBlockMap(p, "gzip", p + ".blockmap")
    Object.assign(f, { sha512: r.sha512, size: r.size })
    console.log(f.url, r.size)
  }
  fs.writeFileSync("dist/latest-mac.yml", yaml.dump(y, { lineWidth: -1 }))
})()'

# Replace the draft's DMGs, DMG blockmaps and manifest with the stapled set
VERSION="v$(node -p "require('./package.json').version")"
gh release upload "$VERSION" dist/cinna-desktop-*.dmg dist/cinna-desktop-*.dmg.blockmap dist/latest-mac.yml \
  --repo opencinna/cinna-desktop --clobber
```

The Mac updater downloads the zip, never the DMG (electron-updater's `MacUpdater` picks the `zip` entry), so a stale DMG hash would not break auto-update — but the manifest and blockmaps describe the published files, and step 6 checks that they do. Step 6 also adds `minimumSystemVersion` to the uploaded manifest; nothing here writes it.

#### 4. Push the version commit and tag

`npm version` (step 2) committed and tagged locally. Push both now — **this is what triggers the Linux build**, and Linux needs to finish before you publish the draft in step 8:

```bash
git push origin main --follow-tags
git ls-remote --tags origin "v$(node -p "require('./package.json').version")"   # confirm the tag landed
```

#### 5. Linux artifacts (automated via GitHub Actions)

The moment the `v*` tag lands, `.github/workflows/release-linux.yml` triggers on `ubuntu-latest` and builds Linux artifacts in parallel. Check it at https://github.com/opencinna/cinna-desktop/actions and wait for it to finish (5–8 min) before publishing the draft, so the released version includes Linux too. Full details — what the workflow runs, manual dispatch, auto-update caveats — are in "Linux build details" below.

#### 6. Verify the draft on GitHub

Complete the packaged runtime checks under [Verifying the result](#verifying-the-result) for compatible artifacts, and record coverage before publishing. A successful CI build provides static dependency validation, not target runtime evidence.

```bash
VERSION="v$(node -p "require('./package.json').version")"

# Confirm the draft exists with all expected assets — and that it is the only one
# for the tag (gh release view shows just one of several)
gh api repos/opencinna/cinna-desktop/releases --jq ".[] | select(.tag_name==\"$VERSION\") | \"\(.id) draft=\(.draft) assets=\(.assets|length)\""
gh release view "$VERSION" --repo opencinna/cinna-desktop

# Expected assets (macOS):
#   cinna-desktop-${V}-arm64.dmg            (+ .blockmap)
#   cinna-desktop-${V}-x64.dmg              (+ .blockmap)
#   cinna-desktop-${V}-arm64-mac.zip        (+ .blockmap)  ← mandatory for auto-update
#   cinna-desktop-${V}-x64-mac.zip          (+ .blockmap)  ← mandatory for auto-update
#   latest-mac.yml                          (must list the .zip URLs in `files:`)
#
# Only when this release ships a new Agent Vault guest:
#   vault-guest-<guest>-Image, vault-guest-<guest>-initrd.img, vault-guest-<guest>-rootfs.img,
#   vault-guest-<guest>.lock.json           (the URLs in RUNTIME_PINS.vaultGuest)
#
# Expected assets (Linux, added by CI ~5-8 min after tag push):
#   cinna-desktop-${V}-x86_64.AppImage
#   cinna-desktop-${V}-amd64.deb
#   latest-linux.yml

# Sanity-check latest-mac.yml lists ZIPs (electron-updater will throw
# "ZIP file not provided" on the client side if it only sees DMGs):
gh release download "$VERSION" --repo opencinna/cinna-desktop --pattern "latest-mac.yml" --clobber
grep -q '\.zip$' latest-mac.yml || echo "WARNING: latest-mac.yml has no zip entries — auto-update will fail"

# Keep Macs below the app's minimum OS on the release they run: electron-updater
# (6.8.3 in 0.10.0 and later) skips an update whose manifest names a
# `minimumSystemVersion` above `os.release()` — the DARWIN version, so macOS 13
# is 22.0.0, not 13.0. electron-builder writes the minimum only into Info.plist
# (LSMinimumSystemVersion, 13.0 from Electron 44), never into the manifest.
# Without this line a macOS 12 install auto-updates into an app that won't open.
grep -q '^minimumSystemVersion:' latest-mac.yml || printf 'minimumSystemVersion: 22.0.0\n' >> latest-mac.yml
gh release upload "$VERSION" latest-mac.yml --repo opencinna/cinna-desktop --clobber
```

Check the DMGs as users download them: notarized and stapled containers, and the hashes the manifest names:

```bash
mkdir -p /tmp/release-dmgs && cd /tmp/release-dmgs
gh release download "$VERSION" --repo opencinna/cinna-desktop --pattern "*.dmg" --pattern "latest-mac.yml" --clobber
for f in cinna-desktop-*.dmg; do
  xcrun stapler validate "$f"                                       # Expect: The validate action worked!
  spctl -a -t open --context context:primary-signature -v "$f"       # Expect: accepted, source=Notarized Developer ID
  grep -qF "$(openssl dgst -sha512 -binary "$f" | base64)" latest-mac.yml || echo "HASH MISMATCH: $f"
done
cd -
```

A DMG that fails here was uploaded before step 3a, or step 3a's upload did not run: redo step 3a, never publish.

Darwin ↔ macOS: 21 = 12 Monterey, 22 = 13 Ventura, 23 = 14 Sonoma, 24 = 15 Sequoia. Raise the line with the minimum when an Electron major drops another macOS (check `LSMinimumSystemVersion` in `node_modules/electron/dist/Electron.app/Contents/Info.plist`). The manifest's SHA512 entries cover the zips and DMGs, not the manifest itself, so editing it does not invalidate them.

> If `gh release view` shows `draft: false`, electron-builder published immediately. Check `electron-builder.yml`'s `publish.releaseType` — it should be `draft`.

Optional sanity-check the downloaded artifact end-to-end:
```bash
mkdir -p /tmp/release-test && cd /tmp/release-test
gh release download "$VERSION" --repo opencinna/cinna-desktop --pattern "*arm64.dmg"
# Simulate a download from the internet (sets the quarantine bit)
xattr -w com.apple.quarantine "0181;00000000;Safari;|com.apple.Safari" \
  cinna-desktop-*-arm64.dmg
open cinna-desktop-*-arm64.dmg
# Drag the .app to /Applications, launch it — should open with no Gatekeeper warning.
cd -
```

#### 7. Test auto-update BEFORE publishing the draft (recommended)

The draft is invisible to `electron-updater`, so existing installs won't try to pull it until you publish. To preview the upgrade path safely:

1. Temporarily flip the draft to a public release: `gh release edit "$VERSION" --draft=false --repo opencinna/cinna-desktop`
2. Launch a previous-version install of Cinna Desktop.
3. Open the in-app logs overlay (`Cmd+\``) → filter for scope `updater`.
4. Watch for: `checking for update` → `update available: ${version}` → `download X%` → `update downloaded`.
5. Confirm the relaunch. An install at 0.5.3 or earlier opens the "Update ready" dialog by itself; later ones open nothing when the download finishes and only show the ready badge (sidebar footer, or the top bar with the sidebar hidden), so click it and choose **Restart now** — see [Auto-Update](../auto_update/auto_update.md).

6. **Releases with a vault change (guest or helper):** on the previous installed release, make a vault agent with a file in it, update to the draft, unlock with Touch ID, and confirm the file is there and a turn runs. It is the only end-to-end check of the release helper with the real keychain and Secure Enclave key; `make vault-upgrade-smoke` runs the test flavor only.

If something's wrong, immediately flip back to draft (`--draft=true`) — installed clients that already saw the public release will continue, but new ones won't.

For a typical patch release where you're confident, you can skip this step.

#### 8. Write release notes and publish

Do this only once the Linux assets have landed on the draft (step 5).

```bash
# Pull commits since the previous tag, format them, and use gh to set the body:
PREV_TAG=$(gh release list --repo opencinna/cinna-desktop --limit 2 --json tagName --jq '.[1].tagName')
NOTES=$(git log --pretty="- %s" "$PREV_TAG..HEAD" -- . ':!docs/' ':!**/CLAUDE.md')

gh release edit "$VERSION" --repo opencinna/cinna-desktop \
  --notes "$NOTES" \
  --draft=false
```

`$NOTES` includes the `npm version` bump commit (a bare `X.Y.Z` line) — drop it before publishing.

Or edit notes in the GitHub web UI: https://github.com/opencinna/cinna-desktop/releases → click the draft → write notes → Publish release.

Done. Installed clients on a previous version will pick up the new release on next launch or within 6 hours of running.

#### 9. Clean up

Once the release is public and the auto-update check in step 7 (or a first install) went through:

```bash
# Local build output: the signed artifacts are on GitHub now
rm -rf dist
# Agent Vault leftovers: dev/release guest images, the release helper, the signed dev Electron copy
make vault-clean
make vault-helper          # back to the test helper for the unattended lanes (or make vault-dev-restart)
# A bare-Mac run, if you did one, leaves VMs behind
make bare-mac-clean

# No draft may be left for any tag (an aborted run leaves one): list drafts, delete stale ones by id
gh api repos/opencinna/cinna-desktop/releases --jq '.[] | select(.draft) | "\(.id) \(.tag_name) assets=\(.assets|length)"'
# gh api -X DELETE repos/opencinna/cinna-desktop/releases/<id>
```

What stays on GitHub:

- **Published releases are kept.** electron-updater's differential download reads the installed version's `.blockmap` from that version's release; deleting old releases turns every update from those versions into a full download, and leaves no way back for a user who needs an older build.
- **Never delete a release that hosts Agent Vault guest assets** the current `RUNTIME_PINS.vaultGuest` names, nor one an app version still in use pins: that app could no longer download its guest and create a vault. The release that first shipped a guest keeps those assets for as long as any pin names it.
- **Replacing a bad asset** goes through `gh release delete-asset` and a fresh upload into the same release, never a second release for the same tag.

On users' Macs there is nothing to clean: the app deletes guest images it no longer pins at start (see [Agent Vault helper and guest image](#agent-vault-helper-and-guest-image)), and electron-updater replaces its own download cache.

#### Linux build details

When you push the `v*` tag in step 4, the workflow `.github/workflows/release-linux.yml` triggers automatically on `ubuntu-latest` and:

- Runs `npm ci` (which installs `linux-x64` native binaries for `better-sqlite3` and friends).
- Runs `npm run test:packaging` — dependency/build-hook and environment regressions.
- Runs `npm run release:linux` — builds `.AppImage` and `.deb`, plus `latest-linux.yml` for auto-update; the hooks prepare target Canvas payloads and discover/validate the shipped dependency trees, while native addons rebuild for the target.
- Uploads them to the **same draft release** the macOS build created.

The Linux `x64` build target uses format-specific architecture names in artifacts: `x86_64` for AppImage and `amd64` for deb. Check actual filenames in `latest-linux.yml` and the release assets rather than assuming the target spelling is preserved.

The workflow does not run `test:packaged:acp`, `test:packaged:main` or the full E2E suite. Runtime smoke checks remain separate manual verification on a compatible host.

Watch progress at https://github.com/opencinna/cinna-desktop/actions. Typical runtime: 5–8 min.

If you need to re-run the Linux build for an existing tag (e.g. CI flaked, or the tag predates the workflow), trigger it manually. The `ref` input is optional — defaults to `main`:

```bash
# Build from the latest main
gh workflow run release-linux.yml --repo opencinna/cinna-desktop

# Or build from a specific tag (must contain the release:linux script — v0.1.3+)
gh workflow run release-linux.yml --repo opencinna/cinna-desktop -f ref=v0.1.3
```

After Linux finishes uploading, the draft will contain both macOS and Linux assets — that's the right moment to write release notes and publish (step 8).

> **Linux auto-update caveats**
> - **AppImage**: `electron-updater` works fully. The downloaded AppImage replaces the running one in-place via the `APPIMAGE` env var. Users must run from the AppImage (not extract it).
> - **deb**: NO auto-update — `electron-updater` doesn't drive `apt`. `.deb` users have to install new versions manually. Document this on the download page if you ship `.deb`.

---

> **`notarize:dmgs` in a release runs as [step 3a](#3a-notarize-and-staple-the-dmgs-before-publishing), never alone.** Stapling changes each DMG's bytes, so running it without that step's blockmap and manifest rebuild and re-upload leaves the draft with unstapled DMGs, or with a `latest-mac.yml` whose DMG hashes no longer match.

### Recovery: things that can go wrong

**`npm version` refuses with "working directory not clean"**

```bash
# Stash whatever's lying around
git stash
npm version <bump>
git stash pop   # bring it back after
```

Or: commit the work-in-progress, *then* run `npm version`.

**`release:mac` failed partway through, leaving a half-uploaded GitHub release**

```bash
VERSION="v$(node -p "require('./package.json').version")"
# Delete the draft and the tag, fix the issue, rerun release:mac
gh release delete "$VERSION" --repo opencinna/cinna-desktop --yes --cleanup-tag
git tag -d "$VERSION"
# Optional: rollback the version-bump commit if you also want to retry with a fresh bump
git reset --hard HEAD~1
```

After fixing the cause, restart from step 2.

**`release-draft: vX.Y.Z has 2 drafts (…)` stops the build**

The tag already has more than one draft, usually left over from a release before the fix. List them with the step 6 `gh api …/releases` line, keep the one with the most assets (none, if neither has any) and delete the others with `gh api -X DELETE repos/opencinna/cinna-desktop/releases/<id>`, then rerun `release:mac`; it uploads into the draft that is left, replacing any asset already there. The Linux workflow stops on the same message, so do this before pushing the tag.

**Released a broken version that's auto-updating users**

Don't unpublish — `electron-updater` clients that already saw the manifest may already be downloading it, and a missing release URL produces error logs rather than a rollback.

Instead, **ship a hotfix immediately**:
1. Fix the bug on `main`.
2. `npm version patch` (e.g. `0.2.0` → `0.2.1`).
3. Run the full release flow.
4. Clients on the broken `0.2.0` will pick up `0.2.1` on their next check.

For a truly catastrophic release (won't launch at all → can't run auto-update from inside the broken app), you'd need to publish a download-page message asking users to manually reinstall. Worth keeping a small static landing page that links to the latest release as a fallback.

**Lost `~/.cinna-desktop-signing.env` (machine reformat / new dev machine)**

You need:
- The Developer ID Application cert + private key. If you exported a `.p12` backup, restore it via Keychain Access. If not, revoke the old cert and follow section 2 to issue a new one.
- The Apple ID, app-specific password (regenerate at https://account.apple.com), and Team ID.
- A GitHub PAT with `repo` scope.

Recreate the env file from section 5.

**Linux GitHub Actions build failed**

The macOS draft is already on GitHub but Linux assets are missing. Inspect the run:

```bash
gh run list --repo opencinna/cinna-desktop --workflow=release-linux.yml --limit 5
gh run view <run-id> --repo opencinna/cinna-desktop --log-failed
```

Common causes:
- **`npm error Missing script: release:linux`** — the tag predates the script being added. Either dispatch the workflow with `-f ref=main` (uses current main) or skip Linux for that release.
- **`startup_failure` with no steps**: usually a transient GitHub Actions issue. Re-dispatch the workflow.
- **`electron-builder` upload fails with 422 Validation Failed**: the asset already exists in the release. Delete it from the GH Releases page or `gh release delete-asset` first, then re-dispatch.
- **`better-sqlite3` build error** during `npm ci`: a native dep changed and no linux prebuild exists yet. Pin to the previous version of the offending dep or wait for an upstream prebuild.

Re-trigger after fixing:
```bash
gh workflow run release-linux.yml --repo opencinna/cinna-desktop -f ref=v0.1.X
```

### What gets published

For each release, GitHub Releases will hold:

**macOS** (uploaded by local `npm run release:mac`):
- `cinna-desktop-${version}-x64.dmg` + `.blockmap`
- `cinna-desktop-${version}-arm64.dmg` + `.blockmap`
- `latest-mac.yml` — auto-update manifest for `electron-updater`

**Linux** (uploaded by the `release-linux.yml` GitHub Actions workflow):
- `cinna-desktop-${version}-x86_64.AppImage`
- `cinna-desktop-${version}-amd64.deb`
- `latest-linux.yml` — auto-update manifest (only AppImage uses it)

**Agent Vault guest** (only on the release that first ships a guest version; uploaded by hand after `release:mac`, see [Agent Vault in a release](#agent-vault-in-a-release)):
- `vault-guest-<guest>-Image`, `vault-guest-<guest>-initrd.img`, `vault-guest-<guest>-rootfs.img`, `vault-guest-<guest>.lock.json`

The `.blockmap` files (macOS only currently) enable **differential downloads** — a user updating from 0.1.0 to 0.1.1 typically transfers ~5–20 MB instead of the full ~130 MB. Linux AppImage updates download the full new AppImage.

### How the in-app update works

`src/main/host/desktop/updater.ts` runs `autoUpdater.checkForUpdates()`:
- On every app launch (after the main window is created).
- Every 6 hours while the app is running.

When an update is available, it auto-downloads in the background. When the download is complete, a native dialog asks the user "Restart now / Later". Choosing Later → the update installs silently when the app next quits (`autoInstallOnAppQuit: true`).

Auto-update only runs in production builds (`is.dev` guard) — `npm run dev` will never trigger it.

**Platform behavior:**
- **macOS:** `electron-updater` reads `latest-mac.yml`, downloads the matching `.dmg` (with blockmap-driven differential download), verifies code signature against the running app's Developer ID, and applies on quit.
- **Linux AppImage:** `electron-updater` reads `latest-linux.yml`, downloads the new AppImage, verifies sha512, and replaces the running AppImage in-place using the `APPIMAGE` env var that AppImage sets at launch. Requires the user to actually run the `.AppImage` (not extracted).
- **Linux deb:** no auto-update. The `.deb` is a one-time install via `apt`; users get new versions by manually re-downloading.

### Verifying auto-update works

After publishing release `0.1.1` while running `0.1.0`:

1. Launch the installed `0.1.0` app.
2. Open the in-app logs overlay (`Cmd+\``) and watch the `updater` scope:
   - `checking for update` → `update available: 0.1.1` → `download X.X%` → `update downloaded: 0.1.1 — prompting user`
3. The "Update ready" dialog appears.
4. Choose Restart → the app relaunches as `0.1.1`.

### Trust model

- **macOS:** `electron-updater` verifies each downloaded DMG is signed by the **same Developer ID** as the currently-running app. An attacker who compromises the GitHub Release cannot push a malicious update without your Developer ID private key. This is why macOS auto-update requires code signing AND notarization (both of which we have).
- **Linux AppImage:** verified via SHA-512 hash in `latest-linux.yml`. No OS-level code signing — the trust anchor is HTTPS + the integrity of GitHub Releases. An attacker who gained write access to the release could push a malicious AppImage; the user's only defense is checksum-on-publish.
- **GitHub Actions builds (Linux):** the workflow uses `${{ secrets.GITHUB_TOKEN }}`, which is scoped to the repo and rotated per run. Compromise surface is the repo's collaborator set + Actions secrets.

## Troubleshooting

### Signing identity problems

| Symptom | Likely cause |
|---|---|
| `0 valid identities found` but cert IS visible in Keychain Access | Missing Apple intermediate cert. Install **Developer ID - G2** from https://www.apple.com/certificateauthority/. See section 3a. |
| `0 valid identities found` AND cert not listed by `find-identity -p codesigning` | Private key missing on this machine. Either the CSR was generated on another Mac, or the cert was imported without a paired key. Regenerate the CSR on THIS Mac. |
| Keychain Access shows "This certificate has not been verified by a third party" red badge | Cosmetic only. Trust the output of `security find-identity -v -p codesigning`. Do NOT manually set trust to "Always Trust" — that breaks signing. |
| `Error: No identity found` during build | `security find-identity -v -p codesigning` shows nothing → cert not installed, wrong Keychain, or chain incomplete. |

### Notarization problems

| Symptom | Likely cause |
|---|---|
| Build hangs at "notarizing" for >30 min | Notary service backlog. Check status at https://developer.apple.com/system-status/. |
| Notary returns `Invalid` | Run `xcrun notarytool log <submission-id> --apple-id ... --team-id ... --password ...` — usually a missing entitlement or an unsigned helper binary in `node_modules`. |
| App launches but crashes immediately when downloaded | Hardened runtime is on but an entitlement is missing. Edit `build/entitlements.mac.plist`. |
| `spctl` says "source=Unnotarized Developer ID" | Signing worked, notarization didn't — check env vars (`APPLE_ID`, `APPLE_APP_SPECIFIC_PASSWORD`, `APPLE_TEAM_ID`) are present in the build shell. |
| `xcrun stapler validate <dmg>` says "does not have a ticket stapled to it" but the `.app` inside is fine | electron-builder didn't submit the DMG for notarization (only the `.app`). Run [step 3a](#3a-notarize-and-staple-the-dmgs-before-publishing) (for a local build, `npm run notarize:dmgs` alone). |
| `xcrun stapler staple <dmg>` fails with "CloudKit query ... Record not found" | The DMG itself has never been submitted to Apple notary. You can't staple a ticket that doesn't exist — submit via `xcrun notarytool submit` first. |

### electron-builder packaging problems

For missing ACP dependencies, pre-`initialize` module failures and native/parser smoke failures, see [Packaged runtime diagnosis](packaged_runtime.md#diagnosing-a-failure). Check the requiring package and shipped tree before clearing caches: a required peer omitted by production collection cannot be fixed with an unpack pattern alone.

| Symptom | Likely cause |
|---|---|
| `ENOENT: no such file or directory, rename '...Electron.app/Contents/MacOS/Electron' -> '...Cinna Desktop'` | Stale/corrupt Electron download in the electron-builder cache. Fix: see "Recovering from a failed build" below. |
| `npm error code ELSPROBLEMS / missing: @emnapi/...` warnings during packaging | **Cosmetic** — Tailwind v4's `@tailwindcss/oxide-wasm32-wasi` package declares optional sub-deps that npm doesn't install on macOS. Same for `lightningcss-*` platform binaries. These are non-fatal noise from electron-builder's `npm ls` scan. Ignore unless the build actually fails. |
| `duplicate dependency references` warnings | Cosmetic. Just npm tree quirks. |

### Recovering from a failed build

When in doubt, nuke the caches and try again. Order of escalation:

```bash
# 1. Wipe local build artifacts (cheap, always do this between attempts)
rm -rf dist out

# 2. Wipe electron-builder caches (fixes ENOENT rename / corrupt Electron binary)
rm -rf ~/Library/Caches/electron ~/Library/Caches/electron-builder

# 3. Repair node_modules (fixes ELSPROBLEMS / missing transitive optionals)
npm install

# 4. Retry
source ~/.cinna-desktop-signing.env
npm run build:mac
```

A clean re-run will redownload Electron (~120 MB per arch from GitHub Releases) — slow but reliable. Subsequent builds reuse the freshly-cached binaries.

## What changed in this repo

- `electron-builder.yml`:
  - `appId: io.opencinna.desktop`, `productName: Cinna Desktop`
  - `mac.hardenedRuntime: true`, `mac.notarize: true`
  - `mac.target: [dmg, zip] x [x64, arm64]` — DMG for user downloads, ZIP for `electron-updater`. **The ZIP is mandatory:** without it `MacUpdater` throws `ZIP file not provided` on every check and auto-update breaks for all existing installs. `latest-mac.yml` must list the `.zip` URLs.
  - `dmg.artifactName` includes `${arch}` so x64/arm64 artifacts don't collide
  - `linux.target: [AppImage, deb] x64` — Linux packaging (x64 only for now)
  - `appImage.artifactName` / `deb.artifactName` include `${arch}` and `${ext}`
  - `publish: github (owner: opencinna, repo: cinna-desktop, releaseType: draft)` — uploads go to a draft release for review
- `package.json`:
  - `author`, `homepage`, `description` populated (electron-builder uses these for app metadata / copyright / linux package metadata)
  - `build:mac`, `build:mac:unsigned` — local macOS builds (no upload)
  - `notarize:dmgs` — notarize and staple the DMG containers in `dist/`; in a release it runs as [step 3a](#3a-notarize-and-staple-the-dmgs-before-publishing), with the blockmap/manifest rebuild and re-upload
  - `release:mac` — local macOS build + sign + notarize + upload draft. Needs Apple env vars + `GH_TOKEN`.
  - `release:mac`, `release:linux` and `release:all` first run `scripts/release-draft.cjs`, which creates the version's draft (or reuses the only one) so electron-builder cannot split the upload across two drafts — see [step 3](#3-build-sign-notarize-upload).
  - `release:linux` — Linux AppImage + deb build + upload draft. Designed for CI; can also run locally on Linux/Docker.
  - `release:all` — both platforms in one invocation, on a Mac: the macOS package requires the [voice input helper](#voice-input-helper), which only a Mac can build.
  - Added runtime dep `electron-updater`.
- `src/main/host/desktop/updater.ts`: auto-update wire-up. Checks on launch + every 6h, prompts user on `update-downloaded`, installs on quit. Dev-mode guard via `is.dev`.
- `src/main/index.ts`: calls `initAutoUpdater()` after `createWindow()`. Loads dock icon from `resources/cinna-desktop-icon.png`.
- `.github/workflows/release-linux.yml`: triggers on `v*` tag push or manual dispatch. Runs on `ubuntu-latest`, tests the packaging guard/environment fixtures, then calls `npm run release:linux` with the auto-provided `GITHUB_TOKEN`. Appends Linux assets to the same draft release the macOS build created; runtime smoke commands are manual.
- `build/entitlements.mac.plist`: JIT, unsigned exec memory and dyld env vars for Electron under the hardened runtime, plus `com.apple.security.automation.apple-events` ([Open in tools](../../agents/local_agents/open_in_tools_tech.md)) and `com.apple.security.device.audio-input` ([voice input](#voice-input-helper)).
