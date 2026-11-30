// Build a signed, notarized, distribution-ready macOS bundle of Local Brain.
//
// Usage:
//   pnpm release:macos                Signed + notarized build, then verify
//   pnpm release:macos setup          Store notarization credentials (one-time)
//   pnpm release:macos setup-updater  Generate the auto-update signing keypair (one-time)
//   pnpm release:macos verify         Re-run Gatekeeper checks on existing bundles
//   pnpm release:macos publish        Build, then upload the DMG + updater artifacts to a new GitHub release
//   pnpm release:macos --no-notarize  Signed-only build (won't pass Gatekeeper elsewhere)
//
// Signing configuration is intentionally not committed - contributors must be
// able to build without Local Brain's certificate. The Developer ID identity is
// auto-detected from the login keychain and notarization credentials come from
// the keychain item created by `setup`. Environment variables override
// auto-detection (what CI should use): APPLE_SIGNING_IDENTITY, plus either
// APPLE_ID/APPLE_PASSWORD/APPLE_TEAM_ID or the App Store Connect key trio
// APPLE_API_KEY/APPLE_API_ISSUER/APPLE_API_KEY_PATH.
//
// Full procedure and troubleshooting: docs/macos-distribution.md

import { execFileSync, spawnSync } from 'node:child_process'
import { randomBytes } from 'node:crypto'
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import { basename, dirname, join } from 'node:path'
import { createInterface } from 'node:readline/promises'
import { setTimeout as sleep } from 'node:timers/promises'
import { fileURLToPath, pathToFileURL } from 'node:url'

const KEYCHAIN_SERVICE = 'local-brain-notary'
const UPDATER_KEYCHAIN_SERVICE = 'local-brain-updater'
const APP_SPECIFIC_PASSWORD_URL = 'https://account.apple.com'

const here = dirname(fileURLToPath(import.meta.url))
const appDir = join(here, '..')
const repoRoot = join(here, '..', '..', '..')

function log(message) {
  console.log(`release-macos: ${message}`)
}

function fail(message) {
  console.error(`release-macos: error: ${message}`)
  process.exit(1)
}

function capture(command, args, options = {}) {
  return execFileSync(command, args, { encoding: 'utf8', ...options })
}

/** Run a command and return { status, output } with stdout+stderr combined. */
function run(command, args) {
  const result = spawnSync(command, args, { encoding: 'utf8' })
  return { status: result.status, output: `${result.stdout ?? ''}${result.stderr ?? ''}` }
}

/**
 * Resolve the Developer ID Application identity: APPLE_SIGNING_IDENTITY wins,
 * otherwise the login keychain is searched. Fails with remediation if absent.
 */
function findSigningIdentity() {
  if (process.env.APPLE_SIGNING_IDENTITY) return process.env.APPLE_SIGNING_IDENTITY

  const { output } = run('security', ['find-identity', '-v', '-p', 'codesigning'])
  const identities = [
    ...new Set([...output.matchAll(/"(Developer ID Application: [^"]+)"/g)].map((match) => match[1])),
  ]
  if (identities.length === 0) {
    fail(
      'no "Developer ID Application" certificate found in the keychain.\n' +
        '  Distribution outside the App Store requires one (created by the Apple Developer\n' +
        '  Account Holder at https://developer.apple.com/account/resources/certificates).\n' +
        '  For an unsigned local build, use `pnpm tauri build` instead.',
    )
  }
  if (identities.length > 1) {
    log(`multiple Developer ID identities found; using "${identities[0]}" (override with APPLE_SIGNING_IDENTITY)`)
  }
  return identities[0]
}

/**
 * Resolve the notarization team ID: APPLE_TEAM_ID wins, otherwise it's
 * extracted from an identity like "... (789ULN5MZB)". Only called by the
 * credential paths that actually need a team ID, so bare identities work
 * with --no-notarize and API-key notarization.
 */
function resolveTeamId(identity) {
  if (process.env.APPLE_TEAM_ID) return process.env.APPLE_TEAM_ID
  const teamId = identity.match(/\(([0-9A-Z]{10})\)$/)?.[1]
  if (!teamId) fail(`could not extract a team ID from identity "${identity}" - set APPLE_TEAM_ID explicitly`)
  return teamId
}

/** Read the Apple ID + app-specific password stored by `setup`, or null. */
function readKeychainCredentials() {
  const meta = run('security', ['find-generic-password', '-s', KEYCHAIN_SERVICE])
  if (meta.status !== 0) return null
  const account = meta.output.match(/"acct"<blob>="([^"]+)"/)?.[1]
  const password = run('security', ['find-generic-password', '-s', KEYCHAIN_SERVICE, '-w'])
  if (!account || password.status !== 0) return null
  return { account, password: password.output.trim() }
}

/**
 * Resolve notarization credentials in precedence order: App Store Connect API
 * key env vars, Apple ID env vars, then the keychain item from `setup`.
 * Returns { buildEnv, notarytoolArgs, source } or null when nothing is found.
 * buildEnv is merged into `tauri build`'s environment (Tauri notarizes the
 * .app itself); notarytoolArgs are used for the separate DMG submission.
 */
