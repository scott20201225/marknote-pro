<template>
  <div class="server-monitor-drawer">
    <div class="monitor-header">
      <div class="monitor-title-area">
        <div class="monitor-title-icon">
          <el-icon><Odometer /></el-icon>
        </div>
        <div class="monitor-title-text">
          <div class="monitor-title">{{ t('terminal.stats.panelTitle') }}</div>
          <div class="monitor-subtitle" :title="displayHost">
            <span class="monitor-subtitle-text">{{ displayHost }}</span>
            <span
              v-if="hostBadgeText"
              class="monitor-host-badge"
              :class="hostBadgeClass"
            >
              {{ hostBadgeText }}
            </span>
          </div>
        </div>
      </div>
      <div class="monitor-header-actions">
        <el-tooltip v-if="!isBastionUnavailable" :content="t('terminal.stats.retry')" placement="bottom" :show-after="400">
          <el-button
            size="small"
            circle
            :icon="Refresh"
            @click="$emit('retry')"
          />
        </el-tooltip>
        <el-tooltip :content="t('terminal.stats.close')" placement="bottom" :show-after="400">
          <el-button size="small" circle :icon="Close" @click="$emit('close')" />
        </el-tooltip>
      </div>
    </div>

    <div class="monitor-body">
      <div v-if="!showData" class="monitor-status-bar" :class="status">
        <el-icon v-if="isBusy && !isBastionUnavailable" class="is-loading"><Loading /></el-icon>
        <span class="monitor-status-text">{{ statusMessage }}</span>
        <el-button v-if="showRetry" link type="primary" size="small" @click="$emit('retry')">
          {{ t('terminal.stats.retry') }}
        </el-button>
      </div>

      <!-- CPU -->
      <section class="monitor-card">
        <div class="card-head">
          <span class="card-title"><span class="title-dot cpu" />{{ t('terminal.stats.cpuUsage') }}</span>
          <span class="card-meta">
            {{ data.cpuCores ? t('terminal.stats.cores', { count: data.cpuCores }) : t('terminal.stats.unknown') }}
          </span>
        </div>
        <div class="metric-row">
          <span class="metric-main" :class="levelClass(data.cpuUsage)">
            {{ data.cpuUsage.toFixed(1) }}<small>%</small>
          </span>
          <span class="metric-extra">
            {{ t('terminal.stats.loadShort', {
              one: data.loadAvg?.[0] ?? 0,
              five: data.loadAvg?.[1] ?? 0,
              fifteen: data.loadAvg?.[2] ?? 0
            }) }}
          </span>
        </div>
        <div class="chart-wrap">
          <svg class="monitor-chart" viewBox="0 0 100 32" preserveAspectRatio="none">
            <polygon class="chart-area cpu" :points="cpuArea" />
            <polyline class="chart-line cpu" :points="cpuPoints" />
          </svg>
        </div>
      </section>

      <!-- Memory -->
      <section class="monitor-card">
        <div class="card-head">
          <span class="card-title"><span class="title-dot memory" />{{ t('terminal.stats.memoryUsage') }}</span>
        </div>
        <div class="metric-row">
          <span class="metric-main" :class="levelClass(data.memoryPercent)">
            {{ Math.round(data.memoryPercent) }}<small>%</small>
          </span>
          <span class="metric-extra">{{ formatBytes(data.memoryUsed) }} / {{ formatBytes(data.memoryTotal) }}</span>
        </div>
        <el-progress
          class="monitor-progress"
          :percentage="clampPercent(data.memoryPercent)"
          :stroke-width="7"
          :color="progressColor(data.memoryPercent)"
          :show-text="false"
        />
        <div class="swap-row">
          <span>{{ t('terminal.stats.swapUsage') }}</span>
          <span>{{ formatBytes(data.swapUsed || 0) }} / {{ formatBytes(data.swapTotal || 0) }} ({{ data.swapPercent || 0 }}%)</span>
        </div>
        <div class="chart-wrap compact">
          <svg class="monitor-chart" viewBox="0 0 100 32" preserveAspectRatio="none">
            <polygon class="chart-area memory" :points="memArea" />
            <polyline class="chart-line memory" :points="memPoints" />
          </svg>
        </div>
      </section>

      <!-- Network -->
      <section class="monitor-card">
        <div class="card-head">
          <span class="card-title"><span class="title-dot net" />{{ t('terminal.stats.network') }}</span>
        </div>
        <div class="net-grid">
          <div class="net-item">
            <span class="net-label down"><el-icon><Download /></el-icon>{{ t('terminal.stats.download') }}</span>
            <span class="net-speed">{{ formatSpeed(data.networkRx) }}</span>
          </div>
          <div class="net-item">
            <span class="net-label up"><el-icon><Upload /></el-icon>{{ t('terminal.stats.upload') }}</span>
            <span class="net-speed">{{ formatSpeed(data.networkTx) }}</span>
          </div>
        </div>
        <div class="chart-wrap">
          <svg class="monitor-chart" viewBox="0 0 100 32" preserveAspectRatio="none">
            <polyline class="chart-line net-down" :points="rxPoints" />
            <polyline class="chart-line net-up" :points="txPoints" />
          </svg>
        </div>
      </section>

      <!-- Disks -->
      <section class="monitor-card">
        <div class="card-head">
          <span class="card-title"><span class="title-dot disk" />{{ t('terminal.stats.diskUsage') }}</span>
        </div>
        <div v-if="disks.length > 0" class="disk-list">
          <div v-for="disk in disks" :key="disk.mount" class="disk-row">
            <div class="disk-top">
              <span class="disk-mount" :title="disk.mount">{{ disk.mount }}</span>
              <span class="disk-size">{{ formatBytes(disk.used) }} / {{ formatBytes(disk.total) }}</span>
              <span class="disk-percent" :class="levelClass(disk.percent)">{{ disk.percent }}%</span>
            </div>
            <el-progress
              :percentage="clampPercent(disk.percent)"
              :stroke-width="5"
              :color="progressColor(disk.percent)"
              :show-text="false"
            />
          </div>
        </div>
        <div v-else class="disk-empty">{{ t('terminal.stats.unknown') }}</div>
      </section>

      <!-- System info -->
      <section class="monitor-card system-card">
        <div class="info-grid">
          <div class="info-cell">
            <span class="info-label">{{ t('terminal.stats.hostname') }}</span>
            <span class="info-value" :title="data.hostname || ''">{{ data.hostname || t('terminal.stats.unknown') }}</span>
          </div>
          <div class="info-cell">
            <span class="info-label">{{ t('terminal.stats.ipAddress') }}</span>
            <span class="info-value" :title="ipLabel">{{ ipLabel }}</span>
          </div>
          <div class="info-cell wide">
            <span class="info-label">{{ t('terminal.stats.osVersion') }}</span>
            <span class="info-value" :title="data.osName || ''">{{ data.osName || t('terminal.stats.unknown') }}</span>
          </div>
          <div class="info-cell wide">
            <span class="info-label">{{ t('terminal.stats.kernelVersion') }}</span>
            <span class="info-value" :title="data.kernelVersion || ''">{{ data.kernelVersion || t('terminal.stats.unknown') }}</span>
          </div>
          <div class="info-cell">
            <span class="info-label">{{ t('terminal.stats.processes') }}</span>
            <span class="info-value">{{ data.processCount ?? 0 }}</span>
          </div>
          <div class="info-cell">
            <span class="info-label">{{ t('terminal.stats.loggedInUsers') }}</span>
            <span class="info-value">{{ data.loggedInUsers ?? 0 }}</span>
          </div>
          <div class="info-cell">
            <span class="info-label">{{ t('terminal.stats.uptimeLabel') }}</span>
            <span class="info-value">{{ data.uptime || t('terminal.stats.unknown') }}</span>
          </div>
        </div>
      </section>
    </div>
  </div>
