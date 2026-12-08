/**
 * Remembering that a main model is down, and checking when it is back.
 *
 * While it is down no chat waits for it: requests go straight to the backup,
 * and one small request at an interval asks the main model itself. That works
 * for any provider, uses DSH's own connection settings, and is true only when
 * the model really answers, not merely when its server has started.
 *
 * @module @natgurlain/dsh-backup-model/health
 */

import type { LlmFailure } from '@deepseek-ai/dsh-llm'
import type { Outage } from './classify.ts'

export interface Down {
  why: Outage
  failure: LlmFailure
}

/** For this long after a check succeeded, a new failure is the same outage and gets no new patience. */
const SAME_OUTAGE_MS = 60_000

export class Health {
  #down: Down | undefined
  #checkedBackAt = -Infinity
  #timer: ReturnType<typeof setTimeout> | undefined
  #disposed = false

  /**
   * @param check - ask the main model; true when it answers again.
   * @param everyMs - time between checks.
   */
  constructor(private readonly check: () => Promise<boolean>, private readonly everyMs: number) {}

  /** Set while the main model is known to be out of reach. */
  get down(): Down | undefined { return this.#down }

  /** Whether the main model still deserves a moment to recover before the backup takes over. */
  get patient(): boolean { return this.#down === undefined && Date.now() - this.#checkedBackAt > SAME_OUTAGE_MS }

  markDown(down: Down): void {
    this.#down = down
    this.#schedule()
  }

  markUp(): void {
    this.#down = undefined
    this.#checkedBackAt = -Infinity
    this.#stop()
  }

  dispose(): void {
    this.#disposed = true
    this.#stop()
  }

  #stop(): void {
    clearTimeout(this.#timer)
    this.#timer = undefined
  }

  #schedule(): void {
    if (this.#timer !== undefined || this.#disposed) return
    this.#timer = setTimeout(() => {
      void this.check().catch(() => false).then((back) => {
        this.#timer = undefined
        if (this.#down === undefined) return
        if (!back) return this.#schedule()
        this.#down = undefined
        this.#checkedBackAt = Date.now()
      })
    }, this.everyMs)
    this.#timer.unref()
  }
}