function resolveNotaryCredentials(identity) {
  const { APPLE_API_KEY, APPLE_API_ISSUER, APPLE_API_KEY_PATH, APPLE_ID, APPLE_PASSWORD } = process.env

  if (APPLE_API_KEY && APPLE_API_ISSUER) {
    if (!APPLE_API_KEY_PATH) fail('APPLE_API_KEY is set but APPLE_API_KEY_PATH (path to the .p8 file) is not')
    return {
      buildEnv: {},
      notarytoolArgs: ['--key', APPLE_API_KEY_PATH, '--key-id', APPLE_API_KEY, '--issuer', APPLE_API_ISSUER],
      source: 'App Store Connect API key (environment)',
    }
  }

  if (APPLE_ID && APPLE_PASSWORD) {
    const teamId = resolveTeamId(identity)
    return {
      buildEnv: { APPLE_TEAM_ID: teamId },
      notarytoolArgs: ['--apple-id', APPLE_ID, '--password', APPLE_PASSWORD, '--team-id', teamId],
      source: `Apple ID ${APPLE_ID} (environment)`,
    }
  }

  const stored = readKeychainCredentials()
  if (!stored) return null
  const teamId = resolveTeamId(identity)
  return {
    buildEnv: { APPLE_ID: stored.account, APPLE_PASSWORD: stored.password, APPLE_TEAM_ID: teamId },
    notarytoolArgs: ['--apple-id', stored.account, '--password', stored.password, '--team-id', teamId],
    source: `Apple ID ${stored.account} (keychain item "${KEYCHAIN_SERVICE}")`,
  }
}

/**
 * Resolve the Tauri updater signing key (minisign - distinct from Apple
 * signing). Environment wins (CI: TAURI_SIGNING_PRIVATE_KEY or ..._PATH),
 * then the keychain item created by `setup-updater` (the key file,
 * base64-wrapped so the blob survives the keychain round-trip). Returns
 * { env, source } to merge into the build environment, or null.
 */
function resolveUpdaterSigningEnv() {
  const password = process.env.TAURI_SIGNING_PRIVATE_KEY_PASSWORD ?? ''
  if (process.env.TAURI_SIGNING_PRIVATE_KEY || process.env.TAURI_SIGNING_PRIVATE_KEY_PATH) {
    return { env: { TAURI_SIGNING_PRIVATE_KEY_PASSWORD: password }, source: 'environment' }
  }
  const stored = run('security', ['find-generic-password', '-s', UPDATER_KEYCHAIN_SERVICE, '-w'])
  if (stored.status !== 0) return null
  return {
    env: {
      TAURI_SIGNING_PRIVATE_KEY: Buffer.from(stored.output.trim(), 'base64').toString('utf8'),
      TAURI_SIGNING_PRIVATE_KEY_PASSWORD: password,
    },
    source: `keychain item "${UPDATER_KEYCHAIN_SERVICE}"`,
  }
}

/**
 * The architecture segment of the host triple (e.g. "aarch64"). Taken from
 * rustc - the same source Tauri names bundle artifacts from - rather than
 * process.arch, which diverges when Node runs under Rosetta.
 */
function hostArch() {
  const arch = capture('rustc', ['-vV']).match(/^host: (\S+)/m)?.[1]?.split('-')[0]
  if (!arch) fail('could not determine the host triple from rustc -vV')
  return arch
}

/** Parse tauri.conf.json - the source of truth for the bundle name and version. */
function readTauriConf() {
  return JSON.parse(readFileSync(join(appDir, 'src-tauri', 'tauri.conf.json'), 'utf8'))
}

/** Derive bundle output paths from tauri.conf.json and cargo's target dir. */
function bundlePaths() {
  const conf = readTauriConf()
  const metadata = JSON.parse(
    capture('cargo', ['metadata', '--format-version', '1', '--no-deps'], { cwd: repoRoot }),
  )
  const arch = hostArch()
  const bundleDir = join(metadata.target_directory, 'release', 'bundle')
  return {
    app: join(bundleDir, 'macos', `${conf.productName}.app`),
    dmg: join(bundleDir, 'dmg', `${conf.productName}_${conf.version}_${arch}.dmg`),
    // The auto-update payload (when built with an updater key): the archive
    // the installed app downloads, and its minisign signature.
    updaterArchive: join(bundleDir, 'macos', `${conf.productName}.app.tar.gz`),
    updaterSignature: join(bundleDir, 'macos', `${conf.productName}.app.tar.gz.sig`),
  }
}

/** Match GitHub's release-asset rewrite for uploaded file names. */
export function githubAssetName(fileName) {
  return fileName.replace(/ /g, '.')
}

/** Build the static Tauri updater manifest for one macOS artifact. */
export function createUpdaterManifest({
  version,
  signature,
  slug,
  tag,
  updaterArchive,
  pubDate = new Date().toISOString(),
  arch = hostArch(),
}) {
  const assetName = githubAssetName(basename(updaterArchive))
  return {
    version,
    pub_date: pubDate,
    platforms: {
      [`darwin-${arch}`]: {
        signature,
        url: `https://github.com/${slug}/releases/download/${tag}/${assetName}`,
      },
    },
  }
}

