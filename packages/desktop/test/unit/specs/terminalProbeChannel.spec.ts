// @vitest-environment node
import { execFileSync } from 'child_process'
import * as fs from 'fs'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import {
  detectDialectFromOutput,
  quoteForCsh,
  quoteForFish,
  TerminalProbeChannel,
  wrapCommandForDialect
} from '../../../src/main/terminal/terminalProbeChannel'
import { LinuxHardwareProbe } from '../../../src/main/terminal/probeEngine'

class FakeStream {
  public writes: string[] = []
  public write(data: string): boolean {
    this.writes.push(data)
    return true
  }
}

describe('TerminalProbeChannel', () => {
  let stream: FakeStream
  let forwarded: string[]
  let channel: TerminalProbeChannel

  beforeEach(() => {
    vi.useFakeTimers()
    vi.setSystemTime(new Date('2026-01-01T00:00:00Z'))
    stream = new FakeStream()
    forwarded = []
    channel = new TerminalProbeChannel(stream, {
      onTerminalData: (text) => forwarded.push(text)
    })
    channel.handleTerminalData('root@host:~# ')
  })

  afterEach(() => {
    channel.dispose()
    vi.useRealTimers()
  })

  function advanceIdle(): void {
    vi.advanceTimersByTime(800)
  }

  it('strips only the nonce-tagged probe command and output', async () => {
    advanceIdle()
    const promise = channel.runCommand('echo hello')
    expect(stream.writes).toHaveLength(1)

    const wrapped = stream.writes[0]
    const beginMatch = wrapped.match(/__[A-Z0-9_]+_BEGIN__/)
    expect(beginMatch).toBeTruthy()
    const begin = beginMatch![0]
    const end = begin.replace('_BEGIN__', '_END__')

    // Remote PTY echoes our wrapped command, then executes it.
    channel.handleTerminalData(wrapped.slice(0, -1) + '\r\n')
    channel.handleTerminalData(`${begin}\r\nhello\r\n${end}\r\nroot@host:~# `)

    await expect(promise).resolves.toContain('hello')
    const visible = forwarded.join('')
    expect(visible).toContain('root@host:~#')
    expect(visible).not.toContain(begin)
    expect(visible).not.toContain(end)
    expect(visible).not.toContain('hello')
  })

  it('never matches a user command that is identical to the probe command', () => {
    advanceIdle()
    forwarded = []
    const userOutput = 'echo hello\r\nhello\r\nroot@host:~# '
    channel.handleTerminalData(userOutput)
    expect(forwarded.join('')).toBe(userOutput)
  })

  it('queues user input during a probe and flushes it in order afterwards', async () => {
    advanceIdle()
    const promise = channel.runCommand('echo probe')
    const wrapped = stream.writes[0]
    const beginMatch = wrapped.match(/__[A-Z0-9_]+_BEGIN__/)
    const begin = beginMatch![0]
    const end = begin.replace('_BEGIN__', '_END__')

    channel.handleUserInput('l')
    channel.handleUserInput('s\r')
    expect(stream.writes).toHaveLength(1)

    channel.handleTerminalData(wrapped.slice(0, -1) + '\r\n')
    channel.handleTerminalData(`${begin}\r\nhello\r\n${end}\r\nroot@host:~# `)
    await expect(promise).resolves.toContain('hello')

    expect(stream.writes.slice(1)).toEqual(['l', 's\r'])
    expect(forwarded.join('')).toContain('root@host:~#')
  })

  it('does not inject after the user submits a command until the next prompt appears', () => {
    advanceIdle()
    channel.handleUserInput('sz file\r')
    vi.advanceTimersByTime(800)
    expect(channel.isIdleAtPrompt()).toBe(false)

    channel.handleTerminalData('sz file\r\n')
    vi.advanceTimersByTime(800)
    expect(channel.isIdleAtPrompt()).toBe(false)

    channel.handleTerminalData('root@host:~# ')
    vi.advanceTimersByTime(800)
    expect(channel.isIdleAtPrompt()).toBe(true)
  })

  it('rejects promptly on timeout, hides late probe output, and resumes at the next prompt', async () => {
    advanceIdle()
    const promise = channel.runCommand('echo probe')
    const pending = promise.catch((err) => err)
    const wrapped = stream.writes[0]
    const beginMatch = wrapped.match(/__[A-Z0-9_]+_BEGIN__/)
    const begin = beginMatch![0]
    const end = begin.replace('_BEGIN__', '_END__')

    channel.handleTerminalData(wrapped.slice(0, -1) + '\r\n')
    channel.handleUserInput('ls\r')
    vi.advanceTimersByTime(5000)
    const err = await pending
    expect(err).toMatchObject({ code: 'BUSY' })
    expect(stream.writes[stream.writes.length - 1]).toBe('\x03')

    // Late probe output / end marker must not leak to the terminal.
    channel.handleTerminalData(`${begin}\r\nlate-output\r\n${end}\r\nroot@host:~# `)
    const visible = forwarded.join('')
    expect(visible).not.toContain('late-output')
    expect(visible).not.toContain(begin)
    expect(visible).not.toContain(end)
    expect(stream.writes.slice(2)).toEqual(['ls\r'])
  })

  it('recovers from timeout discard on non-standard prompts via idle fallback', async () => {
    advanceIdle()
    const promise = channel.runCommand('echo probe')
    const pending = promise.catch((err) => err)
    vi.advanceTimersByTime(5000)
    await expect(pending).resolves.toMatchObject({ code: 'BUSY' })

    channel.handleTerminalData('custom-prompt> ')
    expect(forwarded.join('')).not.toContain('custom-prompt')
    vi.advanceTimersByTime(400)
    forwarded = []
    channel.handleTerminalData('visible-output\r\n')
    expect(forwarded.join('')).toContain('visible-output')
  })

  it('drops ANSI-highlighted / wrapped probe echo before the begin marker', async () => {
    advanceIdle()
    const promise = channel.runCommand('echo hello')
    const wrapped = stream.writes[0]
    const begin = wrapped.match(/__[A-Z0-9_]+_BEGIN__/)![0]
    const end = begin.replace('_BEGIN__', '_END__')

    channel.handleTerminalData(`\x1b[32mecho\x1b[0m ${wrapped.slice(5, -1)}\r\n`)
    channel.handleTerminalData(`${begin}\r\nhello\r\n${end}\r\nroot@host:~# `)
    await expect(promise).resolves.toContain('hello')

    const visible = forwarded.join('')
    expect(visible).not.toContain('echo')
    expect(visible).not.toContain(begin)
    expect(visible).toContain('root@host:~#')
  })

  it('detects bastion menu prompts separately from shell prompts', () => {
    advanceIdle()
    for (const prompt of ['\r\nOpt> ', '\r\n[Host]> ', '\r\nSearch: ']) {
      channel.handleTerminalData(prompt)
      expect(channel.isAtBastionMenu()).toBe(true)
      vi.advanceTimersByTime(800)
      expect(channel.isIdleAtPrompt()).toBe(false)
    }
    channel.handleTerminalData('\r\n[user@host ~]$ ')
    vi.advanceTimersByTime(800)
    expect(channel.isAtBastionMenu()).toBe(false)
    expect(channel.isIdleAtPrompt()).toBe(true)
  })

  it('rejects an in-flight probe and discards queued input on disconnect', async () => {
    advanceIdle()
    const promise = channel.runCommand('echo probe')
    const pending = promise.catch((err) => err)
    channel.handleUserInput('sz file\r')
    channel.dispose()
    await expect(pending).resolves.toMatchObject({ code: 'BUSY' })
  })

  it('does not inject while the user is typing or in an alternate screen', () => {
    advanceIdle()
    channel.handleTerminalData('\x1b[?1049h')
    expect(channel.isIdleAtPrompt()).toBe(false)
    channel.handleTerminalData('\x1b[?1049lroot@host:~# ')
    channel.handleUserInput('l')
    vi.advanceTimersByTime(800)
    expect(channel.isIdleAtPrompt()).toBe(false)
  })

  it('collapses SS3 arrow keys to a single pending marker cleared by one Backspace', () => {
    advanceIdle()
    channel.handleUserInput('\x1bOA')
    vi.advanceTimersByTime(800)
    expect(channel.isIdleAtPrompt()).toBe(false)

    channel.handleUserInput('\x7f')
    vi.advanceTimersByTime(800)
    expect(channel.isIdleAtPrompt()).toBe(true)
  })

  it('carries split SS3 and CSI input escape sequences across chunks', () => {
    advanceIdle()
    channel.handleUserInput('\x1b')
    channel.handleUserInput('[')
    channel.handleUserInput('A')
    vi.advanceTimersByTime(800)
    expect(channel.isIdleAtPrompt()).toBe(false)

    channel.handleUserInput('\x7f')
    vi.advanceTimersByTime(800)
    expect(channel.isIdleAtPrompt()).toBe(true)

    channel.handleUserInput('\x1b')
    channel.handleUserInput('O')
    channel.handleUserInput('B')
    vi.advanceTimersByTime(800)
    expect(channel.isIdleAtPrompt()).toBe(false)

    channel.handleUserInput('\x7f')
    vi.advanceTimersByTime(800)
    expect(channel.isIdleAtPrompt()).toBe(true)
  })

  it('rejects progress percentages as prompts while keeping valid zsh % prompts', () => {
    advanceIdle()
    for (const line of ['\r\nprogress: 100%', '\r\nbuild: 98%', '\r\ndownload 42.5%', '\r\n100%']) {
      channel.handleTerminalData(line)
      vi.advanceTimersByTime(800)
      expect(channel.isIdleAtPrompt()).toBe(false)
    }
    for (const prompt of ['\r\nuser@host ~ % ', '\r\n[user@host ~]% ', '\r\nhost:~% ']) {
      channel.handleTerminalData(prompt)
      vi.advanceTimersByTime(800)
      expect(channel.isIdleAtPrompt()).toBe(true)
    }
  })

  it('captures large multi-chunk base64 payloads incrementally without data loss', async () => {
    advanceIdle()
    const promise = channel.runCommand('cat big')
    const wrapped = stream.writes[0]
    const begin = wrapped.match(/__[A-Z0-9_]+_BEGIN__/)![0]
    const end = begin.replace('_BEGIN__', '_END__')

    const payload = Buffer.alloc(128 * 1024, 0x41).toString('base64')
    channel.handleTerminalData(wrapped.slice(0, -1) + '\r\n')
    channel.handleTerminalData(`${begin}\r\n`)
    for (let i = 0; i < payload.length; i += 4096) {
      channel.handleTerminalData(payload.slice(i, i + 4096))
    }
    channel.handleTerminalData(`\r\n${end}\r\nroot@host:~# `)

    const output = await promise
    expect(output.replace(/\s+/g, '')).toBe(payload)
  })

  it('detects discardEndMarker split across chunks after timeout', async () => {
    advanceIdle()
    const promise = channel.runCommand('slow cmd')
    const pending = promise.catch((err) => err)
    const wrapped = stream.writes[0]
    const begin = wrapped.match(/__[A-Z0-9_]+_BEGIN__/)![0]
    const end = begin.replace('_BEGIN__', '_END__')

    vi.advanceTimersByTime(5000)
    await expect(pending).resolves.toMatchObject({ code: 'BUSY' })

    const splitAt = Math.floor(end.length / 2)
    channel.handleTerminalData('late-junk\r\n' + end.slice(0, splitAt))
    channel.handleTerminalData(end.slice(splitAt) + '\r\n')
    forwarded = []
    channel.handleTerminalData('after-resume\r\n')
    expect(forwarded.join('')).toContain('after-resume')
  })

  it('does not treat REPL or bastion menu prompts as shell prompts', () => {
    advanceIdle()
    for (const prompt of ['\r\n>>> ', '\r\nmysql> ', '\r\nOpt> ', '\r\n[Host]> ', '\r\nSearch: ']) {
      channel.handleTerminalData(prompt)
      vi.advanceTimersByTime(800)
      expect(channel.isIdleAtPrompt()).toBe(false)
    }
    channel.handleTerminalData('\r\n[user@host ~]$ ')
    vi.advanceTimersByTime(800)
    expect(channel.isIdleAtPrompt()).toBe(true)
    channel.handleTerminalData('\r\n➜  project git:(main) ')
    vi.advanceTimersByTime(800)
    expect(channel.isIdleAtPrompt()).toBe(true)
  })

  it('auto-detects fish dialect from fish prompts unless explicitly overridden', () => {
    advanceIdle()
    channel.handleTerminalData('\r\nuser@host ~> ')
    vi.advanceTimersByTime(800)
    expect(channel.isIdleAtPrompt()).toBe(true)
    expect(channel.getShellDialect()).toBe('fish')

    channel.setShellDialect('posix')
    channel.handleTerminalData('\r\nuser@host ~> ')
    expect(channel.getShellDialect()).toBe('posix')
  })

  it('auto-retries once using csh wrapping when syntax error output is detected', async () => {
    advanceIdle()
    const promise = channel.runCommand("echo 'hi! $HOME'")
    const firstWrapped = stream.writes[0]
    expect(firstWrapped).toContain('( echo ')
    const begin1 = firstWrapped.match(/__[A-Z0-9_]+_BEGIN__/)![0]
    const end1 = begin1.replace('_BEGIN__', '_END__')

    channel.handleTerminalData(`${begin1}\r\nIllegal variable name.\r\n${end1}\r\n`)
    expect(channel.getShellDialect()).toBe('csh')
    expect(stream.writes).toHaveLength(2)

    const secondWrapped = stream.writes[1]
    expect(secondWrapped).toContain('sh -c ')
    expect(secondWrapped).toContain('\\!')
    const begin2 = secondWrapped.match(/__[A-Z0-9_]+_BEGIN__/)![0]
    const end2 = begin2.replace('_BEGIN__', '_END__')
    channel.handleTerminalData(`${begin2}\r\nhi! $HOME\r\n${end2}\r\nroot@host:~# `)

    await expect(promise).resolves.toContain('hi! $HOME')
  })
})

