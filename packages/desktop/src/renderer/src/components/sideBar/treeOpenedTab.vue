<template>
  <div
    class="opened-file"
    :title="file.pathname"
    :class="[{ active: currentFile?.id === file.id, unsaved: !file.isSaved }]"
    @click="selectFile(file)"
  >
    <span class="name">{{ displayName }}</span>
  </div>
</template>

<script setup lang="ts">
import { computed } from 'vue'
import { storeToRefs } from 'pinia'
import { useEditorStore } from '@/store/editor'
import type { TabDescriptor } from './types'

const props = defineProps<{
  file: TabDescriptor
}>()

const editorStore = useEditorStore()

const { currentFile } = storeToRefs(editorStore)
const displayName = computed(() => props.file.filename.replace(/\.md$/i, ''))

const selectFile = (file: TabDescriptor): void => {
  if (file.id !== currentFile.value?.id) {
    editorStore.UPDATE_CURRENT_FILE(file)
  }
}

</script>

<style scoped>
.opened-file {
  display: flex;
  align-items: center;
  user-select: none;
  height: 28px;
  line-height: 28px;
  margin: 1px 6px;
  padding: 0 10px 0 18px;
  border-radius: 7px;
  position: relative;
  color: var(--sideBarColor);
  transition: background-color 0.14s ease, color 0.14s ease;
  &:hover {
    background: color-mix(in srgb, var(--editorColor) 5.5%, transparent);
  }
  & > span {
    overflow: hidden;
    text-overflow: ellipsis;
    white-space: nowrap;
  }
}
.opened-file.active {
  background: color-mix(in srgb, var(--themeColor) 13%, transparent);
  color: var(--themeColor);
  font-weight: 500;
}
.unsaved.opened-file::before {
  content: '';
  width: 6px;
  height: 6px;
  border-radius: 50%;
  background: #e6a23c;
  position: absolute;
  top: 11px;
  left: 7px;
}
</style>
