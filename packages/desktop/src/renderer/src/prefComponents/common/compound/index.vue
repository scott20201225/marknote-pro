<template>
  <section class="pref-compound-item">
    <div class="pref-compound-head">
      <slot name="head" />
    </div>
    <div class="pref-compound-body">
      <slot name="children" />
    </div>
    <div
      v-if="notes"
      class="notes"
    >
      {{ notes }}
    </div>
  </section>
</template>

<script setup lang="ts">
defineProps<{
  notes?: string
}>()
</script>

<style>
.pref-compound-item {
  font-size: 14px;
  user-select: none;
  margin: 22px 0;
  color: var(--editorColor);

  & .pref-compound-head h6.title {
    margin: 0;
    padding: 0 4px 8px;
    font-size: 12px;
    font-weight: 600;
    color: var(--editorColor50);
  }

  & .pref-compound-body {
    padding: 2px 16px;
    margin-top: 0;
    border-radius: 12px;
    background: color-mix(in srgb, var(--editorColor) 3.5%, var(--editorBgColor) 96.5%);
    border: 1px solid color-mix(in srgb, var(--editorColor) 7%, transparent);
  }

  & .pref-compound-body > section {
    margin: 0 !important;
    padding: 13px 0;
  }

  & .pref-compound-body > section:not(:last-child) {
    border-bottom: 1px solid color-mix(in srgb, var(--editorColor) 6%, transparent);
  }

  & .description {
    margin-bottom: 8px;
    & i {
      cursor: pointer;
      opacity: 0.7;
      color: var(--iconColor);
    }
    & i:hover {
      color: var(--themeColor);
    }
  }

  & .pref-compound-body .pref-switch-item .description {
    margin-bottom: 0;
  }
}
</style>
