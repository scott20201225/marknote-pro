<template>
  <div
    v-show="visible"
    class="sftp-drawer-container"
    :class="{ open: visible }"
    @dragover.prevent
    @drop.prevent="handleDrop"
  >
    <!-- Header -->
    <div class="sftp-header">
      <div class="sftp-title-area">
        <el-icon><FolderOpened /></el-icon>
        <span class="sftp-title">{{ t('terminal.sftp.title') }}</span>
      </div>
      <div class="sftp-header-actions">
        <el-button size="small" :icon="Refresh" circle :title="t('terminal.sftp.refresh')" @click="refreshDir" />
        <el-button size="small" :icon="FolderAdd" circle :title="t('terminal.sftp.newFolder')" @click="promptNewFolder" />
        <!-- 新建文件 (带常用格式下拉选择) -->
        <el-dropdown trigger="hover" placement="bottom-end">
          <el-button
            size="small"
            :icon="DocumentAdd"
            circle
            :title="t('terminal.sftp.newFile')"
            @click="promptNewFileCustom()"
          />
          <template #dropdown>
            <el-dropdown-menu class="sftp-header-dropdown-menu">
              <el-dropdown-item
                v-for="tpl in commonFileTemplates"
                :key="tpl.ext"
                @click="promptNewFileWithTemplate(tpl)"
              >
                <div class="header-tpl-row">
                  <span class="tpl-label">{{ tpl.label }}</span>
                  <span class="tpl-ext">.{{ tpl.ext }}</span>
                </div>
              </el-dropdown-item>
              <el-dropdown-item divided @click="promptNewFileCustom()">
                <div class="header-tpl-row">
                  <span>{{ t('terminal.sftp.customFile') }}</span>
                </div>
              </el-dropdown-item>
            </el-dropdown-menu>
          </template>
        </el-dropdown>
        <el-button size="small" :icon="Upload" circle :title="t('terminal.sftp.upload')" @click="triggerUpload" />
        <el-button size="small" :icon="Close" circle :title="t('terminal.sftp.close')" @click="$emit('close')" />
      </div>
    </div>

    <!-- Breadcrumb Path Bar -->
    <div class="sftp-path-bar">
      <el-button size="small" :icon="ArrowLeft" :disabled="pathHistory.length <= 1" circle :title="t('terminal.sftp.back')" @click="navigateBack" />
      <el-input
        v-model="currentPath"
        size="small"
        :placeholder="t('terminal.sftp.pathPlaceholder')"
        @keyup.enter="onPathEnter"
      >
        <template #prefix>
          <el-icon><Location /></el-icon>
        </template>
      </el-input>
    </div>

    <div v-if="currentHostBadge" class="sftp-host-state">
      <span class="sftp-host-dot" :class="{ target: currentStatsStatus !== 'bastion' && currentHostStats?.onBastionHost === false, bastion: currentStatsStatus === 'bastion' || currentHostStats?.onBastionHost === true }"></span>
      <span class="sftp-host-name" :title="currentHostBadge">{{ currentHostBadge }}</span>
    </div>

    <!-- File List -->
    <div v-loading="loading" class="sftp-file-list" @contextmenu.prevent="handleListContextMenu($event)">
      <div
        v-if="currentPath !== '/' && currentPath !== ''"
        class="sftp-file-row sftp-up-row"
        @dblclick="navigateParent"
      >
        <el-icon class="file-icon folder"><Folder /></el-icon>
        <span class="file-name">.. ({{ t('terminal.sftp.parentDir') }})</span>
      </div>

      <div
        v-for="item in fileList"
        :key="item.path"
        class="sftp-file-row"
        :class="{ active: selectedItem?.path === item.path }"
        @click="selectedItem = item"
        @dblclick="handleItemDblClick(item)"
        @contextmenu.stop.prevent="openContextMenu(item, $event)"
      >
        <el-icon class="file-icon" :class="item.isDirectory ? 'folder' : 'file'">
          <Folder v-if="item.isDirectory" />
          <Document v-else />
        </el-icon>
        <span class="file-name" :title="item.name">{{ item.name }}</span>
        <span class="file-size">{{ item.isDirectory ? '-' : formatSize(item.size) }}</span>
        <span class="file-time">{{ formatDate(item.modifyTime) }}</span>
      </div>

      <div v-if="directoryError && !loading" class="sftp-empty sftp-error-state">
        <el-icon :size="24" style="margin-bottom: 8px"><WarningFilled /></el-icon>
        <div>{{ t('terminal.sftp.loadFailed', { error: directoryError }) }}</div>
        <el-button size="small" style="margin-top: 10px" @click="refreshDir">{{ t('terminal.sftp.refresh') }}</el-button>
      </div>
      <div v-else-if="sessionStatus === 'connecting'" class="sftp-empty">
        <el-icon class="is-loading" :size="24" style="margin-bottom: 8px"><Loading /></el-icon>
        <div>{{ t('terminal.sftp.connecting') }}</div>
        <div style="font-size: 11px; opacity: 0.7; margin-top: 4px">{{ t('terminal.sftp.waitAuth') }}</div>
      </div>
      <div v-else-if="fileList.length === 0 && !loading" class="sftp-empty">
        {{ t('terminal.sftp.emptyDir') }}
      </div>
    </div>

    <!-- Transfers Progress Bar -->
    <div v-if="transfers.length > 0 && isTransfersPanelVisible" class="sftp-transfers-panel">
      <div class="transfers-header">
        <span class="transfers-title">{{ t('terminal.sftp.transferTasks') }} ({{ transfers.length }})</span>
        <div class="transfers-actions">
          <button
            type="button"
            class="transfers-action-btn"
            :title="t('terminal.sftp.clearTransfers')"
            @click="clearAllTransfers"
          >
            {{ t('terminal.sftp.clearTransfers') }}
          </button>
          <button
            type="button"
            class="transfers-icon-btn"
            :title="t('terminal.sftp.hideTransfers')"
            @click="hideTransfersPanel"
          >
            <el-icon><ArrowDown /></el-icon>
          </button>
        </div>
      </div>
      <div class="transfers-list">
        <div v-for="item in transfers" :key="item.id" class="transfer-row" :class="`is-${item.status}`">
          <div class="transfer-info">
            <span class="transfer-name" :title="item.name">{{ item.name }}</span>
            <div class="transfer-meta">
              <span class="transfer-percent">
                {{ item.status === 'error' ? t('terminal.sftp.transferFailedBadge') : item.status === 'completed' ? '100%' : `${item.percent}%` }}
              </span>
              <button
                type="button"
                class="transfer-dismiss-btn"
                :title="t('terminal.sftp.dismissTransfer')"
                @click="dismissTransfer(item)"
              >
                <el-icon><Close /></el-icon>
              </button>
            </div>
          </div>
          <el-progress
            :percentage="item.percent"
            :status="item.status === 'error' ? 'exception' : item.status === 'completed' ? 'success' : ''"
            :stroke-width="4"
            :show-text="false"
          />
          <div v-if="item.status === 'error' && item.error" class="transfer-error-text" :title="item.error">
            {{ getSftpErrorMessage(item.error) }}
          </div>
        </div>
      </div>
    </div>
    <div v-else-if="transfers.length > 0" class="sftp-transfers-collapsed-bar">
      <button
        type="button"
        class="transfers-collapsed-toggle"
        :title="t('terminal.sftp.showTransfers')"
        @click="showTransfersPanel"
      >
        <span
          class="transfers-status-dot"
          :class="{ 'is-error': hasErrorTransfer, 'is-active': hasActiveTransfer }"
        />
        <span>{{ t('terminal.sftp.transferTasks') }} ({{ transfers.length }})</span>
        <el-icon><ArrowUp /></el-icon>
      </button>
      <button
        type="button"
        class="transfers-action-btn"
        :title="t('terminal.sftp.clearTransfers')"
        @click="clearAllTransfers"
      >
        {{ t('terminal.sftp.clearTransfers') }}
      </button>
    </div>

    <!-- Remote File Editor Dialog -->
    <el-dialog
      v-model="editorDialog.visible"
      :title="t('terminal.sftp.editTitle', { name: editorDialog.name })"
      width="72%"
      top="7vh"
      destroy-on-close
      append-to-body
      class="sftp-editor-dialog"
      :before-close="handleBeforeCloseEditor"
    >
      <div v-loading="editorDialog.loading" class="sftp-editor-body">
        <el-input
          v-model="editorDialog.content"
          type="textarea"
          :rows="22"
          class="sftp-code-editor"
          spellcheck="false"
          placeholder=""
          @keydown.ctrl.s.prevent="handleSaveEditor(true)"
          @keydown.meta.s.prevent="handleSaveEditor(true)"
        />
      </div>
      <template #footer>
        <span v-if="editorDialog.saving" class="editor-saving-badge">
          <el-icon class="is-loading"><Loading /></el-icon> {{ t('terminal.sftp.saving') }}
        </span>
        <span v-else-if="editorDialog.content !== editorDialog.originalContent" class="editor-dirty-badge">
          * {{ t('terminal.sftp.unsavedChanges') }} ({{ isOsx ? '⌘+S' : 'Ctrl+S' }})
        </span>
        <span v-else class="editor-saved-badge">
          <el-icon><Check /></el-icon> {{ t('terminal.sftp.saved') }}
        </span>
        <el-button @click="handleBeforeCloseEditor(() => { editorDialog.visible = false })">{{ t('terminal.sftp.cancel') }}</el-button>
        <el-button type="primary" :loading="editorDialog.saving" @click="handleSaveEditor(true)">
          {{ t('terminal.sftp.save') }}
        </el-button>
      </template>
    </el-dialog>

    <!-- Hidden file input for upload -->
    <input ref="fileInputRef" type="file" multiple style="display: none" @change="onFilesSelected" />
  </div>
