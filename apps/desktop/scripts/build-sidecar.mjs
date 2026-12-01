// Build the `brain` CLI (apps/cli) and stage it where Tauri's sidecar bundling
// expects it: src-tauri/binaries/brain-<target-triple>[.exe].
//
// Wired into the Tauri lifecycle from Plan 07 onward via the desktop
// `beforeDevCommand`/`beforeBuildCommand` (`pnpm sidecar && ...`). Requires a
// Rust toolchain (`cargo`, `rustc`).

import { execFileSync, execSync } from 'node:child_process'
import { chmodSync, copyFileSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'

const here = dirname(fileURLToPath(import.meta.url))
const repoRoot = join(here, '..', '..', '..')
const tauriDir = join(here, '..', 'src-tauri')
const binariesDir = join(tauriDir, 'binaries')
const tauriConfigPath = join(tauriDir, 'tauri.conf.json')

const SIDECARS = [{ crate: 'brain-cli', binary: 'brain' }]

/**
 * Read `bundle.macOS.minimumSystemVersion` from `tauri.conf.json`, or null if
 * absent/empty. Used to keep the `brain` sidecar's macOS deployment target
 * aligned with the desktop app built by Tauri.
 */
export function readMacosMinimumSystemVersion(configPath = tauriConfigPath) {
  const config = JSON.parse(readFileSync(configPath, 'utf8'))
  const value = config?.bundle?.macOS?.minimumSystemVersion
  return typeof value === 'string' && value.trim().length > 0 ? value.trim() : null
}

/**
 * Build the environment passed to `cargo build` for the sidecar.
 *
 * Tauri sets `MACOSX_DEPLOYMENT_TARGET` from `bundle.macOS.minimumSystemVersion`
 * when compiling the desktop crate, but does not export it to `beforeBuildCommand`.
 * Forwarding it here ensures macOS sidecar binaries target the same minimum OS
 * version rather than the CI runner's host SDK version.
 */
export function buildSidecarCargoEnv({
  triple,
  env = process.env,
  minimumSystemVersion = readMacosMinimumSystemVersion(),
}) {
  if (!triple.includes('apple-darwin')) {
    return env
  }
  if (env.MACOSX_DEPLOYMENT_TARGET?.trim()) {
    return env
  }
  if (!minimumSystemVersion) {
    return env
  }
  return {
    ...env,
    MACOSX_DEPLOYMENT_TARGET: minimumSystemVersion,
  }
}

function main() {
  const platform = process.env.TAURI_ENV_PLATFORM ?? ''
  if (platform === 'ios' || platform === 'android') {
    console.log(`build-sidecar: skipping on ${platform}`)
    process.exit(0)
  }

  // Tauri exports TAURI_ENV_TARGET_TRIPLE during a build; otherwise use the host.
  const triple =
    process.env.TAURI_ENV_TARGET_TRIPLE ??
    execSync('rustc -vV', { encoding: 'utf8' }).match(/^host: (\S+)$/m)?.[1]
  if (!triple) {
    throw new Error('build-sidecar: could not determine the target triple from `rustc -vV`')
  }

  const sidecarMode = process.env.LOCAL_BRAIN_SIDECAR_MODE ?? 'build'
  if (sidecarMode !== 'build' && sidecarMode !== 'stub') {
    throw new Error(`build-sidecar: unknown LOCAL_BRAIN_SIDECAR_MODE "${sidecarMode}"`)
  }

  const extension = triple.includes('windows') ? '.exe' : ''
  mkdirSync(binariesDir, { recursive: true })

  if (sidecarMode === 'stub') {
    for (const { binary } of SIDECARS) {
      const staged = join(binariesDir, `${binary}-${triple}${extension}`)
      writeFileSync(staged, '#!/bin/sh\n# Local Brain check-only sidecar stub.\n')
      if (!extension) {
        chmodSync(staged, 0o755)
      }
      console.log(`build-sidecar: staged check-only stub ${staged}`)
    }
    process.exit(0)
  }

  // Build with an explicit --target so artifacts land in target/<triple>/release/.
  const packageArgs = SIDECARS.flatMap(({ crate }) => ['-p', crate])
  execFileSync('cargo', ['build', '--release', ...packageArgs, '--target', triple], {
    cwd: repoRoot,
    env: buildSidecarCargoEnv({ triple }),
    stdio: 'inherit',
  })

  for (const { binary } of SIDECARS) {
    const built = join(repoRoot, 'target', triple, 'release', `${binary}${extension}`)
    const staged = join(binariesDir, `${binary}-${triple}${extension}`)
    copyFileSync(built, staged)
    console.log(`build-sidecar: staged ${staged}`)
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main()
}
