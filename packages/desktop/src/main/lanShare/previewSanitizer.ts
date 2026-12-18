// @ts-ignore
import { marked } from 'marked'

const ALLOWED_TAGS = new Set([
  'h1',
  'h2',
  'h3',
  'h4',
  'h5',
  'h6',
  'p',
  'br',
  'hr',
  'blockquote',
  'pre',
  'code',
  'ul',
  'ol',
  'li',
  'strong',
  'b',
  'em',
  'i',
  'del',
  's',
  'sub',
  'sup',
  'a',
  'img',
  'table',
  'thead',
  'tbody',
  'tr',
  'th',
  'td',
  'div',
  'span',
  'input'
])

const DROP_WITH_CONTENT_TAGS = new Set([
  'script',
  'style',
  'iframe',
  'object',
  'embed',
  'svg',
  'math',
  'noscript',
  'template'
])

const VOID_TAGS = new Set(['br', 'hr', 'img', 'input'])

const SAFE_CLASS_RE = /^[a-zA-Z0-9 _-]+$/

export function escapeHtml(str: string): string {
  return String(str)
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#039;')
}

/**
 * Validate URL schemes for Markdown preview links and images.
 * Rejects javascript:, vbscript:, data: (except safe raster data:image/* when allowDataImage is true), and control chars.
 */