/** Project a GitHub asset URL onto its final tagged release URL. */
export function releaseAssetUrlForTag({ assetUrl, tag }) {
  let url
  try {
    url = new URL(assetUrl)
  } catch {
    return null
  }
  if (
    url.origin !== 'https://github.com' ||
    url.username ||
    url.password ||
    url.search ||
    url.hash ||
    !tag ||
    tag.includes('/')
  ) {
    return null
  }

  const parts = url.pathname.split('/')
  if (
    parts.length !== 7 ||
    parts[0] !== '' ||
    !parts[1] ||
    !parts[2] ||
    parts[3] !== 'releases' ||
    parts[4] !== 'download' ||
    !parts[5] ||
    !parts[6]
  ) {
    return null
  }

  const [, owner, repo, , , , assetName] = parts
  let sourceTag
  try {
    sourceTag = decodeURIComponent(parts[5])
  } catch {
    return null
  }
  const isDraftTag = sourceTag.startsWith('untagged-') && sourceTag.length > 'untagged-'.length
  if (sourceTag !== tag && !isDraftTag) return null

  return `https://github.com/${owner}/${repo}/releases/download/${tag}/${assetName}`
}

/** Return manifest payload URLs that do not match an uploaded release asset. */
export function missingUpdaterAssetUrls({ manifest, assetUrls, tag }) {
  // Draft assets use a temporary `untagged-*` release segment. Canonicalize
  // only that location while preserving GitHub's exact repo and asset name.
  const publishedUrls = new Set(
    assetUrls
      .map((assetUrl) => releaseAssetUrlForTag({ assetUrl, tag }))
      .filter((assetUrl) => assetUrl !== null),
  )
  return Object.values(manifest.platforms)
    .map((platform) => platform.url)
    .filter((url) => !publishedUrls.has(url))
}

/**
 * Write the updater manifest next to the bundle and return its path. The
 * committed updater endpoint resolves `releases/latest/download/latest.json`,
 * so every published release must carry this file - it is how installed apps
 * discover the new version and verify its minisign-signed payload. The asset
 * is served from the public `releases/download/<tag>/<archive>` URL, which the
 * Tauri updater fetches directly now that the repo is public (no auth headers
 * or GitHub API asset proxying required).
 */
function writeUpdaterManifest({ version, tag }) {
  const { updaterArchive, updaterSignature } = bundlePaths()
  const slug = capture('gh', ['repo', 'view', '--json', 'nameWithOwner', '-q', '.nameWithOwner']).trim()
  const manifest = createUpdaterManifest({
    version,
    signature: readFileSync(updaterSignature, 'utf8').trim(),
    slug,
    tag,
    updaterArchive,
  })
  const manifestPath = join(dirname(updaterArchive), 'latest.json')
  writeFileSync(manifestPath, `${JSON.stringify(manifest, null, 2)}\n`)
  return manifestPath
}

/** Confirm GitHub uploaded every asset referenced by the updater manifest. */
function verifyReleaseUpdaterAssets({ tag, manifestPath }) {
  const manifest = JSON.parse(readFileSync(manifestPath, 'utf8'))
  const assets = JSON.parse(capture('gh', ['release', 'view', tag, '--json', 'assets', '-q', '.assets']))
  const assetNames = new Set(assets.map((asset) => asset.name))
  if (!assetNames.has(basename(manifestPath))) {
    fail(`${tag} is missing ${basename(manifestPath)}`)
  }

  const missingUrls = missingUpdaterAssetUrls({
    manifest,
    assetUrls: assets.map((asset) => asset.url),
    tag,
  })
  if (missingUrls.length > 0) {
    fail(`${tag} updater manifest references missing release asset(s):\n  ${missingUrls.join('\n  ')}`)
  }
  log(`verified ${tag} updater manifest against uploaded release assets`)
}

/**
 * Build the pnpm args for `tauri build`. Passes `--bundles app` so Tauri
 * builds, signs, notarizes, and staples the `.app` (and generates updater
 * artifacts when configured) without invoking its brittle `bundle_dmg.sh`.
 */
export function createTauriBuildArgs({ hasUpdater = false } = {}) {
  const args = ['tauri', 'build', '--bundles', 'app']
  if (hasUpdater) {
    args.push('--config', JSON.stringify({ bundle: { createUpdaterArtifacts: true } }))
  }
  return args
}

/**
 * Compute the writable DMG size in MiB with 2x headroom plus 32 MiB margin.
 * `hdiutil` can under-size compressed images built straight from a folder, so
 * we build an oversized writable UDRW image first and convert it to UDZO.
 */
export function computeDmgSizeMb(usedKb) {
  if (typeof usedKb !== 'number' || !Number.isFinite(usedKb) || usedKb <= 0) {
    throw new Error(`invalid staging directory size in KiB: ${String(usedKb)}`)
  }
  return Math.ceil(usedKb / 1024) * 2 + 32
}

/**
 * Build `codesign` arguments for signing a release artifact with an optional
 * temporary keychain path.
 */
export function createCodesignArgs({ identity, keychain = null, target }) {
  const args = ['--force', '--sign', identity, '--timestamp']
  if (keychain) {
    args.push('--keychain', keychain)
  }
  args.push(target)
  return args
}

/**
 * Run `hdiutil` up to `maxAttempts` times (default 3) with linear backoff
 * (`attempt * 5000` ms). On macOS CI runners, `hdiutil` occasionally fails
 * transiently with "Resource busy" while the system still holds an image.
 */
