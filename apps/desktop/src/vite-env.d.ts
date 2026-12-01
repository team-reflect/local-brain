/// <reference types="vite/client" />

declare module '*.css'

interface ImportMetaEnv {
  /** Tauri CLI build-time platform, absent in plain Vite/test runs. */
  readonly TAURI_ENV_PLATFORM?: string
}

interface ImportMeta {
  readonly env: ImportMetaEnv
}
