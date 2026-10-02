const MESSAGE_PUSH_DURATION_MS = 260
const MESSAGE_ENTER_DURATION_MS = 220
const MESSAGE_PUSH_MAX_PX = 180
const MESSAGE_GAP_PX = 16
const MESSAGE_EASING = 'cubic-bezier(0.22, 1, 0.36, 1)'

interface FlowState {
  readonly flow: HTMLElement
  readonly scrollport: HTMLElement
  scrollTop: number
  height: number
  animation: Animation | undefined
}

function scrollportOf(flow: HTMLElement): HTMLElement {
  return flow.closest<HTMLElement>('[data-conversation-scroll]') ?? flow.parentElement ?? flow
}

function reducedMotion(): boolean {
  return typeof matchMedia === 'function' && matchMedia('(prefers-reduced-motion: reduce)').matches
}

/** Distance required to visually reverse the host's instant bottom jump. */
export function computeMessagePushDistance(previousTop: number, currentTop: number, rowHeight: number): number {
  const scrollDelta = Math.max(0, currentTop - previousTop)
  const rowCap = Math.max(0, rowHeight + MESSAGE_GAP_PX)
  return Math.min(scrollDelta, rowCap, MESSAGE_PUSH_MAX_PX)
}

function animatedTranslateY(element: HTMLElement): number {
  const transform = getComputedStyle(element).transform
  if (transform === 'none' || transform === '') return 0
  const matrix3d = /^matrix3d\((.+)\)$/.exec(transform)
  if (matrix3d) return Number.parseFloat(matrix3d[1]?.split(',')[13] ?? '0') || 0
  const matrix = /^matrix\((.+)\)$/.exec(transform)
  if (matrix) return Number.parseFloat(matrix[1]?.split(',')[5] ?? '0') || 0
  return 0
}

function animateUserInsertion(row: HTMLElement, state: FlowState): void {
  const currentTop = state.scrollport.scrollTop
  const rowHeight = row.getBoundingClientRect().height
  const push = computeMessagePushDistance(state.scrollTop, currentTop, rowHeight)
  state.scrollTop = currentTop
  state.height = state.flow.getBoundingClientRect().height

  if (reducedMotion() || typeof state.flow.animate !== 'function') return

  const carried = animatedTranslateY(state.flow)
  state.animation?.cancel()
  if (push > 0.5 || carried > 0.5) {
    const animation = state.flow.animate([
      { transform: `translate3d(0, ${Math.max(0, carried + push)}px, 0)` },
      { transform: 'translate3d(0, 0, 0)' },
    ], { duration: MESSAGE_PUSH_DURATION_MS, easing: MESSAGE_EASING })
    state.animation = animation
    animation.addEventListener('finish', () => {
      if (state.animation === animation) state.animation = undefined
    }, { once: true })
  }

  const bubbleRoot = row.firstElementChild
  if (bubbleRoot instanceof HTMLElement && typeof bubbleRoot.animate === 'function') {
    bubbleRoot.animate([
      { opacity: 0, transform: 'translate3d(0, 12px, 0) scale(0.985)' },
      { opacity: 1, transform: 'translate3d(0, 0, 0) scale(1)' },
    ], { duration: MESSAGE_ENTER_DURATION_MS, easing: MESSAGE_EASING })
  }
}

function userRowsAdded(record: MutationRecord): HTMLElement[] {
  const rows: HTMLElement[] = []
  for (const node of record.addedNodes) {
    if (!(node instanceof HTMLElement)) continue
    if (node.matches('[data-chat-flow-kind="user"]')) rows.push(node)
    rows.push(...node.querySelectorAll<HTMLElement>('[data-chat-flow-kind="user"]'))
  }
  return rows
}

/** Smooth durable user-message insertion without changing host scroll ownership. */
export function installSmoothMessageSend(): () => void {
  if (typeof document === 'undefined') return () => {}

  const states = new WeakMap<HTMLElement, FlowState>()
  const flows = new Set<HTMLElement>()
  const resize = typeof ResizeObserver === 'undefined'
    ? undefined
    : new ResizeObserver((entries) => {
      for (const entry of entries) {
        if (!(entry.target instanceof HTMLElement)) continue
        const state = states.get(entry.target)
        if (!state) continue
        state.height = entry.target.getBoundingClientRect().height
        state.scrollTop = state.scrollport.scrollTop
      }
    })

  const attach = (flow: HTMLElement): FlowState => {
    const prior = states.get(flow)
    if (prior) return prior
    const scrollport = scrollportOf(flow)
    const state: FlowState = {
      flow,
      scrollport,
      scrollTop: scrollport.scrollTop,
      height: flow.getBoundingClientRect().height,
      animation: undefined,
    }
    states.set(flow, state)
    flows.add(flow)
    resize?.observe(flow)
    return state
  }

  /** Drop one flow's strong reference once its subtree has left the document. */
  const forgetFlow = (flow: HTMLElement): void => {
    states.get(flow)?.animation?.cancel()
    states.delete(flow)
    resize?.unobserve(flow)
    flows.delete(flow)
  }

  for (const flow of document.querySelectorAll<HTMLElement>('[data-chat-flow]')) attach(flow)

  const onScroll = (event: Event): void => {
    if (!(event.target instanceof HTMLElement)) return
    // A conversation switch detaches its flow subtree; without this prune the
    // set kept every transcript this page had ever shown alive, and every
    // captured scroll event walked all of them.
    for (const flow of flows) {
      if (!flow.isConnected) {
        forgetFlow(flow)
        continue
      }
      const state = states.get(flow)
      if (state?.scrollport === event.target) state.scrollTop = event.target.scrollTop
    }
  }
  document.addEventListener('scroll', onScroll, true)

  const mutations = new MutationObserver((records) => {
    const insertions = new Map<HTMLElement, HTMLElement>()
    const newFlows = new Set<HTMLElement>()
    for (const record of records) {
      for (const node of record.removedNodes) {
        if (!(node instanceof HTMLElement)) continue
        // Still connected means the task re-parented it — not a removal.
        if (node.matches('[data-chat-flow]') && !node.isConnected) forgetFlow(node)
        for (const flow of node.querySelectorAll<HTMLElement>('[data-chat-flow]')) {
          if (!flow.isConnected) forgetFlow(flow)
        }
      }
      for (const node of record.addedNodes) {
        if (!(node instanceof HTMLElement)) continue
        if (node.matches('[data-chat-flow]')) newFlows.add(node)
        for (const flow of node.querySelectorAll<HTMLElement>('[data-chat-flow]')) newFlows.add(flow)
      }
      for (const row of userRowsAdded(record)) {
        const flow = row.parentElement?.closest<HTMLElement>('[data-chat-flow]')
        if (flow && states.has(flow)) insertions.set(flow, row)
      }
    }
    for (const [flow, row] of insertions) {
      const state = states.get(flow)
      if (state) animateUserInsertion(row, state)
    }
    for (const flow of newFlows) attach(flow)
  })
  mutations.observe(document.documentElement, { childList: true, subtree: true })

  return () => {
    mutations.disconnect()
    resize?.disconnect()
    document.removeEventListener('scroll', onScroll, true)
    for (const flow of flows) states.get(flow)?.animation?.cancel()
    flows.clear()
  }
}