export async function runHdiutil(
  args,
  {
    maxAttempts = 3,
    execHdiutil = (hdiutilArgs) => spawnSync('hdiutil', hdiutilArgs, { stdio: 'inherit' }),
    delay = sleep,
    onLog = log,
  } = {},
) {
  if (!Number.isInteger(maxAttempts) || maxAttempts < 1) {
    throw new Error(`maxAttempts must be a positive integer, got ${String(maxAttempts)}`)
  }
  const subcommand = args[0] ?? 'hdiutil'
  for (let attempt = 1; attempt <= maxAttempts; attempt++) {
    const result = await execHdiutil(args)
    if (result.status === 0) {
      return
    }
    const reason = result.error
      ? result.error.message
      : result.signal
        ? `signal ${result.signal}`
        : `exit code ${result.status}`
    if (attempt === maxAttempts) {
      throw new Error(`hdiutil ${subcommand} failed after ${maxAttempts} attempts (${reason})`)
    }
    const waitMs = attempt * 5000
    onLog(`hdiutil ${subcommand} failed (${reason}), retrying in ${waitMs / 1000}s`)
    await delay(waitMs)
  }
}

/**
 * Resolve CI signing certificate environment variables. Returns `null` when
 * both are unset (local macOS builds use the login keychain), returns
 * `{ certificate, password }` when both are set, and throws if only one is set.
 */
export function resolveSigningCertificateEnv(env = process.env) {
  const certificate = env.APPLE_CERTIFICATE ?? ''
  const password = env.APPLE_CERTIFICATE_PASSWORD ?? ''
  if (!certificate && !password) return null
  if (!certificate) {
    throw new Error('APPLE_CERTIFICATE_PASSWORD is set without APPLE_CERTIFICATE')
  }
  if (!password) {
    throw new Error('APPLE_CERTIFICATE is set without APPLE_CERTIFICATE_PASSWORD')
  }
  return { certificate, password }
}

/**
 * Format a single command line for `security -i` (stdin mode) so secrets
 * such as keychain and `.p12` passphrases never appear in process argv.
 * Rejects CR, LF, and NUL characters that could split commands on stdin.
 */
export function formatSecurityInteractiveCommand(args) {
  if (!Array.isArray(args) || args.length === 0) {
    throw new Error('security interactive command requires at least one argument')
  }
  return args
    .map((arg) => {
      const value = String(arg)
      if (value.includes('\r') || value.includes('\n') || value.includes('\0')) {
        throw new Error('security interactive command arguments cannot contain CR, LF, or NUL')
      }
      return `"${value.replace(/([\\"])/g, '\\$1')}"`
    })
    .join(' ')
}

/** Run one `security` subcommand via stdin (`security -i`) so secrets stay out of argv. */
function runSecurityInteractive(args) {
  const input = `${formatSecurityInteractiveCommand(args)}\n`
  const result = spawnSync('security', ['-i'], { encoding: 'utf8', input })
  return { status: result.status, output: `${result.stdout ?? ''}${result.stderr ?? ''}` }
}

/**
 * Import `APPLE_CERTIFICATE` into a temporary keychain for signing steps that
 * run after Tauri deletes its own temporary keychain. When the CI certificate
 * environment variables are unset, fall back to the default login keychain.
 */
async function runWithSigningKeychain(tempDir, action) {
  const certEnv = resolveSigningCertificateEnv()
  if (!certEnv) {
    return await action(null)
  }

  const certificate = join(tempDir, 'certificate.p12')
  const keychain = join(tempDir, 'signing.keychain-db')
  const password = randomBytes(24).toString('hex')
  const searchList = run('security', ['list-keychains', '-d', 'user'])
  if (searchList.status !== 0) {
    throw new Error(`security list-keychains failed:\n${searchList.output.trim()}`)
  }
  const previous = [...searchList.output.matchAll(/"([^"]+)"/g)].map((match) => match[1])
  writeFileSync(certificate, Buffer.from(certEnv.certificate, 'base64'), { mode: 0o600 })

  // Pass secret-bearing subcommands over stdin (`security -i`) so neither
  // `APPLE_CERTIFICATE_PASSWORD` nor the temporary keychain password appears in argv.
  const steps = [
    { args: ['create-keychain', '-p', password, keychain], interactive: true },
    // Notarization or signing can outlast the default five-minute auto-lock.
    { args: ['set-keychain-settings', '-lut', '21600', keychain], interactive: false },
    { args: ['unlock-keychain', '-p', password, keychain], interactive: true },
    { args: ['list-keychains', '-d', 'user', '-s', keychain, ...previous], interactive: false },
    {
      args: ['import', certificate, '-k', keychain, '-P', certEnv.password, '-T', '/usr/bin/codesign'],
      interactive: true,
    },
    {
      args: ['set-key-partition-list', '-S', 'apple-tool:,apple:,codesign:', '-s', '-k', password, keychain],
      interactive: true,
    },
  ]

  let keychainCreated = false
  let searchListUpdated = false
  try {
    for (const { args, interactive } of steps) {
      const result = interactive ? runSecurityInteractive(args) : run('security', args)
      if (result.status !== 0) {
        throw new Error(`security ${args[0]} failed:\n${result.output.trim()}`)
      }
      if (args[0] === 'create-keychain') keychainCreated = true
      if (args[0] === 'list-keychains') searchListUpdated = true
    }
    return await action(keychain)
  } finally {
    if (searchListUpdated) {
      run('security', ['list-keychains', '-d', 'user', '-s', ...previous])
    }
    if (keychainCreated) {
      run('security', ['delete-keychain', keychain])
    }
    rmSync(certificate, { force: true })
  }
}

