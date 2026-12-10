<template>
  <el-tooltip :content="t('sideBar.icons.headingNumbering')" placement="bottom" :open-delay="400">
    <button
      class="titlebar-quick-button"
      :class="{ 'is-active': showHeadingNumbers }"
      type="button"
      :aria-label="t('sideBar.icons.headingNumbering')"
      :aria-pressed="showHeadingNumbers"
      @click="editorStore.TOGGLE_HEADING_NUMBERING()"
    >
      <span class="ordered-heading-icon" aria-hidden="true">
        <b>1.</b>
        <span class="ordered-heading-lines"><i /><i /></span>
      </span>
    </button>
  </el-tooltip>
  <el-tooltip
    v-if="showHeadingNumbers"
    :content="t('sideBar.icons.headingNumberingIncludeTopLevel')"
    placement="bottom"
    :open-delay="400"
  >
    <button
      class="titlebar-quick-button"
      :class="{ 'is-active': includesTopLevel }"
      type="button"
      :aria-label="t('sideBar.icons.headingNumberingIncludeTopLevel')"
      :aria-pressed="includesTopLevel"
      @click="editorStore.TOGGLE_HEADING_NUMBERING_TOP_LEVEL()"
    >
      <span class="heading-level-icon" aria-hidden="true">Hm</span>
    </button>
  </el-tooltip>
</template>

<script setup lang="ts">
import { computed } from 'vue'
import { storeToRefs } from 'pinia'
import { useI18n } from 'vue-i18n'
import { useEditorStore } from '@/store/editor'

const { t } = useI18n()
const editorStore = useEditorStore()
const { currentFile } = storeToRefs(editorStore)
const showHeadingNumbers = computed(() => currentFile.value?.showHeadingNumbers === true)
const includesTopLevel = computed(() => currentFile.value?.headingNumberingIncludesTopLevel === true)
</script>

<style scoped>
.ordered-heading-icon {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  box-sizing: border-box;
  gap: 2px;
  width: 20px;
  height: 20px;
  font-family: inherit;
}

.ordered-heading-icon b {
  display: block;
  font-size: 9px;
  font-weight: 600;
  line-height: 1;
  transform: translateY(0.5px);
}

.ordered-heading-lines {
  display: flex;
  flex-direction: column;
  justify-content: center;
  gap: 3px;
  height: 9px;
}

.ordered-heading-icon i {
  display: block;
  width: 8px;
  height: 1.2px;
  background: currentColor;
}

.heading-level-icon {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  width: 20px;
  height: 20px;
  font-family: inherit;
  font-size: 13px;
  font-weight: 700;
  line-height: 1;
}

.heading-level-icon::first-letter {
  font-size: 15px;
}
</style>
