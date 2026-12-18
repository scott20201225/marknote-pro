<script setup lang="ts">
import { computed, onMounted, ref } from 'vue'
import '@marknotepro/file-icons/build/index.css'

const props = defineProps<{
  name: string
}>()

type FileIconsLike = {
  matchName: (name: string) => { getClass: (index: number, asArray: boolean) => string } | null
}

const fileIcons = ref<FileIconsLike | null>(null)

// The legacy `muya/lib/ui/fileIcons` wrapper added a `getClassByName(name)`
// helper around the raw package's `matchName(name)?.getClass(0, false)`.
// Inline that here so we depend on `@marknotepro/file-icons` directly.
const getClassByName = (name: string): string | null => {
  const icon = fileIcons.value?.matchName(name)
  return icon ? icon.getClass(0, false) : null
}

const className = computed<string[]>(() => {
  if (/\.smm$/i.test(props.name)) return ['mindmap-file-icon']
  if (/\.kdbx$/i.test(props.name)) return ['kdbx-file-icon']
  if (/\.kdbxe$/i.test(props.name)) return ['kdbxe-file-icon']
  if (/\.pdf$/i.test(props.name)) return ['pdf-file-icon']

  let classNames: string | null | undefined = getClassByName(
    props.name ? props.name : 'mock.md'
  )

  if (!classNames) {
    // Use fallback icon when the icon is unknown.
    classNames = getClassByName('mock.md')
  }
  return (classNames ?? '').split(/\s/)
})

onMounted(async() => {
  if (window.marknotepro?.env?.standalone) {
    return
  }

  try {
    const mod = await import('@marknotepro/file-icons')
    fileIcons.value = (mod.default ?? mod) as FileIconsLike
  } catch (error) {
    console.error('Failed to load file icons package.', error)
  }
})
</script>

<template>
  <span v-if="className[0] === 'mindmap-file-icon'" class="file-icon mindmap-file-icon">M</span>
  <span v-else-if="className[0] === 'kdbx-file-icon'" class="file-icon kdbx-file-icon">K</span>
  <span v-else-if="className[0] === 'kdbxe-file-icon'" class="file-icon kdbxe-file-icon">KE</span>
  <span v-else-if="className[0] === 'pdf-file-icon'" class="file-icon pdf-file-icon">P</span>
  <span v-else :class="className" class="file-icon" />
</template>

<style scoped>
.file-icon {
  flex-shrink: 0;
  margin-right: 4px;
}

.mindmap-file-icon,
.kdbx-file-icon,
.kdbxe-file-icon,
.pdf-file-icon {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  width: 17px;
  height: 17px;
  margin-right: 4px;
  border-radius: 5px;
  font-size: 10px;
  font-weight: 700;
  line-height: 1;
  font-family: -apple-system, BlinkMacSystemFont, 'SF Pro Text', 'Segoe UI', sans-serif;
}

.mindmap-file-icon {
  background: color-mix(in srgb, #7c7ff2 16%, transparent);
  color: #7c7ff2;
  box-shadow: inset 0 0 0 1px color-mix(in srgb, #7c7ff2 28%, transparent);
}

.kdbx-file-icon {
  background: color-mix(in srgb, #d9902b 16%, transparent);
  color: #d9902b;
  box-shadow: inset 0 0 0 1px color-mix(in srgb, #d9902b 28%, transparent);
}

.kdbxe-file-icon {
  background: color-mix(in srgb, #10b981 16%, transparent);
  color: #10b981;
  box-shadow: inset 0 0 0 1px color-mix(in srgb, #10b981 30%, transparent);
  font-size: 9px;
}

.pdf-file-icon {
  background: color-mix(in srgb, #eb5757 16%, transparent);
  color: #eb5757;
  box-shadow: inset 0 0 0 1px color-mix(in srgb, #eb5757 28%, transparent);
}
</style>
