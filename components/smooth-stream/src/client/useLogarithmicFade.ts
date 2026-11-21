import { useLayoutEffect, useRef, type RefObject } from 'react'
import { FrameCoordinator } from './FrameCoordinator.ts'
import css from './LogarithmicFade.module.css'

export const FADE_DURATION_MS = 240
export const FADE_TAIL_SIZE = 24
export const FADE_MAX_TAIL_SIZE = 160
export const FADE_MIN_OPACITY = 0
const FADE_STEPS = 32
const PREFIX = 'dsh-smooth-stream-log-fade-'
const COLOR_PROPERTY = '--dsh-smooth-stream-fade-color'
// Lightning CSS scopes highlight identifiers as well as class names.
const highlightName = (index: number): string => css[`${PREFIX}${index}`] ?? `${PREFIX}${index}`
const EXCLUDED = 'pre,code,math,.katex,.katex-display,mjx-container,svg,script,style,textarea,input,button,select,[role="button"],[contenteditable],[hidden],[aria-hidden="true"],[aria-live]'
// Attributes that can start or stop an EXCLUDED match mid-stream. `hidden`,
// `aria-hidden`, and `aria-live` affect subtrees; `class`, `role`, and
// `contenteditable` match their own selectors. `style` is deliberately absent:
// every colour write below would otherwise re-enter the fade's own observer.
const EXCLUDED_ATTRIBUTES = ['hidden', 'aria-hidden', 'aria-live', 'role', 'contenteditable', 'class']
// Attributes on <html>/<body> that can move the resolved `currentColor`, i.e.
// an app theme switch that is not delivered through the media query.
const APPEARANCE_ATTRIBUTES = ['class', 'style', 'data-theme', 'data-color-scheme', 'data-appearance']

export function logarithmicOpacity(progress: number): number {
  const p = Number.isFinite(progress) ? Math.max(0, Math.min(1, progress)) : 1
  // Reverse the log easing: preserve translucency early, then settle to ink.
  return FADE_MIN_OPACITY + (1 - FADE_MIN_OPACITY) * (1 - Math.log1p(5 * (1 - p)) / Math.log(6))
}

export function fadeTailSize(speedCps: number): number {
  const speed = Number.isFinite(speedCps) ? Math.max(0, speedCps) : 0
  return Math.min(FADE_MAX_TAIL_SIZE, Math.max(FADE_TAIL_SIZE, Math.ceil(speed * FADE_DURATION_MS / 1000)))
}

interface FadeCharacter {
  start: number
  end: number
  born: number
  range: Range
  bucket: number
}

/** One text node of the fade root with its span in the concatenated source text. */
interface TextNodeEntry {
  node: Text
  start: number
  end: number
  eligible: boolean
}

interface PreservedColor {
  value: string
  priority: string
  /** Reconcile pass that last wanted this element, so stale entries can be pruned. */
  generation: number
}

interface Scheduler {
  highlights: Highlight[]
  clients: Set<LogarithmicFadeController>
  pending: Set<LogarithmicFadeController>
  /** Task handle on the shared frame clock; non-null while work is pending. */
  taskId: string | null
  painting: boolean
  registry: HighlightRegistry
  window: Window
  coordinator: FrameCoordinator
  /** Detaches the document-level appearance watcher when the last client goes. */
  unwatchAppearance: () => void
}

const schedulers = new WeakMap<Document, Scheduler>()
const segmenter = new Intl.Segmenter(undefined, { granularity: 'grapheme' })

/**
 * Resolved root colour, memoised per element and invalidated by the document's
 * appearance signature.
 *
 * `getComputedStyle(root).color` is not a cheap read: it forces a style
 * recalculation of the document, and the controller re-armed it on EVERY commit
 * (the deactivate path restores the inline variable, so the next commit resolves
 * it again). On a 300-turn conversation that is a full-document recalc several
 * times a second - 12.8% of the streaming frame in the 1200-row CPU profile,
 * plus the style/layout work it forces downstream. The document's appearance
 * attributes are the only thing that can change the answer, so they are the key.
 */
const rootColorCache = new WeakMap<HTMLElement, { signature: string; color: string }>()

function appearanceSignature(root: HTMLElement): string {
  const html = root.ownerDocument.documentElement
  return `${html.className}|${html.getAttribute('data-theme') ?? ''}|${html.getAttribute('data-color-scheme') ?? ''}|${html.getAttribute('data-appearance') ?? ''}`
}