export function sanitizePreviewUrl(rawUrl: string | null | undefined, allowDataImage = false): string {
  if (!rawUrl) return '#'
  const cleaned = String(rawUrl).replace(/[\u0000-\u0020\u007f]/g, '').trim()
  if (!cleaned) return '#'

  // Decode HTML entities before checking scheme (prevents &#106;avascript: bypasses)
  const decoded = cleaned
    .replace(/&#x([0-9a-f]+);?/gi, (_, hex) => String.fromCodePoint(parseInt(hex, 16)))
    .replace(/&#([0-9]+);?/g, (_, dec) => String.fromCodePoint(parseInt(dec, 10)))
    .replace(/[\u0000-\u0020\u007f]/g, '')

  if (
    decoded.startsWith('#') ||
    decoded.startsWith('./') ||
    decoded.startsWith('../') ||
    decoded.startsWith('/')
  ) {
    // Disallow protocol-relative //evil.com
    if (decoded.startsWith('//')) return '#'
    return cleaned
  }

  if (allowDataImage && /^data:image\/(png|jpeg|jpg|gif|webp);base64,[a-zA-Z0-9+/=]+$/i.test(decoded)) {
    return decoded
  }

  const schemeMatch = /^([a-zA-Z][a-zA-Z0-9+.-]*):/.exec(decoded)
  if (!schemeMatch) {
    return cleaned
  }

  const scheme = schemeMatch[1].toLowerCase()
  if (scheme === 'http' || scheme === 'https' || scheme === 'mailto') {
    return cleaned
  }
  return '#'
}

interface ParsedAttr {
  name: string
  value: string
  hasValue: boolean
}

function parseAttributes(attrSource: string): ParsedAttr[] {
  const attrs: ParsedAttr[] = []
  const attrRe = /([a-zA-Z_:][a-zA-Z0-9_.:-]*)(?:\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s"'=<>`]+)))?/g
  let match: RegExpExecArray | null
  while ((match = attrRe.exec(attrSource)) !== null) {
    const name = match[1].toLowerCase()
    const hasValue = match[2] !== undefined || match[3] !== undefined || match[4] !== undefined
    const rawValue = match[2] ?? match[3] ?? match[4] ?? ''
    attrs.push({ name, value: rawValue, hasValue })
  }
  return attrs
}

function filterAttributes(tagName: string, attrs: ParsedAttr[]): string {
  const out: string[] = []
  let hasTargetBlank = false
  let hasHref = false

  for (const attr of attrs) {
    if (attr.name.startsWith('on') || attr.name === 'style' || attr.name === 'srcdoc') {
      continue
    }

    if (attr.name === 'class' && SAFE_CLASS_RE.test(attr.value)) {
      out.push(`class="${escapeHtml(attr.value)}"`)
      continue
    }

    if (tagName === 'a') {
      if (attr.name === 'href') {
        const safeHref = sanitizePreviewUrl(attr.value, false)
        hasHref = true
        out.push(`href="${escapeHtml(safeHref)}"`)
      } else if (attr.name === 'title') {
        out.push(`title="${escapeHtml(attr.value)}"`)
      } else if (attr.name === 'target' && attr.value === '_blank') {
        hasTargetBlank = true
        out.push('target="_blank"')
      }
      continue
    }

    if (tagName === 'img') {
      if (attr.name === 'src') {
        const safeSrc = sanitizePreviewUrl(attr.value, true)
        if (safeSrc !== '#') {
          out.push(`src="${escapeHtml(safeSrc)}"`)
        }
      } else if (attr.name === 'alt' || attr.name === 'title') {
        out.push(`${attr.name}="${escapeHtml(attr.value)}"`)
      }
      continue
    }

    if (tagName === 'input') {
      if (attr.name === 'type' && attr.value.toLowerCase() === 'checkbox') {
        out.push('type="checkbox"')
      } else if (attr.name === 'checked' || attr.name === 'disabled') {
        out.push(attr.name)
      }
      continue
    }

    if ((tagName === 'th' || tagName === 'td') && attr.name === 'align') {
      const align = attr.value.toLowerCase()
      if (align === 'left' || align === 'center' || align === 'right') {
        out.push(`align="${align}"`)
      }
    }
  }

  if (tagName === 'a' && hasTargetBlank) {
    out.push('rel="noopener noreferrer"')
  }
  if (tagName === 'a' && !hasHref) {
    out.unshift('href="#"')
  }
  if (tagName === 'input' && !out.includes('disabled')) {
    out.push('disabled')
  }

  return out.length > 0 ? ' ' + out.join(' ') : ''
}

/**
 * Strict HTML allowlist sanitizer as defense-in-depth after Markdown rendering.
 */
export function sanitizePreviewHtml(html: string): string {
  if (!html) return ''

  let cleaned = html.replace(/<!--[\s\S]*?-->/g, '')
  for (const tag of DROP_WITH_CONTENT_TAGS) {
    const blockRe = new RegExp(`<${tag}\\b[^>]*>[\\s\\S]*?<\\/${tag}>`, 'gi')
    cleaned = cleaned.replace(blockRe, '')
  }

  return cleaned.replace(/<(\/?)([a-zA-Z][a-zA-Z0-9-]*)\b([^>]*)>/g, (_full, slash, rawTag, rawAttrs) => {
    const tag = String(rawTag).toLowerCase()
    if (!ALLOWED_TAGS.has(tag)) {
      return ''
    }
    if (slash) {
      return VOID_TAGS.has(tag) ? '' : `</${tag}>`
    }
    const attrs = parseAttributes(String(rawAttrs || ''))
    const safeAttrs = filterAttributes(tag, attrs)
    return `<${tag}${safeAttrs}>`
  })
}

export function renderSafeMarkdownHtml(md: string): string {
  try {
    const renderer = new marked.Renderer()
    const origText = renderer.text.bind(renderer)
    renderer.html = (rawHtml: string) => escapeHtml(rawHtml)
    renderer.text = function (text: string) {
      let res = origText(text)
      res = res.replace(/\[ \]/g, '<input type="checkbox" disabled class="inline-checkbox">')
      res = res.replace(/\[[xX]\]/g, '<input type="checkbox" checked disabled class="inline-checkbox">')
      return res
    }
    renderer.table = function (header: string, body: string) {
      return `<div class="table-wrapper"><table><thead>${header}</thead><tbody>${body}</tbody></table></div>`
    }
    renderer.listitem = function (text: string, task: boolean, checked: boolean) {
      if (task) {
        const cleanText = text.replace(/^<input[^>]+>/, '').trim()
        return `<li class="task-list-item"><input type="checkbox" ${checked ? 'checked' : ''} disabled class="task-checkbox"> <span>${cleanText}</span></li>`
      }
      return `<li>${text}</li>`
    }
    renderer.link = function (href: string, title: string | null | undefined, text: string) {
      const safeHref = sanitizePreviewUrl(href, false)
      const isExternal = /^https?:\/\//i.test(safeHref)
      const titleAttr = title ? ` title="${escapeHtml(title)}"` : ''
      const targetAttr = isExternal ? ' target="_blank" rel="noopener noreferrer"' : ''
      return `<a href="${escapeHtml(safeHref)}"${titleAttr}${targetAttr}>${text}</a>`
    }
    renderer.image = function (href: string, title: string | null | undefined, text: string) {
      const safeSrc = sanitizePreviewUrl(href, true)
      if (safeSrc === '#') {
        return escapeHtml(text || '')
      }
      const titleAttr = title ? ` title="${escapeHtml(title)}"` : ''
      return `<img src="${escapeHtml(safeSrc)}" alt="${escapeHtml(text || '')}"${titleAttr}>`
    }

    marked.setOptions({
      gfm: true,
      breaks: true,
      renderer
    })

    const rawRendered = marked.parse ? marked.parse(md) : marked(md)
    return sanitizePreviewHtml(typeof rawRendered === 'string' ? rawRendered : String(rawRendered))
  } catch (e) {
    console.warn('[LanShareServer] Markdown parse error:', e)
    return `<pre style="white-space: pre-wrap;">${escapeHtml(md)}</pre>`
  }
}