</template>

<script setup lang="ts">
import { ref, computed, watch, onMounted, onBeforeUnmount } from 'vue'
import {
  FolderOpened,
  Folder,
  FolderAdd,
  Document,
  DocumentAdd,
  Refresh,
  Upload,
  Download,
  Delete,
  Edit,
  Close,
  ArrowLeft,
  ArrowUp,
  ArrowDown,
  Location,
  Loading,
  Check,
  WarningFilled
} from '@element-plus/icons-vue'
import { ElMessage, ElMessageBox } from 'element-plus'
import {
  confirmAndClearTransfers,
  confirmAndDismissTransfer,
  isActiveSftpTransfer,
  isCancelledTransferError as matchCancelledTransferError,
  resolveTransferModeWithChoice,
  type SftpTransferMode
} from './sftpTransferHelpers'
import { popupContextMenu, type ContextMenuItem } from '@/contextMenu/popupMenu'
import { t } from '@/i18n'
import { isOsx } from '@/util'
import { useTerminalStore } from '@/store/terminal'
import type { ISftpFileItem, ISftpTransferProgress } from '@shared/types/terminal'

const props = defineProps<{
  visible: boolean
  sessionId: string | null
  sessionStatus?: string
}>()

defineEmits<{
  (e: 'close'): void
}>()

const terminalStore = useTerminalStore()

const currentPath = ref<string>('')
const pathHistory = ref<string[]>([''])
const fileList = ref<ISftpFileItem[]>([])
const loading = ref(false)
const directoryError = ref('')
const selectedItem = ref<ISftpFileItem | null>(null)

function isCancelledTransferError(input: unknown): boolean {
  return matchCancelledTransferError(input)
}

function getSftpErrorMessage(input: unknown): string {
  let message = input instanceof Error ? input.message : typeof input === 'string' ? input : String((input as any)?.message ?? input ?? '')
  for (let i = 0; i < 3; i++) {
    message = message
      .replace(/^Error invoking remote method '[^']+':\s*/, '')
      .replace(/^Error:\s*/, '')
      .trim()
  }
  if (/permission denied|access denied|not allowed|operation not permitted/i.test(message)) {
    return t('terminal.sftp.permissionDenied')
  }
  return message
}

const commonFileTemplates = [
  { label: 'Text', ext: 'txt', defaultName: 'new_file.txt' },
  { label: 'YAML', ext: 'yml', defaultName: 'config.yml' },
  { label: 'YAML', ext: 'yaml', defaultName: 'config.yaml' },
  { label: 'XML', ext: 'xml', defaultName: 'data.xml' },
  { label: 'JSON', ext: 'json', defaultName: 'config.json' },
  { label: 'Markdown', ext: 'md', defaultName: 'README.md' },
  { label: 'Shell', ext: 'sh', defaultName: 'script.sh' },
  { label: 'Config', ext: 'conf', defaultName: 'app.conf' },
  { label: 'Env', ext: 'env', defaultName: '.env' },
  { label: 'SQL', ext: 'sql', defaultName: 'query.sql' },
  { label: 'Log', ext: 'log', defaultName: 'app.log' },
  { label: 'Python', ext: 'py', defaultName: 'main.py' }
]
const transfers = computed(() => {
  const sid = props.sessionId
  if (!sid) return []
  return terminalStore.sftpTransfers.filter((item) => item.sessionId === sid)
})
const isTransfersPanelVisible = computed(() => {
  const sid = props.sessionId
  if (!sid) return false
  return terminalStore.isSftpTransfersVisible(sid)
})
const hasActiveTransfer = computed(() =>
  transfers.value.some((item) => item.status === 'pending' || item.status === 'transferring')
)
const hasErrorTransfer = computed(() =>
  transfers.value.some((item) => item.status === 'error')
)