function rootColorOf(win: Window, root: HTMLElement): string {
  const signature = appearanceSignature(root)
  const cached = rootColorCache.get(root)
  if (cached !== undefined && cached.signature === signature) return cached.color
  const color = win.getComputedStyle(root).color || 'currentColor'
  rootColorCache.set(root, { signature, color })
  return color
}

/**
 * Hot-path counters for the streaming benchmark. Increments only — this is the
 * evidence that the per-frame pass count collapsed, not a control input.
 */
export const fadeHotPathStats = {
  /** Observer batches that reached reconcile(). */
  reconcileCalls: 0,
  /** Reconciles that did real work (the rest are dirty-check no-ops). */
  reconcilePasses: 0,
  /** Full text-node table rebuilds (structural DOM change). */
  nodeScans: 0,
  /** Forced style resolutions for newly faded elements. */
  styleReads: 0,
}

export function resetFadeHotPathStats(): void {
  fadeHotPathStats.reconcileCalls = 0
  fadeHotPathStats.reconcilePasses = 0
  fadeHotPathStats.nodeScans = 0
  fadeHotPathStats.styleReads = 0
}

function stopIfIdle(scheduler: Scheduler): void {
  // Keep the current seat until its callback returns: replacing it during the
  // coordinator's live Map iteration would run the replacement in this frame too.
  if (scheduler.painting || scheduler.pending.size !== 0 || scheduler.taskId === null) return
  const taskId = scheduler.taskId
  scheduler.taskId = null
  scheduler.coordinator.unregisterTask(taskId)
}

function schedule(scheduler: Scheduler): void {
  if (scheduler.taskId !== null || scheduler.pending.size === 0) return
  // One fade task per document on the shared clock, so the fade's bucket
  // bookkeeping shares the reveal/follow frame instead of racing it.
  scheduler.taskId = scheduler.coordinator.registerTask({
    onSimulate: (_dtMs, now) => {
      scheduler.painting = true
      try {
        // Reentrant paints may add/remove clients. New clients wait until the
        // next frame, and clients removed earlier in this pass must not paint.
        for (const client of [...scheduler.pending]) {
          if (scheduler.pending.has(client) && !client.paint(now)) scheduler.pending.delete(client)
        }
      } finally {
        scheduler.painting = false
        // Returning false only disarms the clock; it does not unregister a task.
        stopIfIdle(scheduler)
      }
      return scheduler.pending.size !== 0
    },
  })
}

/**
 * Whether an attribute record actually moved the attribute's value. jsdom (and
 * some engines) report a write even when the serialized value is unchanged, and
 * this controller writes the scope class on every enable/disable transition —
 * counting a no-op record as a DOM change would re-enter the observer forever.
 * Requires `attributeOldValue` on the observing call.
 * @param record - attribute mutation record from either observer.
 * @returns true only when the value differs from the recorded old value.
 */
function attributeChanged(record: MutationRecord): boolean {
  const attribute = record.attributeName
  if (attribute === null) return true
  return record.oldValue !== (record.target as Element).getAttribute(attribute)
}

/**
 * One appearance watcher per document. A theme switch arrives either as an OS
 * media-query flip (the app's default `preference: system`) or as an attribute
 * write on <html>/<body>, so both are observed; the fade only ever writes
 * custom properties on its own root, never on those elements, so this watcher
 * cannot observe the controller's own output.
 * @param scheduler - document-scoped registry notified when the look changes.
 * @returns teardown for the last client's dispose.
 */
function watchAppearance(scheduler: Scheduler): () => void {
  // The scheduler already resolved the root's realm; re-state it so the DOM
  // constructors resolve off that window rather than the ambient global.
  const win = scheduler.window as Window & typeof globalThis
  const doc = win.document
  const invalidate = (): void => {
    for (const client of scheduler.clients) client.invalidateColors()
  }
  const observer = new win.MutationObserver((records) => {
    if (records.some(attributeChanged)) invalidate()
  })
  const watched = doc.body === null ? [doc.documentElement] : [doc.documentElement, doc.body]
  for (const element of watched) {
    observer.observe(element, {
      attributes: true,
      attributeFilter: APPEARANCE_ATTRIBUTES,
      attributeOldValue: true,
    })
  }
  const query = typeof win.matchMedia === 'function'
    ? win.matchMedia('(prefers-color-scheme: dark)')
    : null
  if (query !== null) query.addEventListener('change', invalidate)
  return () => {
    observer.disconnect()
    query?.removeEventListener('change', invalidate)
  }
}

