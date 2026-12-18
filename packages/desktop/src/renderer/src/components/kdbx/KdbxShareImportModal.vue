<template>
  <el-dialog
    v-model="visible"
    :title="streamOfferId ? t('kdbx.shareStreamImportTitle') : t('kdbx.shareImportTitle')"
    width="500px"
    append-to-body
    destroy-on-close
  >
    <div class="kdbx-share-import-body">
      <div v-if="streamOfferId" class="ksi-stream-banner">
        <div class="ksi-stream-title">🔐 {{ t('kdbx.incomingMemoryStreamTip') }}</div>
        <div class="ksi-stream-meta">
          <span v-if="streamPeerName">{{ streamPeerName }} · </span>{{ streamLabel }}
        </div>
      </div>

      <div v-else class="ksi-field">
        <label class="ksi-label">{{ t('kdbx.shareImportFileLabel') }}</label>
        <div class="ksi-file-row">
          <el-input v-model="importFilePath" readonly :placeholder="t('kdbx.shareImportFilePlaceholder')" />
          <el-button @click="browseImportFile">{{ t('kdbx.shareImportBrowse') }}</el-button>
        </div>
      </div>

      <div v-if="!streamOfferId" class="ksi-field">
        <label class="ksi-label">{{ t('kdbx.extractionCode') }}</label>
        <el-input
          v-model="extractionCode"
          type="password"
          show-password
          :placeholder="t('kdbx.extractionCodePlaceholder')"
          autocomplete="off"
        />
      </div>

      <div class="ksi-field">
        <label class="ksi-label">{{ t('kdbx.shareImportTargetVault') }}</label>
        <div class="ksi-file-row">
          <el-select
            v-model="targetVaultPath"
            filterable
            :placeholder="t('kdbx.shareImportSelectVaultPlaceholder')"
            style="flex: 1"
          >
            <el-option
              v-for="item in vaultOptions"
              :key="item.pathname"
              :label="item.label"
              :value="item.pathname"
            />
          </el-select>
          <el-button @click="browseTargetVault">{{ t('kdbx.shareImportChooseOtherVault') }}</el-button>
        </div>
      </div>

      <div v-if="selectedUnlockedVault" class="ksi-field">
        <label class="ksi-label">{{ t('kdbx.shareImportTargetGroup') }}</label>
        <el-select v-model="targetGroupId" style="width: 100%">
          <el-option
            v-for="g in targetGroupOptions"
            :key="g.id"
            :label="g.label"
            :value="g.id"
          />
        </el-select>
      </div>

      <div v-else-if="targetVaultPath" class="ksi-field">
        <label class="ksi-label">{{ t('kdbx.shareImportMasterPassword') }}</label>
        <el-input
          v-model="masterPassword"
          type="password"
          show-password
          :placeholder="t('kdbx.enterPassword')"
          autocomplete="current-password"
        />
      </div>
    </div>

    <template #footer>
      <el-button :disabled="submitting" @click="visible = false">{{ t('common.cancel') }}</el-button>
      <el-button
        type="primary"
        :loading="submitting"
        :disabled="!canSubmit"
        @click="submitImport"
      >
        {{ t('kdbx.import') }}
      </el-button>
    </template>
  </el-dialog>
</template>

<script setup lang="ts">
import { computed, onBeforeUnmount, onMounted, ref, watch } from 'vue'
import { ElMessage, ElMessageBox } from 'element-plus'
import { useI18n } from 'vue-i18n'
import bus from '@/bus'
import { useProjectStore } from '@/store/project'
import { extractIpcErrorMessage } from '@/util/ipcError'
import type { KdbxGroupSummary, KdbxUnlockedVaultInfo } from '@shared/types/kdbx'

const { t } = useI18n()
const projectStore = useProjectStore()
const visible = ref(false)
const streamOfferId = ref('')
const streamLabel = ref('')
const streamPeerName = ref('')
const importFilePath = ref('')
const extractionCode = ref('')
const unlockedVaults = ref<KdbxUnlockedVaultInfo[]>([])
const customVaultPath = ref('')
const targetVaultPath = ref('')
const targetGroupId = ref('')
const masterPassword = ref('')
const submitting = ref(false)

const selectedUnlockedVault = computed(
  () => unlockedVaults.value.find((v) => v.pathname === targetVaultPath.value) || null
)

const vaultOptions = computed(() => {
  const list = unlockedVaults.value.map((v) => ({
    pathname: v.pathname,
    label: `${v.name} (${t('kdbx.shareImportUnlockedTag')})`
  }))
  if (customVaultPath.value && !unlockedVaults.value.some((v) => v.pathname === customVaultPath.value)) {
    const fileName = customVaultPath.value.split(/[/\\]/).pop() || customVaultPath.value
    list.push({
      pathname: customVaultPath.value,
      label: `${fileName} (${t('kdbx.shareImportLockedTag')})`
    })
  }
  return list
})

const flattenGroups = (groups: KdbxGroupSummary[], prefix = ''): Array<{ id: string; label: string }> => {
  const out: Array<{ id: string; label: string }> = []
  for (const g of groups) {
    const name = g.isRoot ? t('kdbx.allGroups') : g.name
    const label = prefix ? `${prefix} / ${name}` : name
    out.push({ id: g.id, label })
    if (Array.isArray(g.groups) && g.groups.length > 0) {
      out.push(...flattenGroups(g.groups, label))
    }
  }
  return out
}