function isActiveTransfer(item: { status?: string }): boolean {
  return isActiveSftpTransfer(item)
}

async function dismissTransfer(item: { id: string; status?: string }): Promise<void> {
  if (!props.sessionId) return
  await confirmAndDismissTransfer({
    sessionId: props.sessionId,
    item,
    confirm: async () => {
      await ElMessageBox.confirm(
        t('terminal.sftp.dismissActiveConfirm'),
        t('terminal.sftp.activeTransfersTitle'),
        {
          confirmButtonText: t('terminal.sftp.terminate'),
          cancelButtonText: t('terminal.sftp.cancel'),
          type: 'warning'
        }
      )
    },
    cancelTransfers: (sessionId, transferIds) => terminalStore.cancelSftpTransfers(sessionId, transferIds),
    dismissTransfer: (transferId) => terminalStore.dismissSftpTransfer(transferId),
    notifyCancelled: () => ElMessage.info(t('terminal.sftp.transferCancelled'))
  })
}

async function clearAllTransfers(): Promise<void> {
  if (!props.sessionId) return
  await confirmAndClearTransfers({
    sessionId: props.sessionId,
    getTransfers: () => transfers.value,
    confirm: async (count) => {
      await ElMessageBox.confirm(
        t('terminal.sftp.clearActiveConfirm', { count }),
        t('terminal.sftp.activeTransfersTitle'),
        {
          confirmButtonText: t('terminal.sftp.terminate'),
          cancelButtonText: t('terminal.sftp.cancel'),
          type: 'warning'
        }
      )
    },
    cancelTransfers: (sessionId, transferIds) => terminalStore.cancelSftpTransfers(sessionId, transferIds),
    clearTransfers: (sessionId) => terminalStore.clearSftpTransfers(sessionId, 'all'),
    notifyCancelled: () => ElMessage.info(t('terminal.sftp.transferCancelled'))
  })
}

function hideTransfersPanel(): void {
  if (!props.sessionId) return
  terminalStore.setSftpTransfersVisible(props.sessionId, false)
}

function showTransfersPanel(): void {
  if (!props.sessionId) return
  terminalStore.setSftpTransfersVisible(props.sessionId, true)
}
const fileInputRef = ref<HTMLInputElement | null>(null)
const targetUploadDir = ref<string>('')

const TEXT_EXTENSIONS = new Set([
  'txt', 'md', 'json', 'yml', 'yaml', 'ini', 'conf', 'cnf', 'cfg', 'sh', 'bash', 'zsh',
  'env', 'xml', 'log', 'js', 'ts', 'jsx', 'tsx', 'py', 'c', 'h', 'cpp', 'hpp',
  'css', 'scss', 'less', 'html', 'vue', 'toml', 'properties', 'sql', 'gitignore',
  'dockerfile', 'service', 'rc', 'config'
])

function isEditableTextFile(name: string): boolean {
  if (!name) return false
  const lower = name.toLowerCase()
  if (lower === 'dockerfile' || lower.startsWith('.env') || lower.startsWith('.git') || lower.endsWith('rc')) {
    return true
  }
  const ext = lower.split('.').pop() || ''
  return TEXT_EXTENSIONS.has(ext)
}

const editorDialog = ref<{
  visible: boolean
  loading: boolean
  saving: boolean
  path: string
  name: string
  content: string
  originalContent: string
  lineEnding: '\r\n' | '\n'
}>({
  visible: false,
  loading: false,
  saving: false,
  path: '',
  name: '',
  content: '',
  originalContent: '',
  lineEnding: '\n'
})

function onPathEnter(): void {
  void loadDir(currentPath.value).catch(() => {})
}

let loadRequestId = 0
async function loadDir(path: string, silentError = false): Promise<void> {
  if (!props.sessionId) return
  if (props.sessionStatus && props.sessionStatus !== 'connected') return
  const requestId = ++loadRequestId
  loading.value = true
  if (!silentError) directoryError.value = ''
  try {
    const result: any = await window.electron.ipcRenderer.invoke(
      'mt::terminal:sftp-list',
      props.sessionId,
      path
    )
    if (requestId !== loadRequestId) return
    const list = Array.isArray(result) ? result : result?.items
    const resolvedPath = Array.isArray(result)
      ? (result as any).currentPath
      : result?.currentPath
    if (Array.isArray(list)) {
      fileList.value = list
      const nextPath = resolvedPath || path || '/'
      currentPath.value = nextPath
      if (pathHistory.value.length === 1 && !pathHistory.value[0]) {
        pathHistory.value = [nextPath]
      }
    }
    directoryError.value = ''
  } catch (err: any) {
    if (requestId !== loadRequestId) return
    if (!silentError) {
      directoryError.value = getSftpErrorMessage(err)
    }
    throw err
  } finally {
    if (requestId === loadRequestId) loading.value = false
  }
}

async function refreshDir(): Promise<void> {
  try {
    await loadDir(currentPath.value)
  } catch {
    // Error is rendered inside the SFTP drawer.
  }
}

function navigateParent(): void {
  const parts = currentPath.value.split('/').filter(Boolean)
  parts.pop()
  const parent = '/' + parts.join('/')
  goToPath(parent || '/')
}

async function navigateBack(): Promise<void> {
  if (pathHistory.value.length <= 1) return
  const prev = pathHistory.value[pathHistory.value.length - 2]
  try {
    await loadDir(prev)
    pathHistory.value.pop()
  } catch {
    // Keep current path and history intact when navigation fails.
  }
}

async function goToPath(targetPath: string): Promise<void> {
  try {
    await loadDir(targetPath)
    pathHistory.value.push(currentPath.value || targetPath)
  } catch {
    // Keep current path and history intact when navigation fails.
  }
}

function handleItemDblClick(item: ISftpFileItem): void {
  if (item.isDirectory) {
    goToPath(item.path)
  } else {
    // Download
    downloadFile(item)
  }
}