/**
 * Package the signed `.app` into a compressed, signed DMG without invoking
 * Tauri's Finder/AppleScript `bundle_dmg.sh` helper.
 */
async function createDmg({ app, dmg, identity }) {
  if (!existsSync(app)) {
    throw new Error(`app bundle missing after build - expected ${app}`)
  }
  // Remove any stale DMG from a previous run before building the new one.
  rmSync(dmg, { force: true })
  const tempDir = mkdtempSync(join(tmpdir(), 'local-brain-dmg-'))
  let completed = false
  try {
    const stagingDir = join(tempDir, 'dmg')
    const writableDmg = join(tempDir, 'writable.dmg')
    mkdirSync(stagingDir)

    log(`staging ${basename(app)} for DMG...`)
    const copy = spawnSync('ditto', [app, join(stagingDir, basename(app))], { stdio: 'inherit' })
    if (copy.status !== 0) {
      throw new Error(`ditto failed while staging ${basename(app)} (exit code ${copy.status})`)
    }
    symlinkSync('/Applications', join(stagingDir, 'Applications'))

    const usage = run('du', ['-sk', stagingDir])
    if (usage.status !== 0) {
      throw new Error(`du -sk failed for ${stagingDir}:\n${usage.output.trim()}`)
    }
    const usedKb = Number(usage.output.trim().split(/\s+/)[0])
    const sizeMb = computeDmgSizeMb(usedKb)
    const volumeName = basename(app, '.app')

    log(`creating ${basename(dmg)} (${sizeMb} MiB writable image)...`)
    await runHdiutil([
      'create',
      '-volname',
      volumeName,
      '-srcfolder',
      stagingDir,
      '-format',
      'UDRW',
      '-ov',
      '-size',
      `${sizeMb}m`,
      writableDmg,
    ])

    mkdirSync(dirname(dmg), { recursive: true })
    await runHdiutil(['convert', writableDmg, '-format', 'UDZO', '-imagekey', 'zlib-level=9', '-ov', '-o', dmg])

    log(`signing ${basename(dmg)}...`)
    await runWithSigningKeychain(tempDir, async (keychain) => {
      const args = createCodesignArgs({ identity, keychain, target: dmg })
      const sign = spawnSync('codesign', args, { stdio: 'inherit' })
      if (sign.status !== 0) {
        throw new Error(`codesign failed for ${basename(dmg)} (exit code ${sign.status})`)
      }
    })

    completed = true
  } finally {
    if (!completed) {
      rmSync(dmg, { force: true })
    }
    rmSync(tempDir, { recursive: true, force: true })
  }
}

/**
 * Notarize and staple the DMG. Tauri notarizes the .app during the build but
 * not the DMG wrapped around it afterwards; without its own ticket the DMG is
 * rejected by `spctl --type open` and downloads get Gatekeeper friction.
 */
function notarizeDmg(dmg, credentials) {
  log(`submitting ${basename(dmg)} to Apple's notary service (typically 1-10 minutes)...`)
  const submit = spawnSync(
    'xcrun',
    ['notarytool', 'submit', dmg, ...credentials.notarytoolArgs, '--wait', '--output-format', 'json'],
    { encoding: 'utf8' },
  )
  let verdict = {}
  try {
    verdict = JSON.parse(submit.stdout || '{}')
  } catch {
    // fall through to the failure path with whatever notarytool printed
  }
  if (submit.status !== 0 || verdict.status !== 'Accepted') {
    if (verdict.id) {
      log(`fetching notarization log for submission ${verdict.id}...`)
      const detail = run('xcrun', ['notarytool', 'log', verdict.id, ...credentials.notarytoolArgs])
      console.error(detail.output)
    } else {
      console.error(submit.stderr ?? '')
    }
    fail(`DMG notarization ${verdict.status ?? 'failed'}`)
  }
  log(`DMG notarization accepted (submission ${verdict.id}); stapling...`)
  execFileSync('xcrun', ['stapler', 'staple', dmg], { stdio: 'inherit' })
}

/** Assert one Gatekeeper/codesign check, failing loudly with its output. */
function expectCheck(description, command, args, expected) {
  const { output } = run(command, args)
  const passed = expected.every((needle) => output.includes(needle))
  if (!passed) fail(`${description} failed:\n${output.trim()}`)
  log(`${description}: ok`)
}

/** Verify the built bundles match the expected distribution state. */
function verify({ notarized }) {
  const { app, dmg } = bundlePaths()
  if (!existsSync(app)) fail(`${app} does not exist - run \`pnpm release:macos\` first`)
  if (!existsSync(dmg)) fail(`${dmg} does not exist - run \`pnpm release:macos\` first`)

  expectCheck('codesign verify (app)', 'codesign', ['--verify', '--deep', '--strict', '--verbose=2', app], [
    'valid on disk',
    'satisfies its Designated Requirement',
  ])

  if (!notarized) {
    log('signed-only verification passed (not notarized: Gatekeeper will reject this bundle on other Macs)')
    return
  }

  expectCheck('Gatekeeper (app)', 'spctl', ['--assess', '--type', 'execute', '-v', app], [
    'accepted',
    'source=Notarized Developer ID',
  ])
  expectCheck('stapled ticket (app)', 'xcrun', ['stapler', 'validate', app], ['The validate action worked!'])
  expectCheck(
    'Gatekeeper (dmg)',
    'spctl',
    ['--assess', '--type', 'open', '--context', 'context:primary-signature', '-v', dmg],
    ['accepted', 'source=Notarized Developer ID'],
  )
  expectCheck('stapled ticket (dmg)', 'xcrun', ['stapler', 'validate', dmg], ['The validate action worked!'])
}

