<template>
  <div
    v-if="flatHeadings.length > 0"
    class="minimap-toc-root"
    @mouseenter="openPopover"
    @mouseleave="scheduleClosePopover"
  >
    <!-- Persistent right-edge tick-mark reading progress rail (never hidden) -->
    <div
      class="minimap-ticks-rail"
      :class="{
        'is-hidden': isHovered && interactive,
        'is-passive': !interactive
      }"
      :aria-label="t('sideBar.toc.title')"
    >
      <div
        v-for="tick of visibleTicks"
        :key="tick.key"
        class="minimap-tick"
        :class="[
          `lvl-${Math.min(tick.lvl, 6)}`,
          { 'is-active': tick.isActive }
        ]"
      />
    </div>

    <!-- Hover-expanded frosted floating outline card (active only when interactive) -->
    <transition name="minimap-pop">
      <div
        v-if="isHovered && interactive"
        ref="popoverRef"
        class="minimap-popover"
        @mouseenter="openPopover"
        @mouseleave="scheduleClosePopover"
      >
        <div class="minimap-popover-header">
          <span class="minimap-popover-title text-overflow">{{ documentTitle }}</span>
        </div>
        <div ref="listRef" class="minimap-popover-list">
          <button
            v-for="item of flatHeadings"
            :key="item.slug"
            type="button"
            class="minimap-popover-item"
            :class="{ 'is-active': item.slug === activeSlug }"
            :data-slug="item.slug"
            :style="{ paddingLeft: `${12 + Math.max(0, item.lvl - minLevel) * 12}px` }"
            @click.stop="jumpToHeading(item.slug)"
          >
            <span class="minimap-item-dot" />
            <span class="minimap-item-label">{{ item.content }}</span>
          </button>
        </div>
      </div>
    </transition>
  </div>
</template>

<script setup lang="ts">
import { computed, nextTick, onBeforeUnmount, onMounted, ref, watch } from 'vue'
import { storeToRefs } from 'pinia'
import { useI18n } from 'vue-i18n'
import { useEditorStore } from '@/store/editor'
import { usePreferencesStore } from '@/store/preferences'
import bus from '@/bus'
import { TOP_LEVEL_HEADINGS_SELECTOR } from '@/util/tocNavigation'
import { stripDocumentExtension } from '@/util/noteWorkspace'

const MAX_RAIL_TICKS = 48
// Must accommodate editor.vue's `STANDAR_Y = 320` scroll-to-header landing coordinate.
const SCROLL_READING_LINE = 350
const SCROLL_THROTTLE_MS = 64
const JUMP_LOCK_MS = 450

const props = withDefaults(
  defineProps<{
    containerEl: HTMLElement | null
    interactive?: boolean
  }>(),
  {
    interactive: true
  }
)

const { t } = useI18n()
const editorStore = useEditorStore()
const preferencesStore = usePreferencesStore()

const { listToc, currentFile } = storeToRefs(editorStore)
const { sourceCode } = storeToRefs(preferencesStore)

const isHovered = ref(false)
const activeSlug = ref<string | null>(null)
const listRef = ref<HTMLElement | null>(null)
const popoverRef = ref<HTMLElement | null>(null)

let closeTimer: ReturnType<typeof setTimeout> | null = null
let scrollRaf = 0
let scrollThrottleTimer: ReturnType<typeof setTimeout> | null = null
let initialSyncTimer: ReturnType<typeof setTimeout> | null = null
let lastScrollMeasureAt = 0
let manualLockSlug: string | null = null
let manualLockUntil = 0

interface FlatHeading {
  slug: string
  content: string
  lvl: number
}

const flatHeadings = computed<FlatHeading[]>(() => {
  return (listToc.value ?? [])
    .filter((item) => typeof item.slug === 'string' && item.slug.length > 0)
    .map((item) => ({
      slug: String(item.slug),
      content: String(item.content ?? '').trim() || t('titleBar.untitledHeading'),
      lvl: Number(item.lvl) || 1
    }))
})