const targetGroupOptions = computed(() =>
  selectedUnlockedVault.value ? flattenGroups(selectedUnlockedVault.value.groups) : []
)

watch(selectedUnlockedVault, (vault) => {
  if (vault) {
    masterPassword.value = ''
    const first = targetGroupOptions.value[0]
    targetGroupId.value = first?.id || ''
  } else {
    targetGroupId.value = ''
  }
})

const canSubmit = computed(() => {
  if (!streamOfferId.value && (!importFilePath.value || !extractionCode.value.trim())) {
    return false
  }
  if (!targetVaultPath.value) {
    return false
  }
  if (!selectedUnlockedVault.value && !masterPassword.value) {
    return false
  }
  return true
})

const loadUnlockedVaults = async () => {
  try {
    const list = (await window.electron.ipcRenderer.invoke(
      'mt::kdbx::list-unlocked-vaults'
    )) as KdbxUnlockedVaultInfo[]
    unlockedVaults.value = Array.isArray(list) ? list : []
    if (!targetVaultPath.value && unlockedVaults.value.length > 0) {
      targetVaultPath.value = unlockedVaults.value[0].pathname
    }
  } catch {
    unlockedVaults.value = []
  }
}

const openModal = async (rawPayload?: unknown) => {
  const payload = (rawPayload && typeof rawPayload === 'object' ? rawPayload : undefined) as
    | { streamOfferId?: string; label?: string; peerName?: string; importFilePath?: string }
    | undefined
  streamOfferId.value = payload?.streamOfferId || ''
  streamLabel.value = payload?.label || ''
  streamPeerName.value = payload?.peerName || ''
  importFilePath.value = payload?.importFilePath || ''
  extractionCode.value = ''
  masterPassword.value = ''
  customVaultPath.value = ''
  targetVaultPath.value = ''
  targetGroupId.value = ''
  await loadUnlockedVaults()
  visible.value = true
}

const browseImportFile = async () => {
  const picked = await window.electron.ipcRenderer.invoke(
    'mt::kdbx::select-import-file',
    projectStore.projectTree?.pathname || undefined
  )
  if (picked) {
    streamOfferId.value = ''
    importFilePath.value = picked
  }
}

const browseTargetVault = async () => {
  const picked = await window.electron.ipcRenderer.invoke('mt::kdbx::select-target-vault-file')
  if (picked) {
    customVaultPath.value = picked
    targetVaultPath.value = picked
  }
}

const submitImport = async () => {
  if (!canSubmit.value || submitting.value) return
  submitting.value = true
  const importedFilePath = !streamOfferId.value ? importFilePath.value : ''
  try {
    const res = await window.electron.ipcRenderer.invoke('mt::kdbx::import-entries-to-vault', {
      streamOfferId: streamOfferId.value || undefined,
      importFilePath: streamOfferId.value ? undefined : importFilePath.value,
      extractionCode: streamOfferId.value ? undefined : extractionCode.value,
      targetVaultPath: targetVaultPath.value,
      targetGroupId: targetGroupId.value || undefined,
      masterPassword: selectedUnlockedVault.value ? undefined : masterPassword.value
    })
    visible.value = false
    ElMessage.success(t('kdbx.shareImportSuccess', { count: res.importedCount }))
    if (importedFilePath) {
      const baseName = importedFilePath.split(/[/\\]/).pop() || importedFilePath
      try {
        await ElMessageBox.confirm(
          t('kdbx.deleteTempKdbxeConfirm', { name: baseName }),
          t('kdbx.importSuccessTitle'),
          {
            confirmButtonText: t('common.yes'),
            cancelButtonText: t('common.no'),
            type: 'success'
          }
        )
        await window.electron.ipcRenderer.invoke('mt::kdbx::delete-import-file', importedFilePath)
        bus.emit('KDBX::kdbxe-deleted', importedFilePath)
        ElMessage.success(t('kdbx.tempKdbxeDeleted'))
      } catch {
        // User kept the .kdbxe file
      }
    }
  } catch (err) {
    ElMessage.error(extractIpcErrorMessage(err))
  } finally {
    submitting.value = false
  }
}

onMounted(() => {
  bus.on('KDBX::open-share-import', openModal)
})

onBeforeUnmount(() => {
  bus.off('KDBX::open-share-import', openModal)
})
</script>

<style scoped>
.kdbx-share-import-body {
  display: flex;
  flex-direction: column;
  gap: 14px;
}

.ksi-stream-banner {
  display: flex;
  flex-direction: column;
  gap: 4px;
  padding: 10px 12px;
  border-radius: 8px;
  border: 1px solid rgba(16, 185, 129, 0.35);
  background: rgba(16, 185, 129, 0.08);
}

.ksi-stream-title {
  font-size: 13px;
  font-weight: 600;
}

.ksi-stream-meta {
  font-size: 12px;
  opacity: 0.8;
}

.ksi-field {
  display: flex;
  flex-direction: column;
  gap: 6px;
}

.ksi-label {
  font-size: 13px;
  font-weight: 600;
}

.ksi-file-row {
  display: flex;
  gap: 8px;
}

.ksi-file-row .el-button {
  flex-shrink: 0;
  margin-left: 0;
}
</style>