function printArtifacts() {
  const { app, dmg } = bundlePaths()
  const dmgSizeMb = (statSync(dmg).size / (1024 * 1024)).toFixed(1)
  log('distribution bundles:')
  console.log(`  ${app}`)
  console.log(`  ${dmg} (${dmgSizeMb} MB)`)
}

async function build({ notarize, requireUpdater = false }) {
  try {
    resolveSigningCertificateEnv()
  } catch (error) {
    fail(error instanceof Error ? error.message : String(error))
  }

  const identity = findSigningIdentity()
  log(`signing identity: ${identity}`)

  const updater = resolveUpdaterSigningEnv()
  if (updater) {
    log(`updater signing key: ${updater.source}`)
  } else if (requireUpdater) {
    fail(
      'no updater signing key found.\n' +
        '  Published releases must carry updater artifacts, or installed apps stop receiving\n' +
        '  updates. Run `pnpm release:macos setup-updater` once, or export TAURI_SIGNING_PRIVATE_KEY.',
    )
  } else {
    log('no updater signing key - skipping updater artifacts (run `pnpm release:macos setup-updater` to set one up)')
  }

  let credentials = null
  if (notarize) {
    if (run('xcrun', ['--find', 'notarytool']).status !== 0) {
      fail('notarytool not found - install the Xcode Command Line Tools (`xcode-select --install`)')
    }
    credentials = resolveNotaryCredentials(identity)
    if (!credentials) {
      fail(
        'no notarization credentials found.\n' +
          '  Run `pnpm release:macos setup` once to store them in the keychain,\n' +
          '  export APPLE_ID/APPLE_PASSWORD/APPLE_TEAM_ID (or the APPLE_API_KEY trio),\n' +
          '  or pass --no-notarize for a signed-only build.',
      )
    }
    log(`notarizing as: ${credentials.source}`)
  } else {
    log('notarization skipped (--no-notarize): the bundle will not pass Gatekeeper on other Macs')
  }

  const buildEnv = {
    ...process.env,
    APPLE_SIGNING_IDENTITY: identity,
    ...credentials?.buildEnv,
    ...updater?.env,
  }
  if (!notarize) {
    // Tauri notarizes the .app whenever these are present, so inherited shell
    // exports would silently override --no-notarize.
    for (const name of [
      'APPLE_ID',
      'APPLE_PASSWORD',
      'APPLE_TEAM_ID',
      'APPLE_API_KEY',
      'APPLE_API_ISSUER',
      'APPLE_API_KEY_PATH',
    ]) {
      delete buildEnv[name]
    }
  }
  // createUpdaterArtifacts stays out of the committed config: with it on,
  // `tauri build` hard-fails without the private key, which would break plain
  // contributor builds. The release script turns it on only when it can sign.
  const buildArgs = createTauriBuildArgs({ hasUpdater: Boolean(updater) })
  const result = spawnSync('pnpm', buildArgs, { cwd: appDir, stdio: 'inherit', env: buildEnv })
  if (result.status !== 0) fail('tauri build failed')

  const paths = bundlePaths()
  if (updater) {
    const { updaterArchive, updaterSignature } = paths
    if (!existsSync(updaterArchive) || !existsSync(updaterSignature)) {
      fail(`updater artifacts missing after build - expected ${updaterArchive} and its .sig`)
    }
  }

  try {
    await createDmg({ app: paths.app, dmg: paths.dmg, identity })
  } catch (error) {
    fail(error instanceof Error ? error.message : String(error))
  }

  if (notarize) notarizeDmg(paths.dmg, credentials)
  verify({ notarized: notarize })
  printArtifacts()
  log(notarize ? 'done - ready to distribute' : 'done - signed but NOT notarized')
}

/** Assert the GitHub CLI is installed and authenticated. */
function ensureGhReady() {
  if (run('gh', ['--version']).status !== 0) {
    fail('GitHub CLI not found - install it from https://cli.github.com and run `gh auth login`')
  }
  const auth = run('gh', ['auth', 'status'])
  if (auth.status !== 0) fail(`gh is not authenticated - run \`gh auth login\`\n${auth.output.trim()}`)
}

/**
 * Assert HEAD is a clean commit pushed to origin and return its SHA. The
 * release tag is created at this commit, so it must exist on GitHub and match
 * what gets built.
 */
function ensurePublishableCommit() {
  if (capture('git', ['status', '--porcelain']).trim() !== '') {
    fail('the working tree has uncommitted changes - commit or stash them before publishing')
  }
  const commit = capture('git', ['rev-parse', 'HEAD']).trim()
  if (capture('git', ['branch', '--remotes', '--contains', commit, '--list', 'origin/*']).trim() === '') {
    fail('HEAD is not on any origin branch - push it first so the release tag points at published code')
  }
  return commit
}

