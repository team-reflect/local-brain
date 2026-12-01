import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query'
import {
  appVersion,
  cliAiDetect,
  cliInstall,
  cliStatus,
  cliUninstall,
  databasePath,
  getChatSettings,
  getModelSettings,
  normalizeChatSystemPrompt,
  setChatModelSelection,
  setChatSystemPrompt,
  skillInstall,
  skillStatus,
  skillUninstall,
  updateModelSettings,
  type ChatModelSelection,
  type ChatSettings,
  type ModelSettingsPatch,
} from '@local-brain/core'
import { queryKeys } from './keys'

/**
 * Settings surface hooks (Plan 08/09): app version, storage path, local CLI AI
 * detection and preferences, chat settings, the `brain` CLI/skill installers,
 * and first-run onboarding.
 */

export function useAppVersion() {
  return useQuery({ queryKey: queryKeys.appVersion(), queryFn: appVersion })
}

export function useDatabasePath() {
  return useQuery({ queryKey: queryKeys.databasePath(), queryFn: databasePath })
}

export function useCliStatus() {
  return useQuery({ queryKey: queryKeys.cliStatus(), queryFn: cliStatus })
}

export function useInstallCli() {
  const queryClient = useQueryClient()
  return useMutation({
    mutationFn: cliInstall,
    onSuccess: (status) => queryClient.setQueryData(queryKeys.cliStatus(), status),
    meta: { affectsChunks: false },
  })
}

export function useUninstallCli() {
  const queryClient = useQueryClient()
  return useMutation({
    mutationFn: cliUninstall,
    onSuccess: (status) => queryClient.setQueryData(queryKeys.cliStatus(), status),
    meta: { affectsChunks: false },
  })
}

export function useSkillStatus() {
  return useQuery({ queryKey: queryKeys.skillStatus(), queryFn: skillStatus })
}

export function useInstallSkill() {
  const queryClient = useQueryClient()
  return useMutation({
    mutationFn: skillInstall,
    onSuccess: (status) => queryClient.setQueryData(queryKeys.skillStatus(), status),
    meta: { affectsChunks: false },
  })
}

export function useUninstallSkill() {
  const queryClient = useQueryClient()
  return useMutation({
    mutationFn: skillUninstall,
    onSuccess: (status) => queryClient.setQueryData(queryKeys.skillStatus(), status),
    meta: { affectsChunks: false },
  })
}

export function useModelSettings() {
  return useQuery({ queryKey: queryKeys.modelSettings(), queryFn: () => getModelSettings() })
}

export function useChatSettings() {
  return useQuery({ queryKey: queryKeys.chatSettings(), queryFn: () => getChatSettings() })
}

export function useSetChatModelSelection() {
  const queryClient = useQueryClient()
  const chatSettingsKey = queryKeys.chatSettings()
  return useMutation({
    mutationFn: (selection: ChatModelSelection | null) => setChatModelSelection(selection),
    onMutate: async (selection) => {
      await queryClient.cancelQueries({ queryKey: chatSettingsKey })
      const previous = queryClient.getQueryData<ChatSettings>(chatSettingsKey)
      queryClient.setQueryData<ChatSettings>(chatSettingsKey, (current) => ({
        modelSelection: selection,
        systemPrompt: current?.systemPrompt ?? '',
      }))
      return { previous }
    },
    onError: (_error, _selection, context) => {
      if (context?.previous !== undefined) {
        queryClient.setQueryData(chatSettingsKey, context.previous)
      }
    },
    onSettled: () => {
      void queryClient.invalidateQueries({ queryKey: chatSettingsKey })
    },
    meta: { affectsChunks: false },
  })
}

export function useSetChatSystemPrompt() {
  const queryClient = useQueryClient()
  const chatSettingsKey = queryKeys.chatSettings()
  return useMutation({
    mutationFn: (systemPrompt: string) => setChatSystemPrompt(systemPrompt),
    onSuccess: (_data, systemPrompt) => {
      const normalized = normalizeChatSystemPrompt(systemPrompt)
      queryClient.setQueryData<ChatSettings>(chatSettingsKey, (current) => ({
        modelSelection: current?.modelSelection ?? null,
        systemPrompt: normalized,
      }))
      void queryClient.invalidateQueries({ queryKey: chatSettingsKey })
    },
    meta: { affectsChunks: false },
  })
}

