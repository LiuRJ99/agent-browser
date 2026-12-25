import type { ApprovalDecision, ApprovalPrompt, ApprovalRequest } from '../security/approval.ts'

export type ApprovalRequestResult =
  | { status: 'decision'; decision: ApprovalDecision }
  | { status: 'unavailable' | 'timed-out' | 'timeout-no-panel' | 'timeout-unconfirmed' | 'cancelled' }

interface PendingApproval {
  request: ApprovalRequest
  windowId: number
  resolve: (result: ApprovalRequestResult) => void
  delivered: boolean
  displayed: boolean
  fallback?: ReturnType<typeof setTimeout>
  timer: ReturnType<typeof setTimeout>
}

interface ApprovalCoordinatorCallbacks {
  deliver: (request: ApprovalRequest) => boolean
  notify: (request: ApprovalRequest, windowId: number) => void
  clearNotification: (id: string) => void
  countChanged?: (count: number) => void
  resolved: (id: string, expired?: boolean) => void
}

/** Time allowed for a user to reopen the panel and decide. */
export const APPROVAL_TIMEOUT_MS = 60_000

/** Own pending approvals independently of the side panel's lifetime. */
export class ApprovalCoordinator {
  private readonly pending = new Map<string, PendingApproval>()

  constructor(
    private readonly callbacks: ApprovalCoordinatorCallbacks,
    private readonly timeoutMs = APPROVAL_TIMEOUT_MS,
  ) {}

  request(
    prompt: ApprovalPrompt,
    signal: AbortSignal,
    windowId: number,
    sessionId?: string,
  ): Promise<ApprovalRequestResult> {
    if (signal.aborted) return Promise.resolve({ status: 'cancelled' })
    const request: ApprovalRequest = {
      ...prompt,
      id: crypto.randomUUID(),
      expiresAt: Date.now() + this.timeoutMs,
      ...(sessionId === undefined ? {} : { sessionId }),
    }
    return new Promise((resolve) => {
      const onAbort = (): void => { this.settle(request.id, { status: 'cancelled' }) }
      const resolveWithCleanup = (result: ApprovalRequestResult): void => {
        signal.removeEventListener('abort', onAbort)
        resolve(result)
      }
      const timer = setTimeout(() => this.expire(request.id), this.timeoutMs)
      const entry: PendingApproval = {
        request, windowId, resolve: resolveWithCleanup, timer, delivered: false, displayed: false,
      }
      this.pending.set(request.id, entry)
      this.callbacks.countChanged?.(this.pending.size)
      signal.addEventListener('abort', onAbort, { once: true })
      if (signal.aborted) {
        this.settle(request.id, { status: 'cancelled' })
        return
      }
      entry.delivered = this.callbacks.deliver(request)
      if (!entry.delivered) this.callbacks.notify(request, windowId)
      else entry.fallback = setTimeout(() => this.callbacks.notify(request, windowId), 3000)
    })
  }

  displayed(id: string): void {
    const entry = this.pending.get(id)
    if (!entry) return
    entry.displayed = true
    clearTimeout(entry.fallback)
    this.callbacks.clearNotification(id)
  }

  private expire(id: string): void {
    const entry = this.pending.get(id)
    if (!entry) return
    this.settle(id, { status: entry.displayed ? 'timed-out'
      : entry.delivered ? 'timeout-unconfirmed' : 'timeout-no-panel' })
  }

  respond(id: string, decision: ApprovalDecision): void {
    const deadline = this.pending.get(id)?.request.expiresAt
    if (deadline !== undefined && Date.now() >= deadline) return this.expire(id)
    this.settle(id, { status: 'decision', decision })
  }

  cancelAnonymous(): void {
    for (const { request } of this.pending.values()) {
      if (request.sessionId === undefined) this.settle(request.id, { status: 'cancelled' })
    }
  }

  cancelAll(sessionId?: string): void {
    for (const [id, pending] of [...this.pending.entries()]) {
      if (sessionId === undefined || pending.request.sessionId === sessionId) {
        this.settle(id, { status: 'cancelled' })
      }
    }
  }

  /** Re-send every live request after a panel has installed its listeners. */
  replay(deliver: (request: ApprovalRequest) => boolean): void {
    for (const entry of this.pending.values()) {
      if (deliver(entry.request)) entry.delivered = true
    }
  }

  /** Notify for requests that lost their final visible panel. */
  notifyPending(): void {
    for (const { request, windowId, fallback } of this.pending.values()) {
      clearTimeout(fallback)
      this.callbacks.notify(request, windowId)
    }
  }

  windowId(id: string): number | undefined {
    return this.pending.get(id)?.windowId
  }

  private settle(id: string, result: ApprovalRequestResult): void {
    const pending = this.pending.get(id)
    if (pending === undefined) return
    this.pending.delete(id)
    clearTimeout(pending.timer)
    clearTimeout(pending.fallback)
    this.callbacks.countChanged?.(this.pending.size)
    pending.resolve(result)
    this.callbacks.clearNotification(id)
    if (result.status === 'decision' || result.status === 'cancelled' || result.status === 'unavailable') {
      this.callbacks.resolved(id)
    } else this.callbacks.resolved(id, true)
  }
}