function schedulerFor(root: HTMLElement): Scheduler | null {
  const doc = root.ownerDocument
  const win = doc.defaultView
  if (win === null) return null
  // Use the root's realm, including when a renderer lives in another document.
  const realm = win as Window & typeof globalThis
  if (typeof realm.Highlight !== 'function' || !realm.CSS?.highlights
    || !realm.CSS.supports('color', 'color-mix(in srgb, currentColor 15%, transparent)')) return null
  let scheduler = schedulers.get(doc)
  if (scheduler === undefined) {
    const highlights = Array.from({ length: FADE_STEPS }, () => new realm.Highlight())
    for (const [index, highlight] of highlights.entries()) realm.CSS.highlights.set(highlightName(index), highlight)
    scheduler = {
      highlights,
      clients: new Set(),
      pending: new Set(),
      taskId: null,
      painting: false,
      registry: realm.CSS.highlights,
      window: win,
      coordinator: FrameCoordinator.forDocument(doc),
      unwatchAppearance: () => {},
    }
    scheduler.unwatchAppearance = watchAppearance(scheduler)
    schedulers.set(doc, scheduler)
  }
  return scheduler
}

/**
 * Owns ranges only: React retains ownership of every element and Text node.
 *
 * The controller used to re-derive its whole view of the subtree (textContent,
 * prefix walk, full TreeWalker, an O(tail x #nodes) filter) on *every* commit
 * AND on every observer batch for that same commit. It now keeps an
 * incremental text-node table, reconciles at most once per observed DOM
 * change, and preserves the per-element colour memo across passes.
 */
export class LogarithmicFadeController {
  private previous = ''
  private characters: FadeCharacter[] = []
  private colors = new Map<HTMLElement, PreservedColor>()
  private enabled = false
  private active = false
  private speedCps = 100
  private pausedAt: number | null = null
  private disposed = false
  private readonly observer: MutationObserver
  /** Text nodes of the root with their source offsets; survives data-only edits. */
  private nodes: TextNodeEntry[] = []
  /** Ineligible nodes in nodes[0..index): a span is fadeable when its bounds match. */
  private ineligiblePrefix: number[] = [0]
  /** Inherited exclusion is recomputed on structural changes, including moved subtrees. */
  private excludedElements = new WeakMap<Element, { parent: Element | null, excluded: boolean }>()
  /** Own tag/attribute match per element; dropped when an exclusion attribute moves. */
  private ownExcluded = new WeakMap<Element, boolean>()
  /** Bumped by every observed mutation; reconcile() no-ops while it does not move. */
  private domRevision = 0
  /** Bumped only by structural (childList) mutations; the node table is rebuilt then. */
  private structureRevision = 0
  private scannedStructureRevision = -1
  private reconciledRevision = -1
  private reconciledEnabled = false
  private reconciledActive = false
  private reconciledPaused = false
  private reconciledTailSize = 0
  private colorGeneration = 0

  private constructor(private readonly root: HTMLElement, private readonly scheduler: Scheduler) {
    scheduler.clients.add(this)
    const win = root.ownerDocument.defaultView as Window & typeof globalThis
    // The observer is the single invalidation source. It watches structure,
    // text and only the exclusion-relevant attributes; every colour write below
    // is a `style` property, which stays unobserved, so it cannot re-enter.
    this.observer = new win.MutationObserver((records) => { this.onDomMutation(records) })
    this.observer.observe(root, {
      subtree: true,
      childList: true,
      characterData: true,
      attributes: true,
      attributeFilter: EXCLUDED_ATTRIBUTES,
      attributeOldValue: true,
    })
  }

  static create(root: HTMLElement): LogarithmicFadeController | null {
    const scheduler = schedulerFor(root)
    return scheduler === null ? null : new LogarithmicFadeController(root, scheduler)
  }

  update(enabled: boolean, active: boolean, speedCps = 100, paused = false): void {
    const now = this.scheduler.window.performance.now()
    if (paused && this.pausedAt === null) this.pausedAt = now
    if (!paused && this.pausedAt !== null) {
      const pauseDuration = now - this.pausedAt
      for (const character of this.characters) character.born += pauseDuration
      this.pausedAt = null
    }
    this.enabled = enabled
    this.active = active
    this.speedCps = speedCps
    this.reconcile()
  }

