import { randomBytes } from 'crypto'

/**
 * Runs hardware probe commands through the interactive SSH shell channel.
 *
 * Jump hosts / nested `ssh` sessions live inside the terminal's foreground shell,
 * so an independent SSH exec channel would still query the jump host. Sending a
 * wrapped command through this channel evaluates it on whichever machine the
 * terminal is currently logged into.
 *
 * Protocol safety:
 * - Every probe uses a fresh random nonce in its begin/end marker lines, so a
 *   user command that happens to be identical can never match our envelope.
 * - Only our echoed command line and the lines between our marker lines are
 *   removed. Every other byte is forwarded to the terminal untouched.
 * - User input typed while a probe is in flight is queued (never dropped) and
 *   flushed as soon as the probe envelope completes or times out.
 */
export interface ITerminalProbeChannelOptions {
  onTerminalData: (text: string) => void
  /** When true, probe timeouts must never inject Ctrl+C into the shared shell (e.g. ZMODEM transfer active). */
  isTransferActive?: () => boolean
}

export type ShellDialect = 'posix' | 'fish' | 'csh'

export function quoteForFish(value: string): string {
  return `'${value.replace(/\\/g, '\\\\').replace(/'/g, "\\'")}'`
}

export function quoteForCsh(value: string): string {
  return `'${value.replace(/'/g, `'\\''`).replace(/!/g, '\\!')}'`
}

/**
 * Wraps a POSIX command for the active interactive shell dialect.
 * POSIX shells keep the zero-overhead fast path untouched; fish/csh/tcsh
 * delegate the POSIX payload to `sh -c` with dialect-safe quoting.
 */
export function wrapCommandForDialect(
  command: string,
  begin: string,
  end: string,
  dialect: ShellDialect = 'posix'
): string {
  if (dialect === 'fish') {
    return `printf '%s\\n' ${begin}; sh -c ${quoteForFish(command)}; printf '%s\\n' ${end}`
  }
  if (dialect === 'csh') {
    return `printf '%s\\n' ${begin}; sh -c ${quoteForCsh(command)}; printf '%s\\n' ${end}`
  }
  // Run injected commands in a subshell so probes/SFTP never mutate the interactive shell state.
  return `printf '%s\\n' ${begin}; ( ${command} ); printf '%s\\n' ${end}`
}

export function detectDialectFromOutput(output: string): ShellDialect | null {
  if (!output || output.length > 400 || output.includes('__MTRC_')) return null
  if (/\bfish:\s/i.test(output)) return 'fish'
  if (
    /Illegal variable name|Invalid null command|Bad : modifier|Event not found|Variable name must begin with a letter/i.test(
      output
    )
  ) {
    return 'csh'
  }
  return null
}

interface IProbeCapture {
  begin: string
  end: string
  wrapped: string
  command: string
  dialect: ShellDialect
  retriedDialect: boolean
  pendingLine: string
  beginFound: boolean
  payloadLines: string[]
  timer: NodeJS.Timeout
  resolve: (output: string) => void
  reject: (err: Error) => void
}

export interface IProbeWritable {
  write(data: string): unknown
}

function busyError(message: string): Error {
  const err = new Error(message)
  ;(err as any).code = 'BUSY'
  return err
}

function stripAnsi(text: string): string {
  return text
    .replace(/\x1b\][^\x07\x1b]*(?:\x07|\x1b\\)/g, '')
    .replace(/\x1b\[[0-9;?]*[ -/]*[@-~]/g, '')
    .replace(/\x1b[()][A-Za-z0-9]/g, '')
    .replace(/\x1b[=>]/g, '')
}

export class TerminalProbeChannel {
  private stream: IProbeWritable
  private onTerminalData: (text: string) => void
  private isTransferActive?: () => boolean

  private lastOutputTime = 0
  private lastInputTime = 0
  private pendingInputLine = ''
  private inputEscapeCarry = ''
  private inputEscapeCarryTime = 0
  private plainTail = ''
  private escapeCarry = ''
  private altScreen = false

  private capture: IProbeCapture | null = null
  private queuedInput: string[] = []
  private pendingClearLine = false
  private awaitingCommandOutput = false
  private suppressTransferEcho = false
  private pendingTransferEcho = ''
  private suppressTransferEchoTimer: NodeJS.Timeout | null = null
  private discardingUntilPrompt = false
  private discardTimer: NodeJS.Timeout | null = null
  private discardIdleTimer: NodeJS.Timeout | null = null
  private discardEndMarker: string | null = null
  private discardTail = ''
  private shellDialect: ShellDialect = 'posix'
  private shellDialectExplicit = false
  private disposed = false

  public setShellDialect(dialect: ShellDialect): void {
    this.shellDialect = dialect
    this.shellDialectExplicit = true
  }

  public getShellDialect(): ShellDialect {
    return this.shellDialect
  }
  constructor(stream: IProbeWritable, options: ITerminalProbeChannelOptions) {
    this.stream = stream
    this.onTerminalData = options.onTerminalData
    this.isTransferActive = options.isTransferActive
  }

  public handleTerminalData(text: string): void {
    if (this.disposed || !text) return
    this.lastOutputTime = Date.now()
    this.updateTerminalState(text)

    if (this.discardingUntilPrompt) {
      if (this.discardEndMarker) {
        this.discardTail = (this.discardTail + text).slice(-(this.discardEndMarker.length + 16))
      }
      const last = this.getLastPlainLine()
      if (
        (this.discardEndMarker && this.discardTail.includes(this.discardEndMarker)) ||
        (last && this.isRecognizedShellPrompt(last))
      ) {
        this.finishDiscardAndResume()
      } else {
        this.scheduleDiscardIdle()
      }
      return
    }

    if (this.capture) {
      this.appendCaptureText(text)
      return
    }

    this.awaitingCommandOutput = false
    this.forwardToTerminal(text)
  }

  public handleUserInput(data: string): void {
    if (this.disposed || !data) return
    this.lastInputTime = Date.now()
    if (/[\r\n]/.test(data)) {
      this.awaitingCommandOutput = true
    }
    this.trackPendingInput(data)

    if (this.discardingUntilPrompt) {
      if (data.includes('\x03')) {
        this.finishDiscardAndResume()
        this.stream.write(data)
        return
      }
      this.queuedInput.push(data)
      return
    }

    if (this.capture) {
      if (data.includes('\x03')) {
        // User explicitly interrupted the probe.
        const capture = this.capture
        this.capture = null
        clearTimeout(capture.timer)
        capture.reject(busyError('Probe interrupted by user'))
        this.pendingClearLine = false
        this.awaitingCommandOutput = false
        this.flushQueuedInput()
        this.stream.write(data)
        return
      }
      // Keep user input in order without sending it in the middle of the probe
      // envelope; it is flushed as soon as the envelope finishes or times out.
      this.queuedInput.push(data)
      return
    }

    this.stream.write(data)
  }

  public launchCommandForTransfer(command: string, options?: { fast?: boolean }): Promise<void> {
    if (this.disposed) return Promise.reject(busyError('Terminal channel disposed'))
    if (this.capture) return Promise.reject(busyError('Probe already running'))
    if (!this.isIdleAtPrompt(Date.now(), options?.fast === true)) {
      return Promise.reject(busyError('Terminal is busy'))
    }

    let wrappedCommand = `( ${command} )`
    if (this.shellDialect === 'fish') {
      wrappedCommand = `sh -c ${quoteForFish(command)}`
    } else if (this.shellDialect === 'csh') {
      wrappedCommand = `sh -c ${quoteForCsh(command)}`
    }

    if (this.suppressTransferEchoTimer) {
      clearTimeout(this.suppressTransferEchoTimer)
      this.suppressTransferEchoTimer = null
    }
    this.suppressTransferEcho = true
    this.pendingTransferEcho = ''
    this.suppressTransferEchoTimer = setTimeout(() => {
      this.suppressTransferEchoTimer = null
      if (this.suppressTransferEcho) {
        this.suppressTransferEcho = false
        const leftover = this.pendingTransferEcho
        this.pendingTransferEcho = ''
        if (leftover) this.onTerminalData(leftover)
      }
    }, 1200)

    this.stream.write(' ' + wrappedCommand + '\r')
    return Promise.resolve()
  }

  public runCommand(command: string, timeoutMs = 5000, options?: { fast?: boolean }): Promise<string> {
    if (this.disposed) return Promise.reject(busyError('Terminal channel disposed'))
    if (this.capture) return Promise.reject(busyError('Probe already running'))
    if (!this.isIdleAtPrompt(Date.now(), options?.fast === true)) {
      return Promise.reject(busyError('Terminal is busy'))
    }

    return new Promise<string>((resolve, reject) => {
      const token = `MT${Date.now().toString(36)}${randomBytes(6).toString('hex')}`.toUpperCase()
      const begin = `__${token}_BEGIN__`
      const end = `__${token}_END__`
      const dialect = this.shellDialect
      const wrapped = wrapCommandForDialect(command, begin, end, dialect)

      const timer = setTimeout(() => {
        if (!this.capture || this.capture.begin !== begin) return
        const capture = this.capture
        this.capture = null
        this.pendingClearLine = false
        this.awaitingCommandOutput = false
        // Never leak the probe command/output into the user's terminal. Abort
        // the slow remote command and swallow everything until the shell settles.
        this.beginDiscardUntilPrompt(capture.end)
        // Never interrupt an active ZMODEM transfer with a probe timeout.
        if (!this.isTransferActive?.()) {
          try {
            this.stream.write('\x03')
          } catch {
            // ignore
          }
        }
        capture.reject(busyError('Terminal probe command timed out'))
      }, timeoutMs)

      this.capture = {
        begin,
        end,
        wrapped,
        command,
        dialect,
        retriedDialect: false,
        pendingLine: '',
        beginFound: false,
        payloadLines: [],
        timer,
        resolve,
        reject
      }

      // Leading space lets shells with ignorespace/ignoreboth keep this hidden
      // probe out of the user's interactive history.
      this.stream.write(' ' + wrapped + '\r')
    })
  }

  private isExcludedPromptLine(last: string): boolean {
    const lower = last.toLowerCase()
    if (/^[A-Za-z]:\\/.test(last) || /^PS\s+/i.test(last)) return true
    // Prompts ending in colon/question marks are input dialogs, not shell prompts.
    if (/[:：?？]\s*$/.test(last)) return true
    if (/^(?:\.{2,}|…+)\s*$/.test(last)) return true
    if (/(?:password|passphrase|passcode|verification|one[- ]time|otp|2fa|mfa|totp|token|pin|secret|密码|口令|验证码|动态码|二次验证|请输入).*[:：?？]\s*$/i.test(last)) {
      return true
    }
    if (/--more--|\(end\)|press\s+(?:any\s+key|enter)|hit\s+enter|\[\s*y\s*\/\s*n\s*\]|\(\s*yes\s*\/\s*no\s*\)|do you want|are you sure|continue\?/i.test(last)) {
      return true
    }
    // JumpServer / bastion menus and REPL / database / transfer prompts.
    if (/^(?:opt|search|host|select|choice|menu|option|input|query|filter|username|login|account|target|asset|command|cmd)\b[^]*[:：>＞?？]\s*$/i.test(last)) {
      return true
    }
    if (/^\[(?:host|opt|search|select|menu|choice|asset|target)[^\]]*\]\s*[:：>＞?？#$%]?\s*$/i.test(last)) {
      return true
    }
    if (/^(?:>>>|>+\s*|mysql|mariadb|sqlite|psql|postgres|ftp|sftp|telnet|gdb|lldb|node|redis(?:-cli)?|irb|pry|lua|php|tclsh|python|ipython|ruby|perl|js|deno|bun)\b[^]*[>＞]\s*$/i.test(last)) {
      return true
    }
    // Common generic continuation/choice prompts.
    if (lower.endsWith('>') && !/^[A-Za-z0-9._-]+@[A-Za-z0-9._-]+(?:\s+[^>]*)?[>＞]\s*$/.test(last)) {
      return true
    }
    return false
  }

  private getLastPlainLine(): string | null {
    const lines = this.plainTail
      .split(/\r?\n|\r/)
      .map((line) => line.trim())
      .filter(Boolean)
    return lines.length > 0 ? lines[lines.length - 1] : null
  }

  private isRecognizedShellPrompt(last: string): boolean {
    if (last.length > 200) return false
    if (this.isExcludedPromptLine(last)) return false
    // Reject progress outputs like `progress: 100%`, `build: 98%`, `50%`.
    if (/(?:^|[:\s])\d+(?:\.\d+)?%\s*$/.test(last)) return false

    const promptGlyphs = /[❯➜»›▸▶➤λ→]/
    const simplePrompt = /[❯➜»›▸▶➤λ→]|[$#%]/
    const endsWithSimplePrompt = /(?:[$#%]|[❯➜»›▸▶➤λ→])\s*$/.test(last)

    // Standard bash/zsh/root prompts: `[user@host ~]$`, `root@host:~#`, `user@host ❯`.
    if (/@/.test(last) && endsWithSimplePrompt) return true
    // Powerline prompts may include a right-side segment after the prompt glyph.
    if (/@/.test(last) && promptGlyphs.test(last)) return true
    // `host:~#`, `container:/$` style prompts without user@host.
    if (/^[A-Za-z0-9._-]+:[^$#%❯➜»›▸▶➤λ→]*[❯➜»›▸▶➤λ→]?\s*[$#%❯➜»›▸▶➤λ→]\s*$/.test(last)) {
      return true
    }
    // Bare `$ ` / `# ` / `❯ ` styles.
    if (simplePrompt.test(last) && /^[$#%❯➜»›▸▶➤λ→]\s*$/.test(last)) return true
    // zsh themes such as robbyrussell render the glyph at the start of the line:
    // `➜  project git:(main)`.
    if (/^[❯➜»›▸▶➤λ→]\s+/.test(last)) return true
    // Fish: `user@host ~>`.
    if (/^[A-Za-z0-9._-]+@[A-Za-z0-9._-]+(?:\s+[^>]*)?[>＞]\s*$/.test(last)) {
      if (!this.shellDialectExplicit) {
        this.shellDialect = 'fish'
      }
      return true
    }
    return false
  }

  public isIdleAtPrompt(now = Date.now(), fast = false): boolean {
    if (this.disposed || this.capture || this.altScreen || this.discardingUntilPrompt) return false
    if (!fast) {
      if (now - this.lastOutputTime < 700) return false
      if (now - this.lastInputTime < 500) return false
    }
    if (this.pendingInputLine.length > 0) return false
    if (this.awaitingCommandOutput) return false

    const last = this.getLastPlainLine()
    return last ? this.isRecognizedShellPrompt(last) : false
  }

  public isAtBastionMenu(): boolean {
    if (this.disposed || this.capture || this.altScreen || this.discardingUntilPrompt) return false
    const last = this.getLastPlainLine()
    if (!last) return false
    if (/^no assets$/i.test(last)) return true
    if (/^(?:请选择|输入.*搜索|搜索|主机列表)\s*[:：]?\s*$/.test(last)) return true
    return /^(?:opt|search|host|select|choice|menu|option|\[\s*(?:host|opt|search|select|menu|choice|asset|target)[^\]]*\])\s*[:：>＞]?\s*$/i.test(last)
  }

  public cancelActiveProbe(): void {
    if (!this.capture) return
    const capture = this.capture
    this.capture = null
    clearTimeout(capture.timer)
    this.pendingClearLine = false
    capture.reject(busyError('Probe cancelled because a ZMODEM transfer started'))
  }

  public resumeAfterTransfer(): void {
    if (this.disposed || this.capture) return
    this.flushQueuedInput()
  }

  public dispose(): void {
    if (this.disposed) return
    this.disposed = true
    this.queuedInput = []
    this.inputEscapeCarry = ''
    this.inputEscapeCarryTime = 0
    this.suppressTransferEcho = false
    this.pendingTransferEcho = ''
    if (this.suppressTransferEchoTimer) {
      clearTimeout(this.suppressTransferEchoTimer)
      this.suppressTransferEchoTimer = null
    }
    this.discardingUntilPrompt = false
    this.discardEndMarker = null
    this.discardTail = ''
    if (this.discardTimer) {
      clearTimeout(this.discardTimer)
      this.discardTimer = null
    }
    if (this.discardIdleTimer) {
      clearTimeout(this.discardIdleTimer)
      this.discardIdleTimer = null
    }
    if (this.capture) {
      clearTimeout(this.capture.timer)
      const reject = this.capture.reject
      this.capture = null
      reject(busyError('Terminal channel closed'))
    }
  }

  private beginDiscardUntilPrompt(endMarker?: string): void {
    this.discardingUntilPrompt = true
    this.discardEndMarker = endMarker || null
    this.discardTail = ''
    if (this.discardTimer) clearTimeout(this.discardTimer)
    if (this.discardIdleTimer) {
      clearTimeout(this.discardIdleTimer)
      this.discardIdleTimer = null
    }
    // Safety fallback in case the remote shell never returns to a prompt.
    this.discardTimer = setTimeout(() => {
      this.discardTimer = null
      if (this.discardingUntilPrompt) {
        this.finishDiscardAndResume()
      }
    }, 1500)
  }

  private scheduleDiscardIdle(): void {
    if (this.discardIdleTimer) clearTimeout(this.discardIdleTimer)
    this.discardIdleTimer = setTimeout(() => {
      this.discardIdleTimer = null
      if (this.discardingUntilPrompt) {
        this.finishDiscardAndResume()
      }
    }, 350)
  }

  private finishDiscardAndResume(): void {
    if (this.discardTimer) {
      clearTimeout(this.discardTimer)
      this.discardTimer = null
    }
    if (this.discardIdleTimer) {
      clearTimeout(this.discardIdleTimer)
      this.discardIdleTimer = null
    }
    this.discardEndMarker = null
    this.discardTail = ''
    this.discardingUntilPrompt = false
    this.awaitingCommandOutput = false
    this.pendingClearLine = false
    this.flushQueuedInput()
  }

  private forwardToTerminal(text: string): void {
    if (!text) return
    if (this.suppressTransferEcho) {
      this.pendingTransferEcho += text
      const nlIdx = this.pendingTransferEcho.indexOf('\n')
      if (nlIdx !== -1) {
        const remainder = this.pendingTransferEcho.slice(nlIdx + 1)
        this.suppressTransferEcho = false
        this.pendingTransferEcho = ''
        if (this.suppressTransferEchoTimer) {
          clearTimeout(this.suppressTransferEchoTimer)
          this.suppressTransferEchoTimer = null
        }
        if (remainder) {
          this.onTerminalData(remainder)
        }
        return
      }
      if (this.pendingTransferEcho.length > 512) {
        const flushed = this.pendingTransferEcho
        this.suppressTransferEcho = false
        this.pendingTransferEcho = ''
        if (this.suppressTransferEchoTimer) {
          clearTimeout(this.suppressTransferEchoTimer)
          this.suppressTransferEchoTimer = null
        }
        this.onTerminalData(flushed)
      }
      return
    }
    if (this.pendingClearLine) {
      this.pendingClearLine = false
      // Replace the old prompt line with the new prompt/output produced after
      // our hidden probe, instead of leaving two prompts on screen.
      this.onTerminalData('\r\x1b[K' + text)
      return
    }
    this.onTerminalData(text)
  }

  private flushQueuedInput(): void {
    if (this.disposed || this.queuedInput.length === 0) return
    const chunks = this.queuedInput.splice(0)
    for (const chunk of chunks) {
      this.stream.write(chunk)
    }
  }

  private updateTerminalState(text: string): void {
    // Track alternate screen usage (vim/less/top) using a tiny carry buffer so
    // an escape sequence split across chunks is still recognized.
    const scan = this.escapeCarry + text
    scan.replace(/\x1b\[\?(?:1049|1047|47)([hl])/g, (_match, mode: string) => {
      this.altScreen = mode === 'h'
      return ''
    })
    this.escapeCarry = scan.slice(-24)

    this.plainTail = (this.plainTail + stripAnsi(text)).slice(-2048)
  }

  private trackPendingInput(data: string): void {
    const now = Date.now()
    if (this.inputEscapeCarry && now - this.inputEscapeCarryTime > 200) {
      this.inputEscapeCarry = ''
      this.inputEscapeCarryTime = 0
    }
    const combined = this.inputEscapeCarry + data
    this.inputEscapeCarry = ''
    this.inputEscapeCarryTime = 0

    // Only strip terminal query responses (OSC replies, DA, CPR, window reports)
    // so real keyboard keys (arrows/Home/End/Delete) still count as pending input.
    const cleaned = combined
      .replace(/\x1b\][^\x07\x1b]*(?:\x07|\x1b\\)/g, '')
      .replace(/\x1b\[(?:[?>=][0-9;]*c|[0-9]+;[0-9]+R|[0-9;]*t)/g, '')
      .replace(/\x1b[=>]/g, '')
    for (let i = 0; i < cleaned.length; i++) {
      const ch = cleaned[i]
      if (ch === '\r' || ch === '\n' || ch === '\x03' || ch === '\x15' || ch === '\x04') {
        this.pendingInputLine = ''
      } else if (ch === '\x7f' || ch === '\b') {
        this.pendingInputLine = this.pendingInputLine.slice(0, -1)
      } else if (ch === '\x1b') {
        const remaining = cleaned.slice(i)
        if (remaining.length <= 64) {
          // Carry incomplete escape sequences split across short input chunks.
          if (
            remaining === '\x1b' ||
            remaining === '\x1b[' ||
            remaining === '\x1bO' ||
            /^\x1b\[[0-9;?=> ]*$/.test(remaining) ||
            /^\x1b\][^\x07\x1b]*$/.test(remaining)
          ) {
            this.inputEscapeCarry = remaining
            this.inputEscapeCarryTime = now
            return
          }
        }
        // Collapse a non-query escape sequence (arrows/Home/End/Delete...) to a
        // single pending marker so one Backspace clears it.
        if (cleaned[i + 1] === '[') {
          i += 2
          while (i < cleaned.length && /[0-9;?=> ]/.test(cleaned[i])) i++
          if (i < cleaned.length) i++
          i--
        } else if (cleaned[i + 1] === 'O') {
          // SS3 sequences (e.g. \x1bOA..\x1bOD, \x1bOH/\x1bOF, \x1bOP..\x1bOS)
          i += Math.min(2, cleaned.length - 1 - i)
        } else if (i + 1 < cleaned.length) {
          i++
        }
        this.pendingInputLine += 'x'
      } else if (ch >= ' ') {
        this.pendingInputLine += ch
      }
    }
  }

  private lineContent(line: string): string {
    return stripAnsi(line).replace(/\r?\n$/, '').trim()
  }

  private appendCaptureText(text: string): void {
    const capture = this.capture
    if (!capture) return
    capture.pendingLine += text
    let start = 0
    for (;;) {
      const nl = capture.pendingLine.indexOf('\n', start)
      if (nl === -1) break
      const line = capture.pendingLine.slice(start, nl + 1)
      start = nl + 1
      if (!capture.beginFound) {
        if (this.lineContent(line) === capture.begin) {
          capture.beginFound = true
        }
      } else if (this.lineContent(line) === capture.end) {
        const visibleText = capture.pendingLine.slice(start)
        const output = capture.payloadLines.join('')
        const detected =
          !this.shellDialectExplicit && capture.dialect === 'posix' && !capture.retriedDialect
            ? detectDialectFromOutput(output)
            : null
        if (detected) {
          this.shellDialect = detected
          const retryToken = `MT${Date.now().toString(36)}${randomBytes(6).toString('hex')}`.toUpperCase()
          const retryBegin = `__${retryToken}_BEGIN__`
          const retryEnd = `__${retryToken}_END__`
          const retryWrapped = wrapCommandForDialect(capture.command, retryBegin, retryEnd, detected)
          capture.begin = retryBegin
          capture.end = retryEnd
          capture.wrapped = retryWrapped
          capture.dialect = detected
          capture.retriedDialect = true
          capture.pendingLine = ''
          capture.beginFound = false
          capture.payloadLines = []
          this.stream.write(' ' + retryWrapped + '\r')
          return
        }
        this.capture = null
        clearTimeout(capture.timer)
        if (visibleText.length > 0) {
          this.pendingClearLine = false
          this.onTerminalData('\r\x1b[K' + visibleText)
        } else {
          this.pendingClearLine = true
        }
        this.flushQueuedInput()
        capture.resolve(output)
        return
      } else {
        capture.payloadLines.push(line)
      }
    }
    if (start > 0) {
      capture.pendingLine = capture.pendingLine.slice(start)
    }
  }
}