</template>

<script setup lang="ts">
import { computed, ref, watch } from 'vue'
import { Close, Download, Loading, Odometer, Refresh, Upload } from '@element-plus/icons-vue'
import { t } from '@/i18n'
import type { HardwareStatsStatus, IDiskUsage, IHardwareStats } from '@shared/types/terminal'

const props = withDefaults(
  defineProps<{
    sessionId: string
    stats: IHardwareStats | null | undefined
    status?: HardwareStatsStatus | 'connecting' | 'disconnected'
    host?: string
    port?: number
    username?: string
    isBastion?: boolean
    bastionHost?: string
    jumpHost?: string
  }>(),
  { status: 'collecting', isBastion: false }
)

defineEmits<{
  (e: 'retry'): void
  (e: 'close'): void
}>()

const HISTORY_LIMIT = 36
const EMPTY_STATS: IHardwareStats = {
  cpuUsage: 0,
  memoryPercent: 0,
  memoryUsed: 0,
  memoryTotal: 0,
  loadAvg: [0, 0, 0],
  networkRx: 0,
  networkTx: 0,
  diskUsage: []
}
const cpuHistory = ref<number[]>([])
const memHistory = ref<number[]>([])
const rxHistory = ref<number[]>([])
const txHistory = ref<number[]>([])

