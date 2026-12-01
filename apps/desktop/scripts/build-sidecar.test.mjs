import { expect, test } from 'vitest'

import { buildSidecarCargoEnv, readMacosMinimumSystemVersion } from './build-sidecar.mjs'

function parseMacosVersion(version) {
  const parts = version.split('.').map((part) => Number.parseInt(part, 10))
  return [parts[0] ?? 0, parts[1] ?? 0]
}

test('tauri.conf.json configures a macOS minimumSystemVersion compatible with llama.cpp (10.15+)', () => {
  const version = readMacosMinimumSystemVersion()
  expect(version).toBe('11.0')

  const [major, minor] = parseMacosVersion(version)
  expect(major > 10 || (major === 10 && minor >= 15)).toBe(true)
})

test('buildSidecarCargoEnv forwards minimumSystemVersion on macOS targets when unset', () => {
  const env = buildSidecarCargoEnv({
    triple: 'aarch64-apple-darwin',
    env: { PATH: '/usr/bin' },
    minimumSystemVersion: '11.0',
  })

  expect(env).toEqual({
    PATH: '/usr/bin',
    MACOSX_DEPLOYMENT_TARGET: '11.0',
  })
})

test('buildSidecarCargoEnv respects an explicit MACOSX_DEPLOYMENT_TARGET', () => {
  const callerEnv = { PATH: '/usr/bin', MACOSX_DEPLOYMENT_TARGET: '13.0' }
  const env = buildSidecarCargoEnv({
    triple: 'aarch64-apple-darwin',
    env: callerEnv,
    minimumSystemVersion: '11.0',
  })

  expect(env).toBe(callerEnv)
})

test('buildSidecarCargoEnv leaves non-macOS targets unchanged', () => {
  const callerEnv = { PATH: '/usr/bin' }
  expect(
    buildSidecarCargoEnv({
      triple: 'x86_64-unknown-linux-gnu',
      env: callerEnv,
      minimumSystemVersion: '11.0',
    }),
  ).toBe(callerEnv)
  expect(
    buildSidecarCargoEnv({
      triple: 'x86_64-pc-windows-msvc',
      env: callerEnv,
      minimumSystemVersion: '11.0',
    }),
  ).toBe(callerEnv)
})
