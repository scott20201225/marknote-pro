<template>
  <el-dialog
    v-model="visible"
    :title="dialogTitle"
    width="500px"
    :close-on-click-modal="false"
    :close-on-press-escape="true"
    :show-close="true"
    :before-close="handleBeforeClose"
    class="host-key-dialog"
  >
    <div v-if="promptPayload" class="host-key-content">
      <div
        class="host-key-banner"
        :class="isMismatch ? 'is-mismatch' : 'is-unknown'"
      >
        <el-icon class="host-key-banner-icon">
          <WarningFilled v-if="isMismatch" />
          <InfoFilled v-else />
        </el-icon>
        <span>
          {{ isMismatch ? t('terminal.hostKey.mismatchWarning') : t('terminal.hostKey.unknownNotice') }}
        </span>
      </div>

      <div class="host-key-meta">
        <div class="meta-row">
          <span class="meta-label">{{ t('terminal.hostKey.host') }}</span>
          <span class="meta-value">
            {{ promptPayload.host }}:{{ promptPayload.port }}
            <el-tag v-if="promptPayload.isJumpHost" size="small" type="info" class="jump-badge">
              {{ t('terminal.hostKey.jumpHost') }}
            </el-tag>
          </span>
        </div>
        <div class="meta-row">
          <span class="meta-label">{{ t('terminal.hostKey.keyType') }}</span>
          <span class="meta-value mono">{{ promptPayload.keyType }}</span>
        </div>
        <div v-if="isMismatch && promptPayload.previousFingerprint" class="meta-row">
          <span class="meta-label">{{ t('terminal.hostKey.oldFingerprint') }}</span>
          <code class="fingerprint-box old">{{ promptPayload.previousFingerprint }}</code>
        </div>
        <div class="meta-row">
          <span class="meta-label">
            {{ isMismatch ? t('terminal.hostKey.newFingerprint') : t('terminal.hostKey.fingerprint') }}
          </span>
          <code class="fingerprint-box" :class="{ changed: isMismatch }">{{ promptPayload.fingerprint }}</code>
        </div>
      </div>
    </div>

    <template #footer>
      <template v-if="isMismatch">
        <el-button type="primary" autofocus @click="respond('reject')">
          {{ t('terminal.hostKey.reject') }}
        </el-button>
        <el-button type="danger" plain @click="respond('trust')">
          {{ t('terminal.hostKey.updateTrust') }}
        </el-button>
      </template>
      <template v-else>
        <el-button @click="respond('reject')">
          {{ t('terminal.hostKey.reject') }}
        </el-button>
        <el-button @click="respond('once')">
          {{ t('terminal.hostKey.allowOnce') }}
        </el-button>
        <el-button type="primary" autofocus @click="respond('trust')">
          {{ t('terminal.hostKey.trustAndSave') }}
        </el-button>
      </template>
    </template>
  </el-dialog>
</template>

<script setup lang="ts">
import { computed, ref, watch } from 'vue'
import { InfoFilled, WarningFilled } from '@element-plus/icons-vue'
import { t } from '@/i18n'
import { useTerminalStore } from '@/store/terminal'
import type { HostKeyAction, ITerminalHostKeyPrompt } from '@shared/types/terminal'

const terminalStore = useTerminalStore()

const visible = ref(false)
const promptPayload = ref<ITerminalHostKeyPrompt | null>(null)
let handled = false

const isMismatch = computed(() => promptPayload.value?.status === 'mismatch')

const dialogTitle = computed(() =>
  isMismatch.value ? t('terminal.hostKey.mismatchTitle') : t('terminal.hostKey.unknownTitle')
)

watch(
  () => terminalStore.pendingHostKey,
  (val) => {
    if (val) {
      handled = false
      promptPayload.value = val
      visible.value = true
    } else {
      handled = true
      visible.value = false
      promptPayload.value = null
    }
  },
  { immediate: true }
)

function respond(action: HostKeyAction): void {
  if (!promptPayload.value || handled) return
  handled = true
  const promptId = promptPayload.value.promptId
  terminalStore.sendHostKeyAnswer(promptId, action)
}

function handleBeforeClose(done: () => void): void {
  if (promptPayload.value && !handled) {
    respond('reject')
  }
  done()
}
</script>

<style scoped>
.host-key-content {
  display: flex;
  flex-direction: column;
  gap: 14px;
}

.host-key-banner {
  display: flex;
  align-items: flex-start;
  gap: 8px;
  padding: 10px 12px;
  border-radius: 6px;
  font-size: 13px;
  line-height: 1.45;
}

.host-key-banner.is-unknown {
  background: rgba(64, 158, 255, 0.12);
  border: 1px solid rgba(64, 158, 255, 0.3);
  color: var(--editorColor, #e0e0e0);
}

.host-key-banner.is-mismatch {
  background: rgba(245, 108, 108, 0.14);
  border: 1px solid rgba(245, 108, 108, 0.45);
  color: #f56c6c;
}

.host-key-banner-icon {
  margin-top: 2px;
  font-size: 16px;
  flex-shrink: 0;
}

.host-key-meta {
  display: flex;
  flex-direction: column;
  gap: 10px;
}

.meta-row {
  display: flex;
  flex-direction: column;
  gap: 4px;
}

.meta-label {
  font-size: 12px;
  color: var(--iconColor, #888);
}

.meta-value {
  font-size: 13px;
  color: var(--editorColor, #e0e0e0);
  display: flex;
  align-items: center;
  gap: 8px;
}

.meta-value.mono {
  font-family: Menlo, Monaco, Consolas, monospace;
}

.jump-badge {
  flex-shrink: 0;
}

.fingerprint-box {
  display: block;
  padding: 6px 10px;
  border-radius: 4px;
  background: var(--sideBarBgColor, #252526);
  border: 1px solid var(--itemBgColor, #333);
  font-family: Menlo, Monaco, Consolas, monospace;
  font-size: 12px;
  word-break: break-all;
  color: var(--editorColor, #e0e0e0);
}

.fingerprint-box.old {
  opacity: 0.78;
}

.fingerprint-box.changed {
  border-color: rgba(245, 108, 108, 0.5);
  color: #f56c6c;
}
</style>