const isReady = computed(() => props.status === 'ready' || props.status === 'collecting')
const hasLiveStats = computed(() => Boolean(props.stats) && isReady.value)
const isBusy = computed(() => props.status === 'collecting' || props.status === 'connecting')
const canRetry = computed(
  () => props.status === 'error' || props.status === 'unsupported' || props.status === 'waiting'
)
const reachedTarget = ref(false)
const isOnJumpHost = computed(() => {
  if (!props.isBastion || !hasLiveStats.value) return false
  const serverVerdict = props.stats?.onBastionHost
  if (typeof serverVerdict === 'boolean') return serverVerdict
  const candidates = [props.host, props.jumpHost]
    .map((value) => (value || '').trim().toLowerCase())
    .filter(Boolean)
  if (candidates.length === 0) return false
  const ips = props.stats?.ipAddresses || []
  const hostname = (props.stats?.hostname || '').toLowerCase()
  return candidates.some((candidate) => ips.includes(candidate) || hostname === candidate)
})
const isBastionUnavailable = computed(
  () =>
    props.isBastion &&
    (props.status === 'bastion' ||
      isOnJumpHost.value ||
      (!hasLiveStats.value && !reachedTarget.value))
)
const showData = computed(() => hasLiveStats.value && !isOnJumpHost.value)
const data = computed<IHardwareStats>(() => (showData.value && props.stats ? props.stats : EMPTY_STATS))
const showRetry = computed(() => canRetry.value && !isBastionUnavailable.value)
const statusMessage = computed(() => {
  if (props.status === 'connecting' || props.status === 'disconnected') {
    return placeholderText.value
  }
  if (props.status === 'bastion') return t('terminal.stats.bastionNoData')
  return isBastionUnavailable.value ? t('terminal.stats.bastionNoData') : placeholderText.value
})

const hostLabel = computed(() => {
  const host = props.host || ''
  if (!host) return props.username ? props.username : ''
  const user = props.username ? `${props.username}@` : ''
  const port = props.port ? `:${props.port}` : ''
  return `${user}${host}${port}`
})

const displayHost = computed(() => {
  if (hasLiveStats.value && data.value.hostname) {
    return data.value.ipAddresses?.length
      ? `${data.value.hostname} (${data.value.ipAddresses[0]})`
      : data.value.hostname
  }
  return hostLabel.value || t('terminal.stats.unknown')
})

