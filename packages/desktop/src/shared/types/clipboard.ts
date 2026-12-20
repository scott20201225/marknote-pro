export type ClipboardContentType = 'text' | 'image' | 'code' | 'html'

export interface ClipboardPrivacyConfig {
  enabled: boolean
  autoClearEnabled: boolean
  autoExpireEnabled: boolean
  autoExpireMinutes: number
}

export interface ClipboardItemRecord {
  id: string
  type: ClipboardContentType
  content: string // raw text, code content, or HTML
  htmlContent?: string // rich text HTML formatting
  rtfContent?: string // rich text RTF formatting
  previewText?: string
  imagePath?: string // absolute path in ~/.mark-suite/clipboard/images/
  imageDataUrl?: string // thumbnail or base64 (for fast list display)
  width?: number
  height?: number
  charCount?: number
  timestamp: number
  hash: string
  pinned?: boolean
  sourceApp?: string
}

export interface MarkdownImageMeta {
  blockId?: string
  raw?: string
  start?: number
  end?: number
  alt?: string
  title?: string
  originalSrc?: string
  resolvedSrc?: string
}

export interface PinWindowPayload {
  id: string
  type: 'image' | 'text'
  content: string // image dataUrl or text string
  width?: number
  height?: number
  logicalWidth?: number
  logicalHeight?: number
  x?: number
  y?: number
  title?: string
  markdownMeta?: MarkdownImageMeta
}

export interface ScreenCaptureDisplayInfo {
  captureId?: number
  id: number
  bounds: {
    x: number
    y: number
    width: number
    height: number
  }
  workArea?: {
    x: number
    y: number
    width: number
    height: number
  }
  windows?: Array<{
    pid?: number
    x: number
    y: number
    w: number
    h: number
    owner?: string
    title?: string
  }>
  scaleFactor: number
  dataUrl?: string
  bitmap?: {
    width: number
    height: number
    rgba: Uint8Array
  }
}
