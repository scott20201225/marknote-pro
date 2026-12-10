import { ref } from 'vue'
import { defineStore } from 'pinia'
import log from 'electron-log'
import bus from '../bus'
import { isOsx } from '@/util'
import { acceleratorToTokens } from '@/util/accelerator'

import staticCommands, {
  RootCommand,
  getCommandsWithDescriptions,
  type CommandDescriptor
} from '../commands'
import getCommandDescriptionById from '../commands/descriptions'

type Command = CommandDescriptor
type Root = { subcommands: Command[] }

export const useCommandCenterStore = defineStore('commandCenter', () => {
  const rootCommand = ref<Root>(
    new RootCommand(staticCommands as unknown as CommandDescriptor[]) as Root
  )
  const runtimeCommands: Command[] = []
  let cachedKeybindingMap: Record<string, string> = {}

  const applyShortcuts = (commands: Command[]): void => {
    for (const entry of commands) {
      const value = cachedKeybindingMap[entry.id]
      if (value) {
        entry.shortcut = normalizeAccelerator(value)
      }
    }
  }

  function REGISTER_COMMAND(command: Command): void {
    const existingRuntimeIdx = runtimeCommands.findIndex((c) => c.id === command.id)
    if (existingRuntimeIdx !== -1) {
      runtimeCommands[existingRuntimeIdx] = command
    } else {
      runtimeCommands.push(command)
    }

    const existingSubIdx = rootCommand.value.subcommands.findIndex((c) => c.id === command.id)
    if (existingSubIdx !== -1) {
      rootCommand.value.subcommands[existingSubIdx] = command
    } else {
      rootCommand.value.subcommands.push(command)
    }
    applyShortcuts([command])
  }

  function SORT_COMMANDS(): void {
    rootCommand.value.subcommands.sort((a, b) =>
      (a.description ?? '').localeCompare(b.description ?? '')
    )
  }

  async function syncCommandsWithDescriptions(): Promise<void> {
    const staticList = await getCommandsWithDescriptions()
    const mergedById = new Map<string, Command>()
    for (const cmd of staticList) {
      mergedById.set(cmd.id, cmd)
    }
    for (const cmd of runtimeCommands) {
      const localized = getCommandDescriptionById(cmd.id)
      if (localized) {
        cmd.description = localized
      }
      mergedById.set(cmd.id, cmd)
    }
    const nextCommands = Array.from(mergedById.values())
    applyShortcuts(nextCommands)
    rootCommand.value.subcommands = nextCommands
    SORT_COMMANDS()
  }

  async function LISTEN_COMMAND_CENTER_BUS(): Promise<void> {
    // Attach listeners synchronously before awaiting command descriptions so
    // early events emitted during startup are never dropped.
    bus.on('language-changed', () => {
      void syncCommandsWithDescriptions()
    })

    bus.on('cmd::sort-commands', () => {
      SORT_COMMANDS()
    })

    window.electron.ipcRenderer.on('mt::keybindings-response', (_e, keybindingMap) => {
      cachedKeybindingMap = { ...((keybindingMap as Record<string, string>) || {}) }
      applyShortcuts(rootCommand.value.subcommands)
      applyShortcuts(runtimeCommands)
    })

    // Register commands that are created at runtime.
    bus.on('cmd::register-command', (command: unknown) => {
      REGISTER_COMMAND(command as Command)
    })

    // Allow other components to execute commands with predefined values.
    bus.on('cmd::execute', (commandId: unknown) => {
      executeCommand(rootCommand.value, runtimeCommands, String(commandId))
    })
    window.electron.ipcRenderer.on('mt::execute-command-by-id', (_e, commandId) => {
      executeCommand(rootCommand.value, runtimeCommands, String(commandId))
    })

    await syncCommandsWithDescriptions()
  }

  return {
    rootCommand,
    REGISTER_COMMAND,
    SORT_COMMANDS,
    LISTEN_COMMAND_CENTER_BUS
  }
})

const executeCommand = (root: Root, runtimeCommands: Command[], commandId: string): void => {
  const { subcommands } = root
  const command =
    subcommands.find((c) => c.id === commandId) ??
    runtimeCommands.find((c) => c.id === commandId)
  if (!command) {
    const errorMsg = `Cannot execute command "${commandId}" because it's missing.`
    log.error(errorMsg)
    throw new Error(errorMsg)
  }
  command.execute?.()
}

const normalizeAccelerator = (acc: string): string[] => {
  try {
    return acceleratorToTokens(acc, isOsx)
  } catch {
    return [acc]
  }
}