async function promptNewFolder(): Promise<void> {
  if (!props.sessionId) return
  try {
    const { value: folderName } = await ElMessageBox.prompt(
      t('terminal.sftp.newFolderPrompt'),
      t('terminal.sftp.newFolder'),
      {
        confirmButtonText: t('terminal.sftp.create'),
        cancelButtonText: t('terminal.sftp.cancel'),
        inputValidator: (val) => {
          const trimmed = (val || '').trim()
          if (!trimmed) {
            return t('terminal.sftp.newFolderPrompt')
          }
          if (/[\\/]|[\x00-\x1f\x7f]/.test(trimmed) || trimmed === '.' || trimmed === '..') {
            return t('terminal.sftp.invalidName')
          }
          return true
        }
      }
    )
    if (folderName && folderName.trim()) {
      const fullPath = `${currentPath.value.replace(/\/$/, '')}/${folderName.trim()}`
      await window.electron.ipcRenderer.invoke('mt::terminal:sftp-mkdir', props.sessionId, fullPath)
      ElMessage.success(t('terminal.sftp.createSuccess'))
      refreshDir()
    }
  } catch (err: any) {
    if (err && err !== 'cancel' && err !== 'close') {
      ElMessage.error(t('terminal.sftp.createFailed', { error: getSftpErrorMessage(err) }))
    }
  }
}

async function chooseTransferMode(kind: 'download' | 'upload', targetLabel: string): Promise<SftpTransferMode | 'cancel'> {
  if (!props.sessionId) return 'cancel'
  const isUpload = kind === 'upload'
  return resolveTransferModeWithChoice({
    sessionId: props.sessionId,
    getTransferOptions: (sessionId) =>
      window.electron.ipcRenderer.invoke('mt::terminal:sftp-transfer-options', sessionId),
    promptMode: async (): Promise<SftpTransferMode | 'cancel'> => {
      try {
        await ElMessageBox.confirm(
          t(
            isUpload ? 'terminal.sftp.chooseUploadModeMessage' : 'terminal.sftp.chooseDownloadModeMessage',
            isUpload ? { dir: targetLabel } : { name: targetLabel }
          ),
          t(isUpload ? 'terminal.sftp.chooseUploadModeTitle' : 'terminal.sftp.chooseDownloadModeTitle'),
          {
            confirmButtonText: t(isUpload ? 'terminal.sftp.zmodemUploadMode' : 'terminal.sftp.zmodemMode'),
            cancelButtonText: t('terminal.sftp.sftpMode'),
            distinguishCancelAndClose: true,
            type: 'info'
          }
        )
        return 'zmodem'
      } catch (action) {
        return action === 'cancel' ? 'sftp' : 'cancel'
      }
    }
  })
}

async function startUpload(targetDir = ''): Promise<void> {
  if (!props.sessionId) return
  const baseDir = targetDir || currentPath.value
  try {
    const mode = await chooseTransferMode('upload', baseDir)
    if (mode === 'cancel') return
    if (mode === 'zmodem') {
      await window.electron.ipcRenderer.invoke(
        'mt::terminal:sftp-upload',
        props.sessionId,
        '',
        baseDir,
        { mode: 'zmodem', remoteDir: baseDir }
      )
      ElMessage.info(t('terminal.sftp.zmodemUploadStarted', { dir: baseDir }))
      return
    }
    targetUploadDir.value = targetDir
    fileInputRef.value?.click()
  } catch (err: any) {
    ElMessage.error(t('terminal.sftp.uploadFailed', { name: baseDir, error: getSftpErrorMessage(err) }))
  }
}

function triggerUpload(): void {
  void startUpload('')
}

function handleContextUploadToDir(dirItem: ISftpFileItem): void {
  void startUpload(dirItem.path)
}

function handleContextUploadCurrent(): void {
  void startUpload(currentPath.value)
}

async function onFilesSelected(event: Event): Promise<void> {
  const target = event.target as HTMLInputElement
  if (!target.files || !props.sessionId) return

  const baseDir = targetUploadDir.value || currentPath.value
  targetUploadDir.value = ''

  for (let i = 0; i < target.files.length; i++) {
    const file = target.files[i]
    const localPath = window.electron.webUtils.getPathForFile(file)
    if (!localPath) {
      ElMessage.error(t('terminal.sftp.uploadFailed', { name: file.name, error: 'Unable to resolve local file path' }))
      continue
    }
    const remotePath = `${baseDir.replace(/\/$/, '')}/${file.name}`
    try {
      await window.electron.ipcRenderer.invoke(
        'mt::terminal:sftp-upload',
        props.sessionId,
        localPath,
        remotePath
      )
      ElMessage.success(t('terminal.sftp.uploadSuccess', { name: file.name }))
    } catch (e: any) {
      if (isCancelledTransferError(e)) break
      ElMessage.error(t('terminal.sftp.uploadFailed', { name: file.name, error: getSftpErrorMessage(e) }))
    }
  }
  target.value = ''
  refreshDir()
}

async function handleDrop(e: DragEvent): Promise<void> {
  if (!props.sessionId || !e.dataTransfer?.files?.length) return
  const files = e.dataTransfer.files
  const resolvedFiles: Array<{ name: string; localPath: string }> = []

  for (let i = 0; i < files.length; i++) {
    const file = files[i]
    const localPath = window.electron.webUtils.getPathForFile(file)
    if (!localPath) {
      ElMessage.error(t('terminal.sftp.uploadFailed', { name: file.name, error: 'Unable to resolve local file path' }))
      continue
    }
    resolvedFiles.push({ name: file.name, localPath })
  }
  if (resolvedFiles.length === 0) return

  try {
    const mode = await chooseTransferMode('upload', currentPath.value)
    if (mode === 'cancel') return

    if (mode === 'zmodem') {
      const firstRemotePath = `${currentPath.value.replace(/\/$/, '')}/${resolvedFiles[0].name}`
      await window.electron.ipcRenderer.invoke(
        'mt::terminal:sftp-upload',
        props.sessionId,
        resolvedFiles[0].localPath,
        firstRemotePath,
        {
          mode: 'zmodem',
          remoteDir: currentPath.value,
          localPaths: resolvedFiles.map((item) => item.localPath)
        }
      )
      ElMessage.info(t('terminal.sftp.zmodemUploadStarted', { dir: currentPath.value }))
      return
    }
  } catch (err: any) {
    ElMessage.error(t('terminal.sftp.uploadFailed', { name: resolvedFiles[0].name, error: getSftpErrorMessage(err) }))
    return
  }

  for (const item of resolvedFiles) {
    const remotePath = `${currentPath.value.replace(/\/$/, '')}/${item.name}`
    try {
      await window.electron.ipcRenderer.invoke(
        'mt::terminal:sftp-upload',
        props.sessionId,
        item.localPath,
        remotePath
      )
      ElMessage.success(t('terminal.sftp.uploadSuccess', { name: item.name }))
    } catch (err: any) {
      if (isCancelledTransferError(err)) break
      ElMessage.error(t('terminal.sftp.uploadFailed', { name: item.name, error: getSftpErrorMessage(err) }))
    }
  }
  refreshDir()
}