const hostBadgeText = computed(() => {
  if (props.isBastion) {
    if (!hasLiveStats.value) {
      return reachedTarget.value
        ? t('terminal.stats.onTargetHost')
        : t('terminal.stats.modeBastion')
    }
    return isOnJumpHost.value
      ? t('terminal.stats.onJumpHost')
      : t('terminal.stats.onTargetHost')
  }
  if (!hasLiveStats.value) return t('terminal.stats.modeDefault')
  return ''
})

const hostBadgeClass = computed(() => {
  if (props.isBastion && (!hasLiveStats.value ? reachedTarget.value : !isOnJumpHost.value)) {
    return 'target'
  }
  if (props.isBastion && hasLiveStats.value && isOnJumpHost.value) {
    return 'jump'
  }
  if (!hasLiveStats.value) return 'neutral'
  return props.isBastion ? 'target' : 'neutral'
})

const placeholderText = computed(() => {
  switch (props.status) {
    case 'connecting':
      return t('terminal.stats.connecting')
    case 'disconnected':
      return t('terminal.stats.disconnected')
    case 'unsupported':
      return t('terminal.stats.unsupported')
    case 'error':
      return t('terminal.stats.error')
    case 'waiting':
      return t('terminal.stats.waiting')
    case 'bastion':
      return t('terminal.stats.bastionNoData')
    default:
      return t('terminal.stats.collecting')
  }
})

const disks = computed<IDiskUsage[]>(() => data.value.diskUsage || [])
const ipLabel = computed(() => {
  const ips = data.value.ipAddresses || []
  return ips.length > 0 ? ips.join(', ') : t('terminal.stats.unknown')
})

function pushHistory(stats: IHardwareStats): void {
  pushCapped(cpuHistory, stats.cpuUsage)
  pushCapped(memHistory, stats.memoryPercent)
  pushCapped(rxHistory, stats.networkRx)
  pushCapped(txHistory, stats.networkTx)
}

function pushCapped(target: { value: number[] }, value: number): void {
  const next = [...target.value, Number.isFinite(value) ? value : 0]
  if (next.length > HISTORY_LIMIT) {
    next.splice(0, next.length - HISTORY_LIMIT)
  }
  target.value = next
}

watch(
  () => props.status,
  (status) => {
    if (status === 'connecting' || status === 'disconnected' || status === 'bastion') {
      reachedTarget.value = false
    }
  }
)

let lastSessionId = ''
let lastStats: IHardwareStats | null = null
watch(
  [() => props.sessionId, () => props.stats],
  ([sessionId, stats]) => {
    if (sessionId !== lastSessionId) {
      lastSessionId = sessionId
      lastStats = null
      reachedTarget.value = false
      cpuHistory.value = []
      memHistory.value = []
      rxHistory.value = []
      txHistory.value = []
    }
    if (stats && stats !== lastStats && isReady.value) {
      lastStats = stats
      if (props.isBastion && !isOnJumpHost.value) {
        reachedTarget.value = true
      }
      pushHistory(stats)
    }
  },
  { immediate: true }
)

function buildPoints(values: number[], max: number): string {
  if (values.length === 0) return ''
  const width = 100
  const height = 32
  const scale = Math.max(max, 1)
  const toY = (value: number): number => {
    const clamped = Math.min(Math.max(value, 0), scale)
    return height - (clamped / scale) * height
  }
  if (values.length === 1) {
    const y = toY(values[0]).toFixed(2)
    return `0,${y} ${width},${y}`
  }
  const lastIndex = values.length - 1
  return values
    .map((value, index) => {
      const x = ((index / lastIndex) * width).toFixed(2)
      return `${x},${toY(value).toFixed(2)}`
    })
    .join(' ')
}

function buildArea(points: string): string {
  return points ? `0,32 ${points} 100,32` : ''
}