  /** Invalidate and reconcile from one observer batch (one batch per commit). */
  private onDomMutation(records: MutationRecord[]): void {
    let changed = false
    let exclusionAttributesMoved = false
    for (const record of records) {
      if (record.type === 'childList') {
        this.structureRevision += 1
        changed = true
        continue
      }
      if (record.type === 'characterData') {
        changed = true
        continue
      }
      // Only EXCLUDED_ATTRIBUTES reach this branch, and only value changes
      // count: this controller writes its own scope class below, which must not
      // be mistaken for a DOM change (it re-renders the same token list).
      if (!attributeChanged(record)) continue
      exclusionAttributesMoved = true
      changed = true
    }
    // A batch made only of this controller's own no-op writes is not a DOM
    // change. Reconciling on it would re-add the scope class, whose record is
    // another such batch, and the observer would re-enter itself forever.
    if (!changed) return
    if (exclusionAttributesMoved) {
      // `hidden`/`aria-hidden`/`class` on an ancestor decides the eligibility of
      // every descendant Text node, so the whole memo is stale — not just the
      // mutation target — and the next pass has to re-derive the table.
      this.excludedElements = new WeakMap()
      this.ownExcluded = new WeakMap()
      this.structureRevision += 1
    }
    this.domRevision += 1
    this.reconcile()
  }

  /**
   * Whether this element matches a SKIP rule itself or inherits one from an
   * ancestor — the memoised form of `element.closest(EXCLUDED) !== null`.
   * Memoised per element and revalidated through the parent chain, so a node
   * that moves into `code` — or whose ancestor does — is re-decided without
   * paying the selector walk once per Text node per pass.
   * @param element - element owning the Text node being classified.
   * @returns true when text under this element must stay out of the fade.
   */
  private elementExcluded(element: Element): boolean {
    const cached = this.excludedElements.get(element)
    if (cached !== undefined && cached.parent === element.parentElement) return cached.excluded
    const parent = element.parentElement
    const inherited = parent === null ? false : this.elementExcluded(parent)
    let own = this.ownExcluded.get(element)
    if (own === undefined) {
      own = element.matches(EXCLUDED)
      this.ownExcluded.set(element, own)
    }
    const excluded = inherited || own
    this.excludedElements.set(element, { parent, excluded })
    return excluded
  }

  /** Rebuild the text-node table after a structural change. */
  private scanNodes(): void {
    // A moved subtree keeps its descendants' parents, so their cached memo
    // entries still validate while their inherited exclusion has changed —
    // text dragged into `code` would keep fading. Structural change is the only
    // way a subtree moves, so the memo is dropped here.
    this.excludedElements = new WeakMap()
    const nodes: TextNodeEntry[] = []
    const walker = this.root.ownerDocument.createTreeWalker(this.root, NodeFilter.SHOW_TEXT)
    for (let node = walker.nextNode(); node !== null; node = walker.nextNode()) {
      const text = node as Text
      const parent = text.parentElement
      // Derived through the parent element, never cached on Text identity: a
      // node that was moved keeps its identity, so a Text-keyed memo would keep
      // answering for the tree it used to live in.
      const eligible = parent !== null && !this.elementExcluded(parent)
      nodes.push({ node: text, start: 0, end: 0, eligible })
    }
    this.nodes = nodes
    this.scannedStructureRevision = this.structureRevision
    fadeHotPathStats.nodeScans += 1
  }

  /**
   * Re-derive the source text, the per-node spans and the eligibility prefix
   * sums from the cached table. No DOM read, no selector match, no allocation
   * beyond the string itself.
   */
  private readText(): string {
    if (this.scannedStructureRevision !== this.structureRevision) this.scanNodes()
    // The commit-driven pass runs before the observer microtask for the same
    // commit, so a replaced subtree can still be in the table. Its text nodes
    // may retain detached parents, so check membership in the root itself.
    for (const entry of this.nodes) {
      if (this.root.contains(entry.node)) continue
      this.scanNodes()
      break
    }
    const nodes = this.nodes
    const prefix = this.ineligiblePrefix
    if (prefix.length < nodes.length + 1) prefix.length = nodes.length + 1
    prefix[0] = 0
    let text = ''
    let offset = 0
    for (let index = 0; index < nodes.length; index += 1) {
      const entry = nodes[index]!
      const data = entry.node.data
      entry.start = offset
      offset += data.length
      entry.end = offset
      text += data
      prefix[index + 1] = prefix[index]! + (entry.eligible ? 0 : 1)
    }
    prefix.length = nodes.length + 1
    this.ineligiblePrefix = prefix
    return text
  }

