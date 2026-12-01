/**
 * Node 22+ stdio adapter.
 *
 *   - `write` / `writeError` sanitise ANSI through the SGR allowlist before
 *     writing. External strings flowing through these methods cannot inject
 *     cursor movement, clipboard hijack, or screen-clear sequences.
 *   - `writeRaw` bypasses sanitisation. Reserve for code that emits ANSI
 *     you control (spinners, progress bars, alternate-screen apps).
 *   - `readKey` / `readLine` are async; they accept an `AbortSignal` and
 *     reject cleanly if it fires.
 *   - `stdin` is a Web `ReadableStream<Uint8Array>` view of `process.stdin`
 *     for streaming consumers.
 *   - `onResize` listens to `process.stdout` 'resize' events; multiple
 *     subscribers share one underlying listener.
 *
 * The adapter does not install signal handlers or restore terminal state by
 * itself — pair it with `SignalController` and `TerminalGuard` from this
 * package.
 */

import * as readline from 'node:readline'
import { Readable } from 'node:stream'
import type { ReadStream, WriteStream } from 'node:tty'
import { type Capabilities, detectCapabilities, sanitize } from '@simtabi/cli-kit-js-ansi'
import type { IOAdapter, KeyEvent, ResizeListener } from './types'

class AbortError extends Error {
  override readonly name = 'AbortError'
  constructor() {
    super('aborted')
  }
}

export interface NodeStdioAdapterOptions {
  /** Override stdout (for tests). */
  readonly stdout?: WriteStream
  /** Override stderr (for tests). */
  readonly stderr?: WriteStream
  /** Override stdin (for tests). */
  readonly stdin?: ReadStream
}

class NodeStdioAdapter implements IOAdapter {
  readonly #stdout: WriteStream
  readonly #stderr: WriteStream
  readonly #stdin: ReadStream
  readonly #resizeListeners = new Set<ResizeListener>()
  #resizeInstalled = false
  #lineReader: readline.Interface | null = null
  #lineReaderClosed = false
  readonly #lineQueue: string[] = []
  readonly #linePending: Array<(line: string) => void> = []

  constructor(opts: NodeStdioAdapterOptions = {}) {
    this.#stdout = opts.stdout ?? process.stdout
    this.#stderr = opts.stderr ?? process.stderr
    this.#stdin = opts.stdin ?? process.stdin
  }

  write(chunk: string): void {
    this.#stdout.write(sanitize(chunk))
  }

  writeError(chunk: string): void {
    this.#stderr.write(sanitize(chunk))
  }

  writeRaw(chunk: string): void {
    this.#stdout.write(chunk)
  }

  clear(): void {
    // CSI 2J = erase entire display; CSI H = home cursor.
    this.#stdout.write('\x1b[2J\x1b[H')
  }

  get columns(): number {
    return this.#stdout.columns ?? 80
  }

  get rows(): number {
    return this.#stdout.rows ?? 24
  }

  get isTTY(): boolean {
    return this.#stdout.isTTY ?? false
  }

  get isPiped(): boolean {
    return !this.isTTY
  }

  get capabilities(): Capabilities {
    return detectCapabilities({
      env: process.env as Record<string, string | undefined>,
      isTTY: this.isTTY,
      platform: process.platform,
    })
  }

  get stdin(): ReadableStream<Uint8Array> {
    return Readable.toWeb(this.#stdin) as ReadableStream<Uint8Array>
  }

  onResize(listener: ResizeListener): () => void {
    this.#resizeListeners.add(listener)
    if (!this.#resizeInstalled) {
      this.#resizeInstalled = true
      this.#stdout.on('resize', () => {
        for (const l of this.#resizeListeners) {
          try {
            l()
          } catch {
            // isolate listener exceptions
          }
        }
      })
    }
    return () => {
      this.#resizeListeners.delete(listener)
    }
  }

  readLine(signal: AbortSignal): Promise<string> {
    this.#ensureLineReader()
    return new Promise<string>((resolve, reject) => {
      if (signal.aborted) {
        reject(new AbortError())
        return
      }
      // Drain a buffered line if one's already arrived.
      const buffered = this.#lineQueue.shift()
      if (buffered !== undefined) {
        resolve(buffered)
        return
      }
      if (this.#lineReaderClosed) {
        // EOF reached and no buffered lines remain — resolve empty.
        resolve('')
        return
      }
      const onAbort = () => {
        const idx = this.#linePending.indexOf(handler)
        if (idx !== -1) this.#linePending.splice(idx, 1)
        reject(new AbortError())
      }
      const handler = (line: string) => {
        signal.removeEventListener('abort', onAbort)
        resolve(line)
      }
      signal.addEventListener('abort', onAbort, { once: true })
      this.#linePending.push(handler)
    })
  }

  /**
   * Lazily create one shared `readline.Interface`. Lines flow through a
   * queue + pending-promise list — every call to `readLine()` either drains
   * a buffered line, parks until the next one, or returns '' on EOF. This
   * fixes the bug where creating a fresh Interface per call dropped already-
   * buffered piped lines.
   */
  #ensureLineReader(): void {
    if (this.#lineReader || this.#lineReaderClosed) return
    this.#lineReader = readline.createInterface({
      input: this.#stdin,
      terminal: false,
      crlfDelay: Number.POSITIVE_INFINITY,
    })
    this.#lineReader.on('line', (line: string) => {
      const next = this.#linePending.shift()
      if (next) next(line)
      else this.#lineQueue.push(line)
    })
    this.#lineReader.once('close', () => {
      this.#lineReaderClosed = true
      // Wake every parked reader with '' to signal EOF.
      const pending = this.#linePending.splice(0, this.#linePending.length)
      for (const p of pending) p('')
    })
  }

  readKey(signal: AbortSignal): Promise<KeyEvent> {
    return new Promise<KeyEvent>((resolve, reject) => {
      if (signal.aborted) {
        reject(new AbortError())
        return
      }
      readline.emitKeypressEvents(this.#stdin)
      const wasRaw = this.#stdin.isRaw ?? false
      const isTTY = this.#stdin.isTTY ?? false
      if (isTTY) this.#stdin.setRawMode(true)
      this.#stdin.resume()

      const cleanup = () => {
        this.#stdin.off('keypress', onKey)
        if (isTTY) {
          try {
            this.#stdin.setRawMode(wasRaw)
          } catch {
            // ignore
          }
        }
        this.#stdin.pause()
      }

      const onAbort = () => {
        cleanup()
        reject(new AbortError())
      }
      const onKey = (_str: string, key: readline.Key | undefined) => {
        cleanup()
        signal.removeEventListener('abort', onAbort)
        resolve({
          name: key?.name ?? '',
          ctrl: key?.ctrl ?? false,
          meta: key?.meta ?? false,
          shift: key?.shift ?? false,
          raw: key?.sequence ?? '',
        })
      }

      signal.addEventListener('abort', onAbort, { once: true })
      this.#stdin.on('keypress', onKey)
    })
  }
}

/** Create a Node stdio adapter bound to `process.stdin/stdout/stderr`. */
export function createNodeStdio(opts: NodeStdioAdapterOptions = {}): IOAdapter {
  return new NodeStdioAdapter(opts)
}