describe('TerminalProbeChannel shell dialects', () => {
  it('keeps posix fast path untouched and wraps fish/csh safely via sh -c', () => {
    const cmd = `printf '%s\\n' "a!b" 'c\\d' $HOME`
    expect(wrapCommandForDialect(cmd, 'B', 'E', 'posix')).toBe(
      `printf '%s\\n' B; ( ${cmd} ); printf '%s\\n' E`
    )
    expect(quoteForFish(`a'b\\c`)).toBe(`'a\\'b\\\\c'`)
    expect(quoteForCsh(`a'b!c`)).toBe(`'a'\\''b\\!c'`)
    expect(wrapCommandForDialect(cmd, 'B', 'E', 'fish')).toBe(
      `printf '%s\\n' B; sh -c ${quoteForFish(cmd)}; printf '%s\\n' E`
    )
    expect(wrapCommandForDialect(cmd, 'B', 'E', 'csh')).toBe(
      `printf '%s\\n' B; sh -c ${quoteForCsh(cmd)}; printf '%s\\n' E`
    )
  })

  it('detects fish and csh syntax errors without false positives', () => {
    expect(detectDialectFromOutput('fish: Unknown command')).toBe('fish')
    expect(detectDialectFromOutput('Illegal variable name.')).toBe('csh')
    expect(detectDialectFromOutput('Invalid null command.')).toBe('csh')
    expect(detectDialectFromOutput('Bad : modifier in $ (/).')).toBe('csh')
    expect(detectDialectFromOutput('0: Event not found.')).toBe('csh')
    expect(detectDialectFromOutput('Variable name must begin with a letter.')).toBe('csh')
    expect(detectDialectFromOutput('normal output')).toBeNull()
    expect(detectDialectFromOutput('__MTRC_0__\nfish: literal')).toBeNull()
    expect(detectDialectFromOutput('fish: '.repeat(100))).toBeNull()
  })

  for (const shellBin of ['/bin/csh', '/bin/tcsh']) {
    const itIfExists = fs.existsSync(shellBin) ? it : it.skip
    itIfExists(`executes wrapped POSIX commands cleanly inside real ${shellBin}`, () => {
      const payload = `it's a test! \\path\\file $(echo OK)`
      const b64 = Buffer.from(payload, 'utf8').toString('base64')
      const cmd = `printf '%s\\n' '${payload.replace(/'/g, `'\\''`)}'; printf '%s' '${b64}' | base64 -d 2>/dev/null || printf '%s' '${b64}' | base64 -D; printf '\\nSUBST:%s\\n' "$(echo OK)"`
      const wrapped = wrapCommandForDialect(cmd, '__B__', '__E__', 'csh')
      const output = execFileSync(shellBin, ['-f', '-c', wrapped], { encoding: 'utf8' })
      expect(output).toContain('__B__')
      expect(output).toContain('__E__')
      expect(output).toContain(payload)
      expect(output).toContain('SUBST:OK')
    })
  }
})

describe('LinuxHardwareProbe parsing', () => {
  it('parses sectioned Linux proc/df output', () => {
    const probe = new LinuxHardwareProbe(() => Promise.resolve(''), () => {})
    const sample = [
      '__MT_S_CPU__',
      'cpu  100 0 50 800 0 0 0 0 0',
      'cpu0 50 0 25 400 0 0 0 0 0',
      'cpu1 50 0 25 400 0 0 0 0 0',
      '__MT_S_MEM__',
      'MemTotal:       1000000 kB',
      'MemAvailable:    500000 kB',
      'SwapTotal:       200000 kB',
      'SwapFree:        150000 kB',
      '__MT_S_LOAD__',
      '0.01 0.02 0.03 1/100 12345',
      '__MT_S_NET__',
      'Inter-|   Receive                                                |  Transmit',
      ' face |bytes    packets errs drop fifo frame compressed multicast|bytes    packets errs drop fifo colls carrier compressed',
      '    lo: 100 1 0 0 0 0 0 0 100 1 0 0 0 0 0 0',
      '  eth0: 1000 1 0 0 0 0 0 0 2000 1 0 0 0 0 0 0',
      '__MT_S_UP__',
      '12345.67 23456.78',
      '__MT_S_HOST__',
      'my-server',
      '__MT_S_DF__',
      'Filesystem     1024-blocks    Used Available Capacity Mounted on',
      '/dev/sda1         1000000  400000    600000      40% /',
      'tmpfs                 1000       0      1000       0% /run',
      '__MT_S_PROC__',
      '277',
      '__MT_S_USERS__',
      '1',
      '__MT_S_IP__',
      '192.168.2.62 10.0.0.5 ',
      '__MT_S_OS__',
      'PRETTY_NAME="Ubuntu 24.04.3 LTS"',
      'VERSION_ID="24.04"',
      '__MT_S_KERNEL__',
      'Linux 6.8.0-149-generic',
      ''
    ].join('\n')

    const stats = (probe as any).parseOutput(sample)
    expect(stats).toBeTruthy()
    expect(stats.hostname).toBe('my-server')
    expect(stats.cpuCores).toBe(2)
    expect(stats.memoryPercent).toBe(50)
    expect(stats.swapPercent).toBe(25)
    expect(stats.loadAvg).toEqual([0.01, 0.02, 0.03])
    expect(stats.uptime).toBe('3h 25m')
    expect(stats.diskUsage).toHaveLength(1)
    expect(stats.diskUsage[0]).toMatchObject({ mount: '/', percent: 40 })
    expect(stats.processCount).toBe(277)
    expect(stats.loggedInUsers).toBe(1)
    expect(stats.ipAddresses).toEqual(['192.168.2.62', '10.0.0.5'])
    expect(stats.osName).toBe('Ubuntu 24.04.3 LTS')
    expect(stats.kernelVersion).toBe('Linux 6.8.0-149-generic')
  })

  it('resets CPU/network baselines when the collected host changes', () => {
    const probe = new LinuxHardwareProbe(() => Promise.resolve(''), () => {})
    const hostASample = (rxBytes: number, cpuUser: number) => [
      '__MT_S_CPU__',
      `cpu  ${cpuUser} 0 50 800 0 0 0 0 0`,
      '__MT_S_MEM__',
      'MemTotal: 1000000 kB',
      'MemAvailable: 500000 kB',
      '__MT_S_LOAD__',
      '0.01 0.02 0.03 1/100 12345',
      '__MT_S_NET__',
      '  eth0: 1000 1 0 0 0 0 0 0 2000 1 0 0 0 0 0 0',
      '__MT_S_UP__',
      '12345.67 23456.78',
      '__MT_S_HOST__',
      'host-a',
      '__MT_S_IP__',
      '192.168.2.62',
      ''
    ].join('\n')
    const hostBSample = (rxBytes: number) => [
      '__MT_S_CPU__',
      'cpu  999999 0 50 800 0 0 0 0 0',
      '__MT_S_MEM__',
      'MemTotal: 1000000 kB',
      'MemAvailable: 500000 kB',
      '__MT_S_LOAD__',
      '0.01 0.02 0.03 1/100 12345',
      '__MT_S_NET__',
      `  eth0: ${rxBytes} 1 0 0 0 0 0 0 2000 1 0 0 0 0 0 0`,
      '__MT_S_UP__',
      '12345.67 23456.78',
      '__MT_S_HOST__',
      'host-b',
      '__MT_S_IP__',
      '10.0.0.5',
      ''
    ].join('\n')
    const first = probe as any
    first.parseOutput(hostASample(1000, 100))
    first.parseOutput(hostASample(2000, 150))
    const switched = first.parseOutput(hostBSample(9999999))
    expect(switched.hostname).toBe('host-b')
    expect(switched.cpuUsage).toBe(0)
    expect(switched.networkRx).toBe(0)
  })
})