export function useCliAiDetection() {
  return useQuery({
    queryKey: queryKeys.cliAiDetection(),
    queryFn: async () => {
      const settings = await getModelSettings()
      return cliAiDetect({
        claudePath: settings.binaryPaths.claude,
        codexPath: settings.binaryPaths.codex,
      })
    },
  })
}

async function refreshModelQueries(queryClient: ReturnType<typeof useQueryClient>): Promise<void> {
  const { refreshModelProvider } = await import('../ai/install-model')
  await refreshModelProvider()
  void queryClient.invalidateQueries({ queryKey: queryKeys.modelStatus() })
  void queryClient.invalidateQueries({ queryKey: queryKeys.modelSettings() })
  void queryClient.invalidateQueries({ queryKey: queryKeys.cliAiDetection() })
}

export function useUpdateModelSettings() {
  const queryClient = useQueryClient()
  return useMutation({
    mutationFn: (patch: ModelSettingsPatch) => updateModelSettings(patch),
    onSuccess: async () => {
      await refreshModelQueries(queryClient)
    },
    meta: { affectsChunks: false },
  })
}

export function useRecheckCliAi() {
  const queryClient = useQueryClient()
  return useMutation({
    mutationFn: async () => {
      const settings = await getModelSettings()
      const detection = await cliAiDetect({
        claudePath: settings.binaryPaths.claude,
        codexPath: settings.binaryPaths.codex,
      })
      const latestSettings = await getModelSettings()
      const pathsUnchanged =
        latestSettings.binaryPaths.claude === settings.binaryPaths.claude &&
        latestSettings.binaryPaths.codex === settings.binaryPaths.codex
      if (!pathsUnchanged) {
        return { detection, stale: true }
      }
      const { refreshModelProvider } = await import('../ai/install-model')
      await refreshModelProvider({ settings: latestSettings, detection })
      return { detection, stale: false }
    },
    onSuccess: ({ detection, stale }) => {
      if (!stale) {
        queryClient.setQueryData(queryKeys.cliAiDetection(), detection)
      } else {
        void queryClient.invalidateQueries({ queryKey: queryKeys.cliAiDetection() })
      }
      void queryClient.invalidateQueries({ queryKey: queryKeys.modelStatus() })
      void queryClient.invalidateQueries({ queryKey: queryKeys.modelSettings() })
    },
    meta: { affectsChunks: false },
  })
}

// First-run onboarding (Plan 09). Completion is once per app install, NOT per
// brain. Switching or creating a brain remounts the workspace keyed by the brain
// path, so a per-brain `settings` row would re-show onboarding on every new or
// different brain. We persist the flag in `localStorage`, which is scoped to the
// desktop webview origin (the install/profile) and shared across every brain DB.
const FIRST_RUN_KEY = 'firstRun.completed'

function readFirstRunCompleted(): boolean {
  try {
    return globalThis.localStorage?.getItem(FIRST_RUN_KEY) === 'true'
  } catch {
    // A locked-down or unavailable store means we cannot know; show onboarding.
    return false
  }
}

function writeFirstRunCompleted(): void {
  try {
    globalThis.localStorage?.setItem(FIRST_RUN_KEY, 'true')
  } catch {
    // Best effort: if the store rejects the write, onboarding simply reappears.
  }
}

export function useFirstRun() {
  return useQuery({
    queryKey: queryKeys.firstRun(),
    queryFn: () => readFirstRunCompleted(),
  })
}

export function useCompleteFirstRun() {
  const queryClient = useQueryClient()
  return useMutation({
    mutationFn: () => {
      writeFirstRunCompleted()
      return Promise.resolve(true)
    },
    onSuccess: () => queryClient.invalidateQueries({ queryKey: queryKeys.firstRun() }),
    meta: { affectsChunks: false },
  })
}