const headingStructureKey = computed<string>(() => {
  return `${currentFile.value?.id ?? ''}::${flatHeadings.value.map((h) => `${h.slug}:${h.lvl}`).join('|')}`
})

const minLevel = computed<number>(() => {
  if (!flatHeadings.value.length) return 1
  return flatHeadings.value.reduce((min, h) => Math.min(min, h.lvl), 6)
})

const documentTitle = computed<string>(() => {
  const filename = currentFile.value?.filename ?? ''
  return filename ? stripDocumentExtension(filename) : t('sideBar.toc.title')
})

interface RailTick {
  key: string
  lvl: number
  isActive: boolean
}

const visibleTicks = computed<RailTick[]>(() => {
  const items = flatHeadings.value
  if (!items.length) return []
  const activeIdx = Math.max(
    0,
    items.findIndex((item) => item.slug === activeSlug.value)
  )

  if (items.length <= MAX_RAIL_TICKS) {
    return items.map((item, idx) => ({
      key: item.slug,
      lvl: item.lvl,
      isActive: idx === activeIdx
    }))
  }

  // Downsample long documents cleanly while keeping the active reading tick lit.
  const sampled: RailTick[] = []
  const activeBucket = Math.min(
    MAX_RAIL_TICKS - 1,
    Math.floor((activeIdx / items.length) * MAX_RAIL_TICKS)
  )
  for (let i = 0; i < MAX_RAIL_TICKS; i++) {
    const srcIdx = Math.min(items.length - 1, Math.floor((i / MAX_RAIL_TICKS) * items.length))
    sampled.push({
      key: `${i}-${items[srcIdx].slug}`,
      lvl: items[srcIdx].lvl,
      isActive: i === activeBucket
    })
  }
  return sampled
})

const updateActiveHeading = (): void => {
  const items = flatHeadings.value
  if (!items.length) {
    activeSlug.value = null
    return
  }

  if (
    manualLockSlug &&
    performance.now() < manualLockUntil &&
    items.some((h) => h.slug === manualLockSlug)
  ) {
    activeSlug.value = manualLockSlug
    return
  }
  manualLockSlug = null

  const root = props.containerEl
  if (!root || sourceCode.value) {
    if (!activeSlug.value || !items.some((h) => h.slug === activeSlug.value)) {
      activeSlug.value = items[0].slug
    }
    return
  }

  const headingEls = root.querySelectorAll(TOP_LEVEL_HEADINGS_SELECTOR)
  if (!headingEls.length) {
    activeSlug.value = items[0].slug
    return
  }

  const rootRect = root.getBoundingClientRect()
  const readingThreshold = Math.min(
    rootRect.bottom - 80,
    Math.max(rootRect.top + 150, SCROLL_READING_LINE)
  )
  const maxIndex = Math.min(headingEls.length, items.length)

  // Binary search the last heading whose top <= readingThreshold to avoid
  // unnecessary layout reads in long documents.
  let lo = 0
  let hi = maxIndex - 1
  let activeIndex = 0
  while (lo <= hi) {
    const mid = (lo + hi) >> 1
    const top = headingEls[mid].getBoundingClientRect().top
    if (top <= readingThreshold) {
      activeIndex = mid
      lo = mid + 1
    } else {
      hi = mid - 1
    }
  }
  activeSlug.value = items[activeIndex]?.slug ?? items[0].slug
}

const scheduleScrollUpdate = (event?: Event): void => {
  if (event && event.target instanceof HTMLElement) {
    // Ignore pure horizontal scrolls inside wide tables / code blocks.
    if (event.target.scrollHeight <= event.target.clientHeight + 2) {
      return
    }
  }

  const now = performance.now()
  const elapsed = now - lastScrollMeasureAt
  if (elapsed < SCROLL_THROTTLE_MS) {
    if (!scrollThrottleTimer) {
      scrollThrottleTimer = setTimeout(() => {
        scrollThrottleTimer = null
        scheduleScrollUpdate()
      }, SCROLL_THROTTLE_MS - elapsed)
    }
    return
  }

  if (scrollRaf) return
  scrollRaf = window.requestAnimationFrame(() => {
    scrollRaf = 0
    lastScrollMeasureAt = performance.now()
    updateActiveHeading()
  })
}