  /** First cached node whose span ends after `offset` (binary search). */
  private firstNodeEndingAfter(offset: number): number {
    const nodes = this.nodes
    let low = 0
    let high = nodes.length
    while (low < high) {
      const mid = (low + high) >> 1
      if (nodes[mid]!.end > offset) high = mid
      else low = mid + 1
    }
    return low
  }

  /** Last cached node whose span starts before `offset` (binary search). */
  private lastNodeStartingBefore(offset: number): number {
    const nodes = this.nodes
    let low = -1
    let high = nodes.length - 1
    while (low < high) {
      const mid = (low + high + 1) >> 1
      if (nodes[mid]!.start < offset) low = mid
      else high = mid - 1
    }
    return low
  }

  private clearRanges(): void {
    for (const character of this.characters) {
      this.scheduler.highlights[character.bucket]?.delete(character.range)
    }
    this.characters = []
  }

  private restoreColor(element: HTMLElement, preserved: PreservedColor): void {
    if (preserved.value === '') element.style.removeProperty(COLOR_PROPERTY)
    else element.style.setProperty(COLOR_PROPERTY, preserved.value, preserved.priority)
  }

  private rootColorSet = false
  private originalRootColor: PreservedColor | undefined

  private ensureRootColor(): void {
    if (this.rootColorSet) return
    const win = this.scheduler.window
    const color = rootColorOf(win, this.root)
    this.originalRootColor = {
      value: this.root.style.getPropertyValue(COLOR_PROPERTY),
      priority: this.root.style.getPropertyPriority(COLOR_PROPERTY),
      generation: this.colorGeneration,
    }
    this.root.style.setProperty(COLOR_PROPERTY, color)
    this.rootColorSet = true
  }

  private restoreColors(): void {
    if (this.rootColorSet) {
      if (this.originalRootColor) this.restoreColor(this.root, this.originalRootColor)
      this.originalRootColor = undefined
      this.rootColorSet = false
    }
    for (const [element, preserved] of this.colors) this.restoreColor(element, preserved)
    this.colors.clear()
  }

  /**
   * The document's appearance moved (theme switch, restyle): the captured ink
   * colour is stale, so drop it and let the next pass read the new one. Costs
   * nothing while no colour is captured, which is the common case — the read
   * still happens only when text is actually fading.
   */
  invalidateColors(): void {
    if (this.disposed || (!this.rootColorSet && this.colors.size === 0)) return
    this.restoreColors()
    // Force the next reconcile past its dirty check; it re-reads the colour and
    // re-cuts the live tail, so the characters already fading recolour in place
    // instead of finishing in the previous theme's ink.
    this.domRevision += 1
    this.reconcile()
  }