async function downloadFile(item: ISftpFileItem): Promise<void> {
  if (!props.sessionId || item.isDirectory) return

  try {
    const mode = await chooseTransferMode('download', item.name)
    if (mode === 'cancel') return

    if (mode === 'zmodem') {
      await window.electron.ipcRenderer.invoke(
        'mt::terminal:sftp-download',
        props.sessionId,
        item.path,
        undefined,
        'zmodem'
      )
      ElMessage.info(t('terminal.sftp.zmodemStarted', { name: item.name }))
      return
    }

    ElMessage.info(t('terminal.sftp.downloading', { name: item.name }))
    const res: any = await window.electron.ipcRenderer.invoke(
      'mt::terminal:sftp-download',
      props.sessionId,
      item.path,
      undefined,
      'sftp'
    )
    if (res?.canceled) {
      return
    }
    ElMessage.success(t('terminal.sftp.downloadComplete', { name: item.name }))
  } catch (err: any) {
    if (!isCancelledTransferError(err)) {
      ElMessage.error(t('terminal.sftp.downloadFailed', { error: getSftpErrorMessage(err) }))
    }
  }
}

function buildNewFileSubmenuItem(inFolder?: ISftpFileItem | null): ContextMenuItem {
  return {
    label: t('terminal.sftp.newFile'),
    submenu: [
      ...commonFileTemplates.map((tpl) => ({
        label: `${tpl.label} (.${tpl.ext})`,
        click: () => { void promptNewFileWithTemplate(tpl, inFolder) }
      })),
      { type: 'separator' },
      { label: t('terminal.sftp.customFile'), click: () => { void promptNewFileCustom(inFolder) } }
    ]
  }
}

function handleListContextMenu(e: MouseEvent): void {
  const target = e.target as HTMLElement
  if (target.closest('.sftp-file-row')) {
    return
  }
  openEmptyContextMenu(e)
}

function openEmptyContextMenu(e: MouseEvent): void {
  selectedItem.value = null
  const items: ContextMenuItem[] = [
    { label: t('terminal.sftp.uploadToDir'), click: () => handleContextUploadCurrent() },
    buildNewFileSubmenuItem(),
    { label: t('terminal.sftp.newFolder'), click: () => { void promptNewFolder() } },
    { type: 'separator' },
    { label: t('terminal.sftp.refresh'), click: () => handleContextRefresh() }
  ]
  popupContextMenu(items, { x: e.clientX, y: e.clientY })
}

function openContextMenu(item: ISftpFileItem, e: MouseEvent): void {
  selectedItem.value = item
  const items: ContextMenuItem[] = item.isDirectory
    ? [
        { label: t('terminal.sftp.openDir'), click: () => handleContextOpen(item) },
        { label: t('terminal.sftp.uploadToDir'), click: () => handleContextUploadToDir(item) },
        buildNewFileSubmenuItem(item),
        { label: t('terminal.sftp.rename'), click: () => { void handleContextRename(item) } },
        { type: 'separator' },
        { label: t('terminal.sftp.deleteDir'), click: () => { void handleContextDelete(item) } }
      ]
    : [
        { label: t('terminal.sftp.downloadFile'), click: () => handleContextDownload(item) },
        ...(isEditableTextFile(item.name)
          ? [{ label: t('terminal.sftp.editFile'), click: () => { void handleContextEdit(item) } }]
          : []),
        buildNewFileSubmenuItem(),
        { label: t('terminal.sftp.rename'), click: () => { void handleContextRename(item) } },
        { label: t('terminal.sftp.uploadToDir'), click: () => handleContextUploadCurrent() },
        { type: 'separator' },
        { label: t('terminal.sftp.deleteFile'), click: () => { void handleContextDelete(item) } }
      ]
  popupContextMenu(items, { x: e.clientX, y: e.clientY })
}

function handleContextOpen(item: ISftpFileItem): void {
  goToPath(item.path)
}

function handleContextDownload(item: ISftpFileItem): void {
  downloadFile(item)
}

function handleContextRefresh(): void {
  refreshDir()
}

async function createFile(dirPath: string, fileName: string): Promise<void> {
  if (!props.sessionId || !fileName || !fileName.trim()) return
  const trimmedName = fileName.trim()
  if (/[\\/]|[\x00-\x1f\x7f]/.test(trimmedName) || trimmedName === '.' || trimmedName === '..') {
    ElMessage.error(t('terminal.sftp.invalidName'))
    return
  }
  if (dirPath === currentPath.value) {
    if (fileList.value.some((item) => item.name === trimmedName)) {
      ElMessage.error(t('terminal.sftp.fileExists'))
      return
    }
  } else {
    try {
      const result: any = await window.electron.ipcRenderer.invoke(
        'mt::terminal:sftp-list',
        props.sessionId,
        dirPath
      )
      const items: ISftpFileItem[] = Array.isArray(result) ? result : result?.items
      if (Array.isArray(items) && items.some((item) => item.name === trimmedName)) {
        ElMessage.error(t('terminal.sftp.fileExists'))
        return
      }
    } catch (err: any) {
      ElMessage.error(t('terminal.sftp.createFileFailed', { error: getSftpErrorMessage(err) }))
      return
    }
  }
  const fullPath = `${dirPath.replace(/\/$/, '')}/${trimmedName}`
  try {
    await window.electron.ipcRenderer.invoke(
      'mt::terminal:sftp-write',
      props.sessionId,
      fullPath,
      ''
    )
    ElMessage.success(t('terminal.sftp.createFileSuccess'))
    if (dirPath !== currentPath.value) {
      await goToPath(dirPath)
    } else {
      await refreshDir()
    }
    const found = fileList.value.find((f) => f.name === trimmedName)
    if (found) {
      selectedItem.value = found
    }
  } catch (err: any) {
    ElMessage.error(t('terminal.sftp.createFileFailed', { error: getSftpErrorMessage(err) }))
  }
}