const clearManualLockOnUserInput = (): void => {
  manualLockSlug = null
  manualLockUntil = 0
}

const clearCloseTimer = (): void => {
  if (closeTimer) {
    clearTimeout(closeTimer)
    closeTimer = null
  }
}

const openPopover = (): void => {
  clearCloseTimer()
  if (!props.interactive) return
  if (!isHovered.value) {
    isHovered.value = true
    nextTick(() => {
      const container = listRef.value
      if (!container || !activeSlug.value) return
      const activeBtn = container.querySelector<HTMLElement>(
        `[data-slug="${CSS.escape(activeSlug.value)}"]`
      )
      activeBtn?.scrollIntoView({ block: 'nearest' })
    })
  }
}

const scheduleClosePopover = (): void => {
  clearCloseTimer()
  closeTimer = setTimeout(() => {
    isHovered.value = false
  }, 180)
}

const jumpToHeading = (slug: string): void => {
  manualLockSlug = slug
  manualLockUntil = performance.now() + JUMP_LOCK_MS
  activeSlug.value = slug
  bus.emit('scroll-to-header', slug)
}

const attachScrollListener = (el: HTMLElement | null, prev?: HTMLElement | null): void => {
  if (prev) {
    prev.removeEventListener('scroll', scheduleScrollUpdate, true)
    prev.removeEventListener('wheel', clearManualLockOnUserInput, { capture: true })
    prev.removeEventListener('mousedown', clearManualLockOnUserInput, { capture: true })
    prev.removeEventListener('touchstart', clearManualLockOnUserInput, { capture: true })
  }
  if (el) {
    el.addEventListener('scroll', scheduleScrollUpdate, { capture: true, passive: true })
    el.addEventListener('wheel', clearManualLockOnUserInput, { capture: true, passive: true })
    el.addEventListener('mousedown', clearManualLockOnUserInput, { capture: true, passive: true })
    el.addEventListener('touchstart', clearManualLockOnUserInput, { capture: true, passive: true })
    nextTick(updateActiveHeading)
  }
}

watch(
  () => props.interactive,
  (interactive) => {
    if (!interactive) {
      clearCloseTimer()
      isHovered.value = false
    }
  }
)

watch(
  () => props.containerEl,
  (nextEl, prevEl) => {
    attachScrollListener(nextEl, prevEl)
  },
  { immediate: true }
)

watch(headingStructureKey, () => {
  nextTick(updateActiveHeading)
  if (initialSyncTimer) clearTimeout(initialSyncTimer)
  initialSyncTimer = setTimeout(updateActiveHeading, 120)
})

onMounted(() => {
  window.addEventListener('resize', scheduleScrollUpdate, { passive: true })
  nextTick(updateActiveHeading)
})

onBeforeUnmount(() => {
  clearCloseTimer()
  if (initialSyncTimer) clearTimeout(initialSyncTimer)
  if (scrollThrottleTimer) clearTimeout(scrollThrottleTimer)
  if (scrollRaf) window.cancelAnimationFrame(scrollRaf)
  if (props.containerEl) {
    attachScrollListener(null, props.containerEl)
  }
  window.removeEventListener('resize', scheduleScrollUpdate)
})
</script>

<style scoped>
.minimap-toc-root {
  position: absolute;
  top: 50%;
  right: 8px;
  transform: translateY(-50%);
  z-index: 8;
  display: flex;
  align-items: center;
  justify-content: flex-end;
  pointer-events: auto;
  user-select: none;
}

.minimap-ticks-rail {
  display: flex;
  flex-direction: column;
  align-items: flex-end;
  justify-content: center;
  gap: 5px;
  padding: 10px 6px;
  max-height: min(62vh, 420px);
  overflow: hidden;
  cursor: pointer;
  border-radius: 999px;
  transition: opacity 0.16s ease, background-color 0.16s ease;
}

.minimap-ticks-rail:not(.is-passive):hover {
  background: color-mix(in srgb, var(--editorColor) 5%, transparent);
}

