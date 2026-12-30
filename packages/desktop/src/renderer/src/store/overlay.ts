import { computed, ref } from 'vue'
import { defineStore } from 'pinia'
import bus from '../bus'

export type NativeSurfaceKey = 'githubDesktop' | 'mindmap' | 'drawio' | 'pdf' | 'geogebra'

const areSurfaceSetsEqual = (a: Set<NativeSurfaceKey>, b: Set<NativeSurfaceKey>): boolean => {
  if (a.size !== b.size) return false
  for (const item of a) {
    if (!b.has(item)) return false
  }
  return true
}

export const useHostOverlayStore = defineStore('hostOverlay', () => {
  const activeOverlays = ref<Set<string>>(new Set())
  const domSuppressedSurfaces = ref<Set<NativeSurfaceKey>>(new Set())
  const hasOverlay = computed(() => activeOverlays.value.size > 0)

  function showOverlay(id: string): void {
    if (!id || activeOverlays.value.has(id)) return
    const next = new Set(activeOverlays.value)
    next.add(id)
    activeOverlays.value = next
  }

  function hideOverlay(id: string): void {
    if (!id || !activeOverlays.value.has(id)) return
    const next = new Set(activeOverlays.value)
    next.delete(id)
    activeOverlays.value = next
  }

  function setDomSuppressedSurfaces(next: Set<NativeSurfaceKey>): void {
    if (areSurfaceSetsEqual(domSuppressedSurfaces.value, next)) return
    domSuppressedSurfaces.value = new Set(next)
  }

  function clearOverlays(): void {
    if (activeOverlays.value.size > 0) {
      activeOverlays.value = new Set()
    }
    if (domSuppressedSurfaces.value.size > 0) {
      domSuppressedSurfaces.value = new Set()
    }
  }

  bus.on('host-overlay:show', (id: unknown) => {
    if (typeof id === 'string') showOverlay(id)
  })

  bus.on('host-overlay:hide', (id: unknown) => {
    if (typeof id === 'string') hideOverlay(id)
  })

  return {
    activeOverlays,
    domSuppressedSurfaces,
    hasOverlay,
    showOverlay,
    hideOverlay,
    setDomSuppressedSurfaces,
    clearOverlays
  }
})