/** Assert no release exists for the tag yet, distinguishing "absent" from gh errors. */
function ensureReleaseIsNew(tag) {
  const existing = run('gh', ['release', 'view', tag])
  if (existing.status === 0) {
    fail(`release ${tag} already exists - bump "version" in apps/desktop/src-tauri/tauri.conf.json first`)
  }
  if (!/release not found/i.test(existing.output)) {
    fail(`could not check GitHub for an existing ${tag} release:\n${existing.output.trim()}`)
  }
}

/**
 * Assert that if the tag already exists on origin, it points at the commit
 * being released. `gh release create` silently reuses an existing tag and
 * ignores --target, which would attach the release to whatever old commit
 * the tag names instead of the code that was just built.
 */
function ensureTagMatchesCommit(tag, commit) {
  // The "^{}" pattern makes ls-remote include the peeled line for annotated
  // tags; gh-created tags are lightweight and resolve to the commit directly.
  const output = capture('git', ['ls-remote', '--tags', 'origin', tag, `${tag}^{}`]).trim()
  if (output === '') return
  const refs = output.split('\n').map((line) => line.split('\t'))
  const peeled = refs.find(([, name]) => name === `refs/tags/${tag}^{}`)
  const taggedCommit = (peeled ?? refs[0])[0]
  if (taggedCommit !== commit) {
    fail(
      `tag ${tag} already exists on origin at ${taggedCommit.slice(0, 7)} but HEAD is ${commit.slice(0, 7)}.\n` +
        '  gh would attach the release to the existing tag instead of the commit being built.\n' +
        '  Delete the remote tag or bump "version" in apps/desktop/src-tauri/tauri.conf.json.',
    )
  }
}

/** Build the GitHub CLI args that create and populate a draft release. */
export function createReleaseArgs({ assets, commit, prerelease, productName, tag, version }) {
  const releaseArgs = [
    'release',
    'create',
    tag,
    ...assets,
    '--title',
    `${productName} ${version}`,
    '--target',
    commit,
    '--generate-notes',
  ]
  if (prerelease) {
    releaseArgs.push('--prerelease', '--latest=false')
  } else {
    releaseArgs.push('--latest')
  }
  // Keep releases invisible until the updater manifest has been checked
  // against GitHub's actual uploaded asset URLs.
  releaseArgs.push('--draft')
  return releaseArgs
}

/** Build the GitHub CLI args that publish a validated draft release. */
export function createFinalizeReleaseArgs({ prerelease, tag }) {
  const args = ['release', 'edit', tag]
  if (prerelease) {
    args.push('--prerelease', '--latest=false')
  } else {
    args.push('--prerelease=false', '--latest')
  }
  args.push('--draft=false')
  return args
}

/** Validate an uploaded draft, then publish it unless the caller requested a draft. */
export function completeValidatedRelease({
  draft,
  manifestPath,
  prerelease,
  tag,
  verifyRelease = verifyReleaseUpdaterAssets,
  finalizeRelease = (args) =>
    spawnSync('gh', args, {
      encoding: 'utf8',
      stdio: ['inherit', 'pipe', 'inherit'],
    }),
}) {
  verifyRelease({ tag, manifestPath })
  if (draft) return null
  return finalizeRelease(createFinalizeReleaseArgs({ prerelease, tag }))
}

/**
 * Build a signed + notarized DMG and upload it to a new GitHub release tagged
 * v<version> (from tauri.conf.json). A version with a prerelease segment
 * publishes as a GitHub pre-release. All preflight checks run before the build
 * so a doomed publish fails in seconds, not after notarization.
 */
async function publish({ draft }) {
  ensureGhReady()
  const commit = ensurePublishableCommit()
  const { productName, version } = readTauriConf()
  const tag = `v${version}`
  ensureReleaseIsNew(tag)
  ensureTagMatchesCommit(tag, commit)

  await build({ notarize: true, requireUpdater: true })

  const { dmg, updaterArchive, updaterSignature } = bundlePaths()
  const manifestPath = writeUpdaterManifest({ version, tag })
  // Pre-releases are invisible to `releases/latest` - the committed updater
  // endpoint - so installed stable apps never see a beta.
  const prerelease = version.includes('-')
  log(`creating GitHub ${prerelease ? 'pre-release' : 'release'} ${tag} from commit ${commit.slice(0, 7)}...`)
  const releaseArgs = createReleaseArgs({
    assets: [dmg, updaterArchive, updaterSignature, manifestPath],
    commit,
    prerelease,
    productName,
    tag,
    version,
  })
  const result = spawnSync('gh', releaseArgs, { encoding: 'utf8', stdio: ['inherit', 'pipe', 'inherit'] })
  if (result.status !== 0) fail(`creating the GitHub release failed${result.stdout ? `\n${result.stdout.trim()}` : ''}`)
  const finalize = completeValidatedRelease({ draft, manifestPath, prerelease, tag })

  if (draft) {
    log(`draft release created: ${result.stdout.trim()}`)
    return
  }
  if (finalize === null) fail('validated release was not finalized')
  if (finalize.status !== 0) {
    fail(`publishing the validated GitHub release failed${finalize.stdout ? `\n${finalize.stdout.trim()}` : ''}`)
  }
  log(`release published: ${tag}`)
}