.minimap-ticks-rail.is-passive {
  cursor: default;
}

.minimap-ticks-rail.is-hidden {
  opacity: 0;
  pointer-events: none;
}

.minimap-tick {
  height: 2px;
  border-radius: 999px;
  background: color-mix(in srgb, var(--editorColor) 26%, transparent);
  transition: width 0.18s ease, background-color 0.18s ease, opacity 0.18s ease;
}

.minimap-tick.lvl-1 {
  width: 18px;
}

.minimap-tick.lvl-2 {
  width: 13px;
}

.minimap-tick.lvl-3 {
  width: 10px;
}

.minimap-tick.lvl-4,
.minimap-tick.lvl-5,
.minimap-tick.lvl-6 {
  width: 7px;
}

.minimap-tick.is-active {
  width: 22px;
  height: 2.5px;
  background: var(--themeColor);
  box-shadow: 0 0 8px color-mix(in srgb, var(--themeColor) 55%, transparent);
}

.minimap-popover {
  position: absolute;
  right: 0;
  top: 50%;
  transform: translateY(-50%);
  width: 248px;
  max-height: min(68vh, 460px);
  display: flex;
  flex-direction: column;
  border-radius: 12px;
  background: color-mix(in srgb, var(--floatBgColor) 80%, transparent);
  backdrop-filter: blur(22px) saturate(1.5);
  -webkit-backdrop-filter: blur(22px) saturate(1.5);
  border: 1px solid var(--floatBorderColor, color-mix(in srgb, var(--editorColor) 12%, transparent));
  box-shadow:
    0 12px 32px rgba(0, 0, 0, 0.24),
    0 2px 6px rgba(0, 0, 0, 0.08);
  overflow: hidden;
}


.minimap-popover-header {
  display: flex;
  align-items: center;
  justify-content: flex-start;
  padding: 11px 14px 9px;
  border-bottom: 1px solid color-mix(in srgb, var(--editorColor) 7%, transparent);
}

.minimap-popover-title {
  flex: 1;
  min-width: 0;
  font-size: 12px;
  font-weight: 600;
  color: var(--editorColor80);
}

.minimap-popover-list {
  flex: 1;
  min-height: 0;
  overflow-y: auto;
  padding: 6px;
  display: flex;
  flex-direction: column;
  gap: 2px;
}

.minimap-popover-item {
  display: flex;
  align-items: center;
  gap: 7px;
  width: 100%;
  padding-top: 6px;
  padding-bottom: 6px;
  padding-right: 10px;
  border: none;
  border-radius: 7px;
  background: transparent;
  color: color-mix(in srgb, var(--editorColor) 68%, transparent);
  font-size: 12px;
  line-height: 1.35;
  text-align: left;
  cursor: pointer;
  transition: background-color 0.13s ease, color 0.13s ease;
}

.minimap-popover-item:hover {
  background: color-mix(in srgb, var(--editorColor) 6%, transparent);
  color: var(--editorColor80);
}

.minimap-popover-item.is-active {
  background: color-mix(in srgb, var(--themeColor) 13%, transparent);
  color: var(--themeColor);
  font-weight: 500;
}

.minimap-item-dot {
  width: 4px;
  height: 4px;
  border-radius: 50%;
  flex-shrink: 0;
  background: currentColor;
  opacity: 0.45;
}

.minimap-popover-item.is-active .minimap-item-dot {
  opacity: 1;
  transform: scale(1.25);
}

.minimap-item-label {
  flex: 1;
  min-width: 0;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}

.minimap-pop-enter-active,
.minimap-pop-leave-active {
  transition: opacity 0.16s cubic-bezier(0.22, 1, 0.36, 1), transform 0.16s cubic-bezier(0.22, 1, 0.36, 1);
}

.minimap-pop-enter-from,
.minimap-pop-leave-to {
  opacity: 0;
  transform: translateY(-50%) translateX(8px) scale(0.96);
}
</style>

<style>
body.frosted-opaque .minimap-popover {
  background: var(--floatBgColor);
  backdrop-filter: none;
  -webkit-backdrop-filter: none;
}
</style>