  /**
   * Refresh the fade ranges. Two triggers used to run this 2-3x per frame with
   * no dirty check: the commit-driven `update()` and the observer batch for the
   * very same DOM write. Both converge here, and the pass is skipped unless the
   * DOM revision, the gate, the fade window or the pause state actually moved.
   */
  private reconcile(): void {
    if (this.disposed) return
    fadeHotPathStats.reconcileCalls += 1
    const tailSize = fadeTailSize(this.speedCps)
    const paused = this.pausedAt !== null
    const domChanged = this.domRevision !== this.reconciledRevision
    // The window only matters while characters are still fading: an idle
    // controller has nothing to re-cut, and the next append reconciles anyway.
    const paramsChanged = this.enabled !== this.reconciledEnabled
      || this.active !== this.reconciledActive
      || paused !== this.reconciledPaused
      || (tailSize !== this.reconciledTailSize && this.characters.length > 0)
    if (!domChanged && !paramsChanged) return
    fadeHotPathStats.reconcilePasses += 1
    this.reconciledRevision = this.domRevision
    this.reconciledEnabled = this.enabled
    this.reconciledActive = this.active
    this.reconciledPaused = paused
    this.reconciledTailSize = tailSize

    const text = this.readText()
    const previous = this.previous
    this.previous = text
    const old = this.characters
    if (!this.enabled) {
      this.clearRanges()
      this.root.classList.remove(css.scope!)
      this.restoreColors()
      this.scheduler.pending.delete(this)
      this.stopIfIdle()
      return
    }
    // Rebuilt from the retained spans below; a range still fading in is moved
    // and re-used instead of being released and allocated again every pass.
    this.characters = []
    this.root.classList.add(css.scope!)
    this.ensureRootColor()
    const now = this.pausedAt ?? this.scheduler.window.performance.now()
    const appended = text.startsWith(previous)
    let prefix = appended ? previous.length : 0
    if (!appended) {
      while (prefix < previous.length && prefix < text.length && previous[prefix] === text[prefix]) prefix += 1
    }
    const nodes = this.nodes
    const ineligible = this.ineligiblePrefix
    // Keep existing characters alive when the engine resets its speed during
    // completion. A shrinking window must not abruptly darken the old tail.
    const oldestLiveStart = old.reduce((start, character) => (
      now - character.born < FADE_DURATION_MS && character.end <= prefix
        ? Math.min(start, character.start)
        : start
    ), Infinity)
    const retainedBySpan = new Map<string, FadeCharacter>()
    const retainedByEnd = new Map<number, FadeCharacter[]>()
    for (const character of old) {
      retainedBySpan.set(`${String(character.start)}:${String(character.end)}`, character)
      const sameEnd = retainedByEnd.get(character.end)
      if (sameEnd === undefined) retainedByEnd.set(character.end, [character])
      else sameEnd.push(character)
    }
    this.colorGeneration += 1

    // Windowed segmentation: fade only affects the active tail. Windowing to the
    // safe boundary keeps Intl.Segmenter at O(1) constant time (<0.1ms) even for
    // long texts with tens of thousands of characters.
    const windowStart = Math.max(
      0,
      Math.min(
        text.length - FADE_MAX_TAIL_SIZE * 2,
        oldestLiveStart < Infinity ? oldestLiveStart : text.length,
      ),
    )
    const tailText = windowStart > 0 ? text.slice(windowStart) : text
    const segments = segmenter.segment(tailText)

    let end = text.length
    for (let count = 0; count < FADE_MAX_TAIL_SIZE && end > 0 && (count < tailSize || end > oldestLiveStart); count += 1) {
      const localEnd = end - windowStart
      if (localEnd <= 0) break
      const segment = segments.containing(localEnd - 1)
      if (segment === undefined) break
      const start = segment.index + windowStart
      const span = `${String(start)}:${String(end)}`
      const retained = end <= prefix
        ? retainedBySpan.get(span)
        : undefined
      // A re-render can shift a character without changing it: text moved around
      // it, so its span no longer matches even though it is the same character.
      // Re-using its birth time keeps the tail from flashing — dropped to solid,
      // then re-born from transparent — on every such pass; only a genuinely
      // different character counts as new. The donor also lends its live Range,
      // so a shifted tail still avoids a per-pass allocation.
      const donor = retained ?? (end <= previous.length
        ? (retainedByEnd.get(end) ?? []).find(candidate => (
            previous.slice(candidate.start, candidate.end) === text.slice(start, end)
          ))
        : undefined)
      const born = donor?.born ?? (this.active && appended && start >= previous.length ? now : null)
      if (born !== null && now - born < FADE_DURATION_MS && segment.segment.trim() !== '') {
        // One binary-searched node span replaces the former O(tail x #nodes)
        // filter; the prefix sums answer "is every part eligible" in O(1).
        const first = this.firstNodeEndingAfter(start)
        const last = this.lastNodeStartingBefore(end)
        if (last >= first && first < nodes.length && nodes[last]!.end > start
          && ineligible[last + 1] === ineligible[first]) {
          const firstPart = nodes[first]!
          const lastPart = nodes[last]!
          const startOffset = start - firstPart.start
          const endOffset = end - lastPart.start
          const range = donor?.range ?? this.root.ownerDocument.createRange()
          // DOM edits may move live range boundaries even when their text is unchanged.
          if (range.startContainer !== firstPart.node || range.startOffset !== startOffset) {
            range.setStart(firstPart.node, startOffset)
          }
          if (range.endContainer !== lastPart.node || range.endOffset !== endOffset) {
            range.setEnd(lastPart.node, endOffset)
          }
          if (donor !== undefined && donor.start === start && donor.end === end) {
            // Same span: keep the live character (and its paint bucket) rather
            // than replacing it, so the registry is never touched this pass.
            retainedBySpan.delete(span)
            this.characters.push(donor)
          } else {
            this.characters.push({ start, end, born, range, bucket: -1 })
            if (donor !== undefined) {
              // Re-adopting the donor's range under a new span: retire the old
              // span so the sweep below leaves this range in the registry, and
              // drop its old bucket entry — paint re-adds it under the new one.
              retainedBySpan.delete(`${String(donor.start)}:${String(donor.end)}`)
              this.scheduler.highlights[donor.bucket]?.delete(donor.range)
            }
          }
        }
      }
      end = start
    }
    // Spans the rebuild did not re-adopt are genuinely finished: release them.
    for (const character of retainedBySpan.values()) {
      this.scheduler.highlights[character.bucket]?.delete(character.range)
    }
    if (this.paint(now)) {
      if (this.pausedAt === null) {
        this.scheduler.pending.add(this)
        schedule(this.scheduler)
      } else {
        this.scheduler.pending.delete(this)
        this.stopIfIdle()
      }
    } else {
      this.scheduler.pending.delete(this)
      this.stopIfIdle()
    }
  }