async function setup() {
  console.log(
    `This stores notarization credentials in your login keychain (item "${KEYCHAIN_SERVICE}").\n` +
      `You need an app-specific password for an Apple ID on the team:\n` +
      `  ${APP_SPECIFIC_PASSWORD_URL} -> Sign-In and Security -> App-Specific Passwords\n`,
  )
  const readline = createInterface({ input: process.stdin, output: process.stdout })
  const account = (await readline.question('Apple ID email: ')).trim()
  readline.close()
  if (!/^\S+@\S+\.\S+$/.test(account)) fail(`"${account}" does not look like an email address`)

  // `security ... -w` with no value prompts for the secret itself, so the
  // password never touches this process, its arguments, or shell history.
  console.log('Paste the app-specific password when prompted:')
  const result = spawnSync(
    'security',
    ['add-generic-password', '-U', '-s', KEYCHAIN_SERVICE, '-a', account, '-w'],
    { stdio: 'inherit' },
  )
  if (result.status !== 0) fail('storing the password in the keychain failed')
  log(`stored credentials for ${account} - you can now run \`pnpm release:macos\``)
}

/**
 * Generate the Tauri updater keypair and store the private key in the
 * keychain (item "local-brain-updater", base64-wrapped). The public key must be
 * committed as `plugins.updater.pubkey` in tauri.conf.json - installed apps
 * verify every update payload against it, so rotating the key only reaches
 * users through a release signed with the OLD key that ships the NEW pubkey.
 */
function setupUpdater() {
  if (run('security', ['find-generic-password', '-s', UPDATER_KEYCHAIN_SERVICE]).status === 0) {
    fail(
      `an updater signing key already exists (keychain item "${UPDATER_KEYCHAIN_SERVICE}").\n` +
        '  Rotating it strands installed apps unless a release signed with the old key ships\n' +
        '  the new pubkey first. If you really mean to rotate, delete the item with\n' +
        `  \`security delete-generic-password -s ${UPDATER_KEYCHAIN_SERVICE}\` and rerun.`,
    )
  }
  const keyDir = mkdtempSync(join(tmpdir(), 'local-brain-updater-'))
  try {
    const keyPath = join(keyDir, 'updater.key')
    const generate = spawnSync(
      'pnpm',
      ['tauri', 'signer', 'generate', '--write-keys', keyPath, '--password', '', '--ci'],
      { cwd: appDir, encoding: 'utf8' },
    )
    if (generate.status !== 0 || !existsSync(keyPath)) {
      fail(`generating the updater keypair failed:\n${generate.stdout ?? ''}${generate.stderr ?? ''}`)
    }
    const store = run('security', [
      'add-generic-password',
      '-U',
      '-s',
      UPDATER_KEYCHAIN_SERVICE,
      '-a',
      'updater',
      '-w',
      readFileSync(keyPath).toString('base64'),
    ])
    if (store.status !== 0) fail(`storing the private key in the keychain failed:\n${store.output}`)
    log(`private key stored in the keychain (item "${UPDATER_KEYCHAIN_SERVICE}") - never commit it`)
    log('public key (set as plugins.updater.pubkey in apps/desktop/src-tauri/tauri.conf.json):')
    console.log(readFileSync(`${keyPath}.pub`, 'utf8').trim())
    log('for CI, copy the private key into the TAURI_SIGNING_PRIVATE_KEY secret')
  } finally {
    rmSync(keyDir, { recursive: true, force: true })
  }
}

const USAGE = `Usage: pnpm release:macos [command] [flags]

Commands:
  build          Signed + notarized release build, then verify (default)
  setup          Store the notarization Apple ID + app-specific password in the keychain
  setup-updater  Generate the auto-update signing keypair (keychain + pubkey to commit)
  verify         Re-run signing/Gatekeeper checks on already-built bundles
  publish        Build, then upload the DMG + updater artifacts to a new GitHub release

Flags:
  --no-notarize   Skip notarization (signed-only build/verify)
  --draft         Create the GitHub release as a draft (publish only)
  --help          Show this help

Docs: docs/macos-distribution.md`

async function main() {
  const argv = process.argv.slice(2)
  const flags = argv.filter((arg) => arg.startsWith('--'))
  const commands = argv.filter((arg) => !arg.startsWith('--'))
  const unknownFlag = flags.find((flag) => !['--no-notarize', '--draft', '--help'].includes(flag))
  if (unknownFlag) fail(`unknown flag "${unknownFlag}"\n\n${USAGE}`)
  if (flags.includes('--help')) {
    console.log(USAGE)
    return
  }
  if (process.platform !== 'darwin') fail('this command only runs on macOS')

  const command = commands[0] ?? 'build'
  const notarize = !flags.includes('--no-notarize')
  if (command === 'publish' && !notarize) fail('publish always notarizes - drop --no-notarize')
  if (command !== 'publish' && flags.includes('--draft')) fail('--draft only applies to publish')
  switch (command) {
    case 'build':
      await build({ notarize })
      return
    case 'setup':
      await setup()
      return
    case 'setup-updater':
      setupUpdater()
      return
    case 'verify':
      verify({ notarized: notarize })
      printArtifacts()
      return
    case 'publish':
      await publish({ draft: flags.includes('--draft') })
      return
    default:
      fail(`unknown command "${command}"\n\n${USAGE}`)
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  await main()
}