async function promptNewFileWithTemplate(tpl: { label: string; ext: string; defaultName: string }, inFolder?: ISftpFileItem | null): Promise<void> {
  if (!props.sessionId) return

  const targetDir = inFolder?.isDirectory ? inFolder.path : currentPath.value

  try {
    const { value: fileName } = await ElMessageBox.prompt(
      t('terminal.sftp.newFilePrompt'),
      `${t('terminal.sftp.newFile')} (${tpl.label})`,
      {
        inputValue: tpl.defaultName,
        confirmButtonText: t('terminal.sftp.create'),
        cancelButtonText: t('terminal.sftp.cancel'),
        inputValidator: (val) => {
          if (!val || !val.trim()) {
            return t('terminal.sftp.nameCannotBeEmpty')
          }
          const trimmed = (val || '').trim()
          if (/[/\\:\*\?"<>\|]|[\x00-\x1f\x7f]/.test(trimmed) || trimmed === '.' || trimmed === '..') {
            return t('terminal.sftp.invalidName')
          }
          return true
        }
      }
    )

    if (fileName && fileName.trim()) {
      await createFile(targetDir, fileName.trim())
    }
  } catch {
    // cancelled
  }
}

async function promptNewFileCustom(inFolder?: ISftpFileItem | null): Promise<void> {
  if (!props.sessionId) return

  const targetDir = inFolder?.isDirectory ? inFolder.path : currentPath.value

  try {
    const { value: fileName } = await ElMessageBox.prompt(
      t('terminal.sftp.newFilePrompt'),
      t('terminal.sftp.newFile'),
      {
        inputValue: 'new_file.txt',
        confirmButtonText: t('terminal.sftp.create'),
        cancelButtonText: t('terminal.sftp.cancel'),
        inputValidator: (val) => {
          if (!val || !val.trim()) {
            return t('terminal.sftp.nameCannotBeEmpty')
          }
          const trimmed = (val || '').trim()
          if (/[/\\:\*\?"<>\|]|[\x00-\x1f\x7f]/.test(trimmed) || trimmed === '.' || trimmed === '..') {
            return t('terminal.sftp.invalidName')
          }
          return true
        }
      }
    )

    if (fileName && fileName.trim()) {
      await createFile(targetDir, fileName.trim())
    }
  } catch {
    // cancelled
  }
}

async function handleContextRename(item: ISftpFileItem): Promise<void> {
  if (!props.sessionId) return

  try {
    const { value: newName } = await ElMessageBox.prompt(
      t('terminal.sftp.renamePrompt'),
      t('terminal.sftp.rename'),
      {
        inputValue: item.name,
        confirmButtonText: t('common.ok'),
        cancelButtonText: t('terminal.sftp.cancel'),
        inputValidator: (val) => {
          if (!val || !val.trim()) {
            return t('terminal.sftp.nameCannotBeEmpty')
          }
          if (val.trim() === item.name) {
            return t('terminal.sftp.nameUnchanged')
          }
          const trimmed = (val || '').trim()
          if (/[/\\:\*\?"<>\|]|[\x00-\x1f\x7f]/.test(trimmed) || trimmed === '.' || trimmed === '..') {
            return t('terminal.sftp.invalidName')
          }
          return true
        }
      }
    )

    if (newName && newName.trim() && newName.trim() !== item.name) {
      const parentDir = item.path.substring(0, item.path.lastIndexOf('/')) || '/'
      const newPath = `${parentDir.replace(/\/$/, '')}/${newName.trim()}`
      await window.electron.ipcRenderer.invoke(
        'mt::terminal:sftp-rename',
        props.sessionId,
        item.path,
        newPath
      )
      ElMessage.success(t('terminal.sftp.renameSuccess'))
      refreshDir()
    }
  } catch (err: any) {
    if (err && err !== 'cancel' && err !== 'close') {
      ElMessage.error(t('terminal.sftp.renameFailed', { error: getSftpErrorMessage(err) }))
    }
  }
}

async function handleContextEdit(item: ISftpFileItem): Promise<void> {
  if (!props.sessionId || item.isDirectory) return

  editorDialog.value = {
    visible: true,
    loading: true,
    saving: false,
    path: item.path,
    name: item.name,
    content: '',
    originalContent: '',
    lineEnding: '\n'
  }

  try {
    const content = await window.electron.ipcRenderer.invoke(
      'mt::terminal:sftp-read',
      props.sessionId,
      item.path
    )
    const raw = content || ''
    const lineEnding: '\r\n' | '\n' = raw.includes('\r\n') ? '\r\n' : '\n'
    const normalized = raw.replace(/\r\n/g, '\n')
    editorDialog.value.content = normalized
    editorDialog.value.originalContent = normalized
    editorDialog.value.lineEnding = lineEnding
  } catch (err: any) {
    ElMessage.error(t('terminal.sftp.loadFailed', { error: getSftpErrorMessage(err) }))
    editorDialog.value.visible = false
  } finally {
    editorDialog.value.loading = false
  }
}

async function handleSaveEditor(closeAfterSave = true): Promise<void> {
  if (!props.sessionId || !editorDialog.value.path || editorDialog.value.saving) return

  // 如果内容未发生任何改动且要求关闭，直接关闭窗体
  if (editorDialog.value.content === editorDialog.value.originalContent) {
    if (closeAfterSave) {
      editorDialog.value.visible = false
    }
    return
  }

  editorDialog.value.saving = true
  try {
    const payload =
      editorDialog.value.lineEnding === '\r\n'
        ? editorDialog.value.content.replace(/\r?\n/g, '\r\n')
        : editorDialog.value.content
    await window.electron.ipcRenderer.invoke(
      'mt::terminal:sftp-write',
      props.sessionId,
      editorDialog.value.path,
      payload
    )
    editorDialog.value.originalContent = editorDialog.value.content
    ElMessage.success(t('terminal.sftp.saveSuccess'))
    await refreshDir()
    if (closeAfterSave) {
      editorDialog.value.visible = false
    }
  } catch (err: any) {
    ElMessage.error(t('terminal.sftp.saveFailed', { error: getSftpErrorMessage(err) }))
  } finally {
    editorDialog.value.saving = false
  }
}

function handleBeforeCloseEditor(done: () => void): void {
  if (editorDialog.value.content !== editorDialog.value.originalContent) {
    ElMessageBox.confirm(
      t('terminal.sftp.unsavedCloseConfirm'),
      t('terminal.sftp.editFile'),
      {
        confirmButtonText: t('terminal.sftp.discardChanges'),
        cancelButtonText: t('terminal.sftp.continueEditing'),
        type: 'warning'
      }
    ).then(() => {
      done()
    }).catch(() => {})
  } else {
    done()
  }
}

async function handleContextDelete(item: ISftpFileItem): Promise<void> {
  if (!props.sessionId) return

  const isDir = item.isDirectory
  const title = t('terminal.sftp.deleteConfirmTitle')
  const message = isDir
    ? t('terminal.sftp.deleteDirConfirmMsg', { name: item.name })
    : t('terminal.sftp.deleteFileConfirmMsg', { name: item.name })

  try {
    await ElMessageBox.confirm(message, title, {
      confirmButtonText: t('terminal.sftp.confirmDelete'),
      cancelButtonText: t('terminal.sftp.cancel'),
      type: 'warning',
      confirmButtonClass: 'el-button--danger',
      distinguishCancelAndClose: true,
      autofocus: false
    })

    // 只有在用户明确点击“确定删除”时才会执行删除
    await window.electron.ipcRenderer.invoke(
      'mt::terminal:sftp-delete',
      props.sessionId,
      item.path,
      isDir
    )
    ElMessage.success(t('terminal.sftp.deleteSuccess', { name: item.name }))
    refreshDir()
  } catch {
    // 用户取消或关闭弹窗，不执行任何删除操作，完全安全防误触
  }
}

function formatSize(bytes: number): string {
  if (!bytes || bytes <= 0) return '0 B'
  const k = 1024
  const sizes = ['B', 'KB', 'MB', 'GB', 'TB']
  const i = Math.floor(Math.log(bytes) / Math.log(k))
  return (bytes / Math.pow(k, i)).toFixed(1) + ' ' + sizes[i]
}

function formatDate(timestamp: number): string {
  if (!timestamp) return ''
  // SFTP entries already provide milliseconds (SftpManager converts attrs.mtime seconds -> ms).
  const d = new Date(timestamp)
  return d.toLocaleDateString() + ' ' + d.toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' })
}

const currentHostStats = computed(() => {
  const sid = props.sessionId
  return sid ? terminalStore.sessionStats[sid] || null : null
})

const currentHostBadge = computed(() => {
  if (currentStatsStatus.value === 'bastion') return t('terminal.stats.onJumpHost')
  const stats = currentHostStats.value
  if (!stats) return ''
  const host = stats.hostname || ''
  if (stats.onBastionHost === true) {
    return host ? `${host} · ${t('terminal.stats.onJumpHost')}` : t('terminal.stats.onJumpHost')
  }
  if (stats.onBastionHost === false) {
    return host ? `${host} · ${t('terminal.stats.onTargetHost')}` : t('terminal.stats.onTargetHost')
  }
  return host
})

const currentStatsHostKey = computed(() => {
  const sid = props.sessionId
  const stats = sid ? terminalStore.sessionStats[sid] : undefined
  if (!stats) return ''
  return `${stats.hostname || ''}|${(stats.ipAddresses || []).join(',')}|${stats.onBastionHost === true ? 'bastion' : stats.onBastionHost === false ? 'target' : ''}`
})

let lastStatsHostKey = ''

watch(currentStatsHostKey, (hostKey) => {
  if (!hostKey || hostKey === lastStatsHostKey) return
  const hadPrevious = Boolean(lastStatsHostKey)
  lastStatsHostKey = hostKey
  if (!props.visible || !props.sessionId) return
  if (props.sessionStatus && props.sessionStatus !== 'connected') return
  // On the first stats arrival, only reload if a host listing was already
  // loaded (e.g. bastion-menu native listing before entering the target).
  if (!hadPrevious && fileList.value.length === 0 && !directoryError.value) return
  resetAndReloadSftp()
})

const currentStatsStatus = computed(() => {
  const sid = props.sessionId
  return sid ? terminalStore.sessionStatsStatus[sid] || '' : ''
})

function resetAndReloadSftp(): void {
  fileList.value = []
  directoryError.value = ''
  selectedItem.value = null
  currentPath.value = ''
  pathHistory.value = ['']
  tryLoadInitialDir()
}

watch(currentStatsStatus, (status, previousStatus) => {
  if (status !== 'bastion' || previousStatus === 'bastion') return
  lastStatsHostKey = ''
  if (!props.visible || !props.sessionId) return
  if (props.sessionStatus && props.sessionStatus !== 'connected') return
  resetAndReloadSftp()
})

function tryLoadInitialDir(): void {
  if (props.sessionStatus && props.sessionStatus !== 'connected') return
  loadDir('.', true).catch(() => {
    loadDir('/', true).catch(() => {
      loadDir('/home', false).catch(() => {})
    })
  })
}

onMounted(() => {
  if (props.visible && props.sessionId && (!props.sessionStatus || props.sessionStatus === 'connected')) {
    tryLoadInitialDir()
  }
})

watch(
  () => props.sessionId,
  (newSessionId, oldSessionId) => {
    if (newSessionId && newSessionId !== oldSessionId) {
      loadRequestId++
      fileList.value = []
      directoryError.value = ''
      selectedItem.value = null
      currentPath.value = ''
      pathHistory.value = ['']
      lastStatsHostKey = ''
      if (props.visible && (!props.sessionStatus || props.sessionStatus === 'connected')) {
        tryLoadInitialDir()
      }
    }
  }
)

watch(
  () => props.sessionStatus,
  (newStatus) => {
    if (newStatus === 'disconnected' || newStatus === 'error') {
      // 会话真正断开时才清空列表，以便后续重连时重新载入
      fileList.value = []
    } else if (newStatus === 'connected' && props.visible && props.sessionId) {
      if (fileList.value.length === 0) {
        tryLoadInitialDir()
      }
    }
  }
)

watch(
  () => props.visible,
  (isOpen) => {
    if (isOpen && props.sessionId && (!props.sessionStatus || props.sessionStatus === 'connected')) {
      if (fileList.value.length === 0) {
        tryLoadInitialDir()
      }
    }
  }
)
</script>

<style scoped>
.sftp-drawer-container {
  width: 360px;
  min-width: 320px;
  height: 100%;
  flex-shrink: 0;
  background: color-mix(in srgb, var(--floatBgColor, var(--sideBarBgColor, #1e1e1e)) 80%, transparent);
  backdrop-filter: blur(22px) saturate(1.5);
  -webkit-backdrop-filter: blur(22px) saturate(1.5);
  border-left: 1px solid var(--floatBorderColor, var(--itemBgColor, #333));
  box-shadow: -8px 0 28px rgba(0, 0, 0, 0.2);
  display: flex;
  flex-direction: column;
  user-select: none;
  font-size: 12px;
  position: relative;
  z-index: 10;
}


.sftp-header {
  display: flex;
  align-items: center;
  justify-content: space-between;
  padding: 10px 12px;
  border-bottom: 1px solid var(--itemBgColor, #333);
}

.sftp-title-area {
  display: flex;
  align-items: center;
  gap: 8px;
  font-weight: 600;
  color: var(--editorColor, #e0e0e0);
  min-width: 0;
  flex: 1;
}

.sftp-title {
  white-space: nowrap;
  overflow: hidden;
  text-overflow: ellipsis;
}

.sftp-header-actions {
  display: flex;
  align-items: center;
  gap: 8px;
  flex-shrink: 0;
}

.sftp-header-actions :deep(.el-dropdown) {
  display: inline-flex;
  align-items: center;
  margin: 0 !important;
}

.sftp-header-actions :deep(.el-button),
.sftp-header-actions .el-button {
  margin: 0 !important;
  margin-left: 0 !important;
}

.sftp-path-bar {
  display: flex;
  align-items: center;
  gap: 6px;
  padding: 8px 12px;
  border-bottom: 1px solid var(--itemBgColor, #2a2a2a);
}

.sftp-host-state {
  display: flex;
  align-items: center;
  gap: 6px;
  padding: 4px 12px 6px;
  font-size: 11px;
  color: var(--textColorSecondary, #8a8f98);
  min-width: 0;
}
.sftp-host-dot {
  width: 7px;
  height: 7px;
  border-radius: 50%;
  background: #8a8f98;
  flex-shrink: 0;
}
.sftp-host-dot.target {
  background: #3fb950;
}
.sftp-host-dot.bastion {
  background: #d29922;
}
.sftp-host-name {
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}
.sftp-path-bar :deep(.el-input) {
  flex: 1;
}

.sftp-file-list {
  flex: 1;
  overflow-y: auto;
  padding: 4px 0;
}

.sftp-file-row {
  display: flex;
  align-items: center;
  padding: 6px 12px;
  cursor: pointer;
  color: var(--editorColor, #ccc);
  transition: background 0.15s ease;
}

.sftp-file-row:hover {
  background: var(--sideBarItemHoverBgColor, rgba(255, 255, 255, 0.06));
}

.sftp-file-row.active {
  background: var(--themeColor20, rgba(64, 158, 255, 0.2));
}

.file-icon {
  margin-right: 8px;
  font-size: 15px;
}

.file-icon.folder {
  color: #e6a23c;
}

.file-icon.file {
  color: #909399;
}

.file-name {
  flex: 1;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}

.file-size {
  width: 60px;
  text-align: right;
  color: var(--iconColor, #888);
  font-size: 11px;
}

.file-time {
  width: 90px;
  text-align: right;
  color: var(--iconColor, #666);
  font-size: 10px;
  margin-left: 6px;
}

.sftp-empty {
  padding: 32px 16px;
  text-align: center;
  color: var(--iconColor, #888);
  font-size: 12px;
}

.sftp-transfers-panel {
  padding: 8px 12px;
  border-top: 1px solid var(--itemBgColor, #333);
  background: rgba(0, 0, 0, 0.15);
  max-height: 200px;
  display: flex;
  flex-direction: column;
}

.transfers-header {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 8px;
  font-weight: 600;
  margin-bottom: 6px;
  color: var(--editorColor, #aaa);
  flex-shrink: 0;
}

.transfers-title {
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}

.transfers-actions {
  display: inline-flex;
  align-items: center;
  gap: 6px;
  flex-shrink: 0;
}

.transfers-action-btn,
.transfers-icon-btn,
.transfer-dismiss-btn,
.transfers-collapsed-toggle {
  appearance: none;
  border: none;
  background: transparent;
  color: var(--iconColor, #909399);
  cursor: pointer;
  padding: 2px 6px;
  border-radius: 4px;
  font-size: 11px;
  line-height: 1.2;
  display: inline-flex;
  align-items: center;
  gap: 4px;
  transition: background-color 0.15s ease, color 0.15s ease;
}

.transfers-action-btn:hover,
.transfers-icon-btn:hover,
.transfer-dismiss-btn:hover,
.transfers-collapsed-toggle:hover {
  background: var(--sideBarItemHoverBgColor, rgba(255, 255, 255, 0.08));
  color: var(--editorColor, #e0e0e0);
}

.transfers-icon-btn,
.transfer-dismiss-btn {
  padding: 2px;
}

.transfers-list {
  overflow-y: auto;
  padding-right: 2px;
}

.transfer-row {
  margin-bottom: 6px;
}

.transfer-row:last-child {
  margin-bottom: 0;
}

.transfer-info {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 8px;
  margin-bottom: 2px;
  font-size: 11px;
}

.transfer-name {
  flex: 1;
  min-width: 0;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}

.transfer-meta {
  display: inline-flex;
  align-items: center;
  gap: 4px;
  flex-shrink: 0;
}

.transfer-row.is-error .transfer-percent {
  color: #f56c6c;
}

.transfer-error-text {
  margin-top: 2px;
  font-size: 10px;
  color: #f56c6c;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}

.sftp-transfers-collapsed-bar {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 8px;
  padding: 6px 12px;
  border-top: 1px solid var(--itemBgColor, #333);
  background: rgba(0, 0, 0, 0.15);
  flex-shrink: 0;
}

.transfers-collapsed-toggle {
  font-weight: 600;
  padding: 2px 4px;
}

.transfers-status-dot {
  width: 7px;
  height: 7px;
  border-radius: 50%;
  background: #67c23a;
  flex-shrink: 0;
}

.transfers-status-dot.is-active {
  background: var(--themeColor, #409eff);
}

.transfers-status-dot.is-error {
  background: #f56c6c;
}

.sftp-editor-dialog :deep(.el-dialog__body) {
  padding: 10px 16px;
}

.sftp-code-editor :deep(.el-textarea__inner) {
  font-family: 'JetBrains Mono', 'Fira Code', 'Consolas', 'Menlo', monospace;
  font-size: 13px;
  line-height: 1.5;
  background: var(--editorBgColor, #1e1e1e);
  color: var(--editorColor, #e0e0e0);
  border: 1px solid var(--itemBgColor, #3c3c3c);
  border-radius: 8px;
}

.editor-dirty-badge {
  color: #e6a23c;
  font-size: 12px;
  margin-right: 12px;
}

.editor-saving-badge {
  color: var(--themeColor, #409eff);
  font-size: 12px;
  margin-right: 12px;
  display: inline-flex;
  align-items: center;
  gap: 4px;
}

.editor-saved-badge {
  color: #67c23a;
  font-size: 12px;
  margin-right: 12px;
  display: inline-flex;
  align-items: center;
  gap: 4px;
  opacity: 0.85;
}

.sftp-header-dropdown-menu {
  max-height: 360px;
  overflow-y: auto;
  overflow-x: hidden !important;
  padding: 5px !important;
}

.sftp-header-dropdown-menu .el-dropdown-menu__item {
  border-radius: 6px;
}

.sftp-header-dropdown-menu::-webkit-scrollbar {
  width: 4px;
  height: 0 !important;
}

.sftp-header-dropdown-menu::-webkit-scrollbar-track {
  background: transparent;
}

.sftp-header-dropdown-menu::-webkit-scrollbar-thumb {
  background: rgba(255, 255, 255, 0.22);
  border-radius: 4px;
}

.sftp-header-dropdown-menu::-webkit-scrollbar-thumb:hover {
  background: var(--themeColor, #409eff);
}

.header-tpl-row {
  display: flex;
  align-items: center;
  justify-content: space-between;
  width: 140px;
  font-size: 12px;
}
</style>

<style>
body.frosted-opaque .sftp-drawer-container {
  background: var(--sideBarBgColor, #1e1e1e);
  backdrop-filter: none;
  -webkit-backdrop-filter: none;
}
</style>