  paint(now: number): boolean {
    this.characters = this.characters.filter((character) => {
      const progress = (now - character.born) / FADE_DURATION_MS
      if (progress >= 1 || !this.root.isConnected || !this.root.contains(character.range.startContainer)) {
        this.scheduler.highlights[character.bucket]?.delete(character.range)
        return false
      }
      const bucket = Math.min(FADE_STEPS - 1, Math.round((logarithmicOpacity(progress) - FADE_MIN_OPACITY) / (1 - FADE_MIN_OPACITY) * (FADE_STEPS - 1)))
      if (bucket !== character.bucket) {
        this.scheduler.highlights[character.bucket]?.delete(character.range)
        this.scheduler.highlights[bucket]!.add(character.range)
        character.bucket = bucket
      }
      return true
    })
    if (this.characters.length === 0) this.restoreColors()
    return this.characters.length > 0
  }

  private stopIfIdle(): void {
    stopIfIdle(this.scheduler)
  }

  dispose(): void {
    if (this.disposed) return
    this.disposed = true
    this.observer.disconnect()
    this.clearRanges()
    this.restoreColors()
    this.nodes = []
    this.scannedStructureRevision = -1
    this.root.classList.remove(css.scope!)
    this.scheduler.pending.delete(this)
    this.scheduler.clients.delete(this)
    this.stopIfIdle()
    if (this.scheduler.clients.size === 0) {
      for (const [index, highlight] of this.scheduler.highlights.entries()) {
        const name = highlightName(index)
        if (this.scheduler.registry.get(name) === highlight) this.scheduler.registry.delete(name)
      }
      // "Fade off" must cost nothing: no observer, no frame seat, no media
      // listener left behind for a document that no longer fades.
      this.scheduler.unwatchAppearance()
      schedulers.delete(this.root.ownerDocument)
    }
  }
}

/** active admits new characters; enabled=false also cancels completion linger. */
export function useLogarithmicFade(
  rootRef: RefObject<HTMLElement | null>,
  enabled: boolean,
  active: boolean,
  speedCpsRef?: { current: number },
  paused = false,
): void {
  const controller = useRef<LogarithmicFadeController | null>(null)
  const committed = useRef(false)
  useLayoutEffect(() => {
    return () => {
      controller.current?.dispose()
      controller.current = null
    }
  }, [rootRef])
  // Deliberately commit-driven, including Markdown updates with unchanged
  // source: React may swap text nodes for identical text, and the controller's
  // observer cannot report that before the commit's layout effects. The
  // controller itself drops the redundant half of those passes now.
  useLayoutEffect(() => {
    const root = rootRef.current
    if (!enabled) {
      // "Fade off" must cost nothing: no observer, no reconcile, no rAF seat,
      // no leftover scope class or colour property.
      if (controller.current !== null) {
        controller.current.dispose()
        controller.current = null
      }
      committed.current = true
      return
    }
    // Settled history allocates neither observers nor highlight buckets.
    if (controller.current === null && root !== null && active) {
      controller.current = LogarithmicFadeController.create(root)
      // Enabling midway through a message must not replay readable text.
      if (committed.current) controller.current?.update(false, false)
    }
    controller.current?.update(enabled, active, speedCpsRef?.current, paused)
    committed.current = true
  })
}