const cpuPoints = computed(() => buildPoints(cpuHistory.value, 100))
const cpuArea = computed(() => buildArea(cpuPoints.value))
const memPoints = computed(() => buildPoints(memHistory.value, 100))
const memArea = computed(() => buildArea(memPoints.value))
const netMax = computed(() => {
  const all = [...rxHistory.value, ...txHistory.value, 1024]
  return Math.max(...all) * 1.15
})
const rxPoints = computed(() => buildPoints(rxHistory.value, netMax.value))
const txPoints = computed(() => buildPoints(txHistory.value, netMax.value))

function clampPercent(percent: number): number {
  return Math.min(100, Math.max(0, Math.round(percent || 0)))
}

function progressColor(percent: number): string {
  if (percent > 85) return '#f56c6c'
  if (percent > 65) return '#e6a23c'
  return '#67c23a'
}

function levelClass(percent: number): string {
  if (percent > 85) return 'level-danger'
  if (percent > 65) return 'level-warn'
  return 'level-normal'
}

function formatBytes(bytes: number): string {
  if (!bytes || isNaN(bytes)) return '0 B'
  const k = 1024
  const sizes = ['B', 'KB', 'MB', 'GB', 'TB']
  const i = Math.min(sizes.length - 1, Math.floor(Math.log(bytes) / Math.log(k)))
  return `${(bytes / Math.pow(k, i)).toFixed(1)} ${sizes[i]}`
}

function formatSpeed(bytesPerSec: number): string {
  if (!bytesPerSec || bytesPerSec <= 0) return '0 B/s'
  const k = 1024
  const sizes = ['B/s', 'KB/s', 'MB/s', 'GB/s']
  const i = Math.min(sizes.length - 1, Math.floor(Math.log(bytesPerSec) / Math.log(k)))
  return `${(bytesPerSec / Math.pow(k, i)).toFixed(1)} ${sizes[i]}`
}
</script>

