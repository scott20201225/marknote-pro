import { beforeEach, describe, expect, it, vi } from 'vitest'
import { createPinia, setActivePinia } from 'pinia'
import bus from '@/bus'
import { useCommandCenterStore } from '@/store/commandCenter'

describe('commandCenter runtime commands across startup and language changes', () => {
  beforeEach(() => {
    setActivePinia(createPinia())
    Object.assign(window, {
      electron: {
        ipcRenderer: {
          on: vi.fn()
        }
      }
    })
  })

  it('keeps runtime commands registered before LISTEN_COMMAND_CENTER_BUS and after language-changed', async () => {
    const store = useCommandCenterStore()
    const execute = vi.fn()

    // Reproduce app.vue startup order: editorStore registers commands BEFORE LISTEN_COMMAND_CENTER_BUS runs.
    store.REGISTER_COMMAND({
      id: 'file.quick-open',
      description: 'Quick Open',
      execute
    })

    await store.LISTEN_COMMAND_CENTER_BUS()

    expect(() => bus.emit('cmd::execute', 'file.quick-open')).not.toThrow()
    expect(execute).toHaveBeenCalledTimes(1)

    bus.emit('language-changed', 'ja')
    await new Promise((resolve) => setTimeout(resolve, 20))

    expect(() => bus.emit('cmd::execute', 'file.quick-open')).not.toThrow()
    expect(execute).toHaveBeenCalledTimes(2)
  })
})