<style scoped>
.server-monitor-drawer {
  width: 340px;
  min-width: 300px;
  height: 100%;
  flex-shrink: 0;
  display: flex;
  flex-direction: column;
  position: relative;
  z-index: 10;
  background: color-mix(in srgb, var(--floatBgColor, var(--sideBarBgColor, #1e1e1e)) 80%, transparent);
  backdrop-filter: blur(22px) saturate(1.5);
  -webkit-backdrop-filter: blur(22px) saturate(1.5);
  border-left: 1px solid var(--floatBorderColor, var(--itemBgColor, #333));
  box-shadow: -8px 0 28px rgba(0, 0, 0, 0.2);
  color: var(--editorColor, #e0e0e0);
  font-size: 12px;
  user-select: none;
}

.monitor-header {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 8px;
  padding: 10px 12px;
  border-bottom: 1px solid var(--itemBgColor, #333);
  flex-shrink: 0;
}

.monitor-title-area {
  display: flex;
  align-items: center;
  gap: 8px;
  min-width: 0;
  flex: 1;
}

.monitor-title-icon {
  width: 28px;
  height: 28px;
  border-radius: 8px;
  display: flex;
  align-items: center;
  justify-content: center;
  flex-shrink: 0;
  color: var(--themeColor, #409eff);
  background: color-mix(in srgb, var(--themeColor, #409eff) 16%, transparent);
}

.monitor-title-text {
  min-width: 0;
  display: flex;
  flex-direction: column;
  gap: 1px;
}

.monitor-title {
  font-size: 13px;
  font-weight: 600;
  color: var(--editorColor, #e0e0e0);
  white-space: nowrap;
  overflow: hidden;
  text-overflow: ellipsis;
}

.monitor-subtitle {
  font-size: 10px;
  color: var(--iconColor, #888);
  display: flex;
  align-items: center;
  gap: 5px;
  min-width: 0;
}

.monitor-subtitle-text {
  min-width: 0;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}

.monitor-host-badge {
  flex-shrink: 0;
  font-size: 9px;
  line-height: 1;
  padding: 2px 4px;
  border-radius: 3px;
  border: 1px solid transparent;
}

.monitor-host-badge.jump {
  color: #e6a23c;
  border-color: rgba(230, 162, 60, 0.35);
  background: rgba(230, 162, 60, 0.12);
}

.monitor-host-badge.target {
  color: #67c23a;
  border-color: rgba(103, 194, 58, 0.35);
  background: rgba(103, 194, 58, 0.12);
}

.monitor-host-badge.neutral {
  color: var(--iconColor, #999);
  border-color: color-mix(in srgb, var(--editorColor) 18%, transparent);
  background: color-mix(in srgb, var(--editorColor) 6%, transparent);
}

.monitor-header-actions {
  display: flex;
  align-items: center;
  gap: 6px;
  flex-shrink: 0;
}

.monitor-header-actions :deep(.el-button) {
  margin: 0 !important;
}

.monitor-body {
  flex: 1;
  min-height: 0;
  overflow-y: auto;
  padding: 12px;
  display: flex;
  flex-direction: column;
  gap: 10px;
}

.monitor-status-bar {
  display: flex;
  align-items: center;
  gap: 6px;
  padding: 6px 8px;
  border-radius: 7px;
  border: 1px solid color-mix(in srgb, var(--editorColor) 10%, transparent);
  background: color-mix(in srgb, var(--editorColor) 4%, transparent);
  color: var(--iconColor, #999);
  font-size: 10px;
  line-height: 1.45;
}

.monitor-status-bar.error,
.monitor-status-bar.unsupported {
  color: #e6a23c;
  border-color: rgba(230, 162, 60, 0.25);
  background: rgba(230, 162, 60, 0.07);
}

.monitor-status-text {
  flex: 1;
  min-width: 0;
}

.monitor-status-bar .is-loading {
  flex-shrink: 0;
  animation: monitor-spin 1.2s linear infinite;
}

.monitor-card {
  border-radius: 10px;
  border: 1px solid color-mix(in srgb, var(--editorColor) 9%, transparent);
  background: color-mix(in srgb, var(--editorColor) 4%, transparent);
  padding: 10px 12px;
  display: flex;
  flex-direction: column;
  gap: 8px;
}

.card-head {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 8px;
}

.card-title {
  display: inline-flex;
  align-items: center;
  gap: 6px;
  font-size: 11px;
  font-weight: 600;
  color: var(--editorColor50, #999);
  letter-spacing: 0.2px;
}

.title-dot {
  width: 7px;
  height: 7px;
  border-radius: 50%;
  display: inline-block;
}

.title-dot.cpu {
  background: #67c23a;
}

.title-dot.memory {
  background: #409eff;
}

.title-dot.net {
  background: #e6a23c;
}

.title-dot.disk {
  background: #b37feb;
}

.card-meta {
  font-size: 10px;
  color: var(--iconColor, #888);
  font-family: Menlo, Monaco, Consolas, monospace;
}

.metric-row {
  display: flex;
  align-items: baseline;
  justify-content: space-between;
  gap: 8px;
}

.metric-main {
  font-size: 28px;
  line-height: 1;
  font-weight: 600;
  font-family: Menlo, Monaco, Consolas, monospace;
  letter-spacing: -0.5px;
}

.metric-main small {
  font-size: 13px;
  font-weight: 500;
  margin-left: 2px;
  opacity: 0.7;
}

.metric-main.level-normal {
  color: #67c23a;
}

.metric-main.level-warn {
  color: #e6a23c;
}

.metric-main.level-danger {
  color: #f56c6c;
}

.metric-extra {
  font-size: 10px;
  color: var(--iconColor, #888);
  font-family: Menlo, Monaco, Consolas, monospace;
  text-align: right;
  white-space: nowrap;
  overflow: hidden;
  text-overflow: ellipsis;
}

.chart-wrap {
  height: 38px;
  margin-top: 2px;
}

.chart-wrap.compact {
  height: 28px;
}

.monitor-chart {
  width: 100%;
  height: 100%;
  display: block;
  overflow: visible;
}

.chart-line {
  fill: none;
  stroke-width: 1.6;
  stroke-linejoin: round;
  stroke-linecap: round;
  vector-effect: non-scaling-stroke;
}

.chart-area {
  stroke: none;
}

.chart-line.cpu {
  stroke: #67c23a;
}

.chart-area.cpu {
  fill: rgba(103, 194, 58, 0.16);
}

.chart-line.memory {
  stroke: #409eff;
}

.chart-area.memory {
  fill: rgba(64, 158, 255, 0.16);
}

.chart-line.net-down {
  stroke: #67c23a;
}

.chart-line.net-up {
  stroke: #409eff;
}

.monitor-progress {
  width: 100%;
}

.monitor-progress :deep(.el-progress-bar__outer) {
  background: color-mix(in srgb, var(--editorColor) 10%, transparent);
}

.swap-row {
  display: flex;
  justify-content: space-between;
  gap: 8px;
  font-size: 10px;
  color: var(--iconColor, #888);
  font-family: Menlo, Monaco, Consolas, monospace;
}

.net-grid {
  display: grid;
  grid-template-columns: 1fr 1fr;
  gap: 8px;
}

.net-item {
  display: flex;
  flex-direction: column;
  gap: 4px;
  padding: 6px 8px;
  border-radius: 7px;
  background: color-mix(in srgb, var(--editorColor) 4%, transparent);
}

.net-label {
  display: inline-flex;
  align-items: center;
  gap: 4px;
  font-size: 10px;
  color: var(--iconColor, #888);
}

.net-label.down .el-icon {
  color: #67c23a;
}

.net-label.up .el-icon {
  color: #409eff;
}

.net-speed {
  font-size: 12px;
  font-weight: 600;
  font-family: Menlo, Monaco, Consolas, monospace;
  color: var(--editorColor, #e0e0e0);
}

.disk-list {
  display: flex;
  flex-direction: column;
  gap: 8px;
}

.disk-empty {
  padding: 2px 0;
  font-size: 11px;
  color: var(--iconColor, #888);
}

.disk-row {
  display: flex;
  flex-direction: column;
  gap: 4px;
}

.disk-top {
  display: flex;
  align-items: baseline;
  gap: 6px;
  font-family: Menlo, Monaco, Consolas, monospace;
  font-size: 10px;
}

.disk-mount {
  flex: 1;
  min-width: 0;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
  color: var(--editorColor, #ddd);
}

.disk-size {
  color: var(--iconColor, #888);
  white-space: nowrap;
}

.disk-percent {
  width: 38px;
  text-align: right;
  font-weight: 600;
}

.disk-percent.level-normal {
  color: #67c23a;
}

.disk-percent.level-warn {
  color: #e6a23c;
}

.disk-percent.level-danger {
  color: #f56c6c;
}

.info-grid {
  display: grid;
  grid-template-columns: 1fr 1fr;
  gap: 8px;
}

.info-cell {
  display: flex;
  flex-direction: column;
  gap: 3px;
  min-width: 0;
}

.info-cell.wide {
  grid-column: 1 / -1;
}

.info-label {
  font-size: 10px;
  color: var(--iconColor, #888);
}

.info-value {
  font-size: 11px;
  font-family: Menlo, Monaco, Consolas, monospace;
  color: var(--editorColor, #ddd);
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}

.monitor-placeholder {
  flex: 1;
  min-height: 180px;
  display: flex;
  flex-direction: column;
  align-items: center;
  justify-content: center;
  gap: 10px;
  color: var(--iconColor, #888);
  text-align: center;
  padding: 24px 12px;
}

.placeholder-text {
  font-size: 12px;
  line-height: 1.6;
}

.monitor-placeholder .is-loading {
  animation: monitor-spin 1.2s linear infinite;
}

@keyframes monitor-spin {
  from {
    transform: rotate(0deg);
  }
  to {
    transform: rotate(360deg);
  }
}
</style>
