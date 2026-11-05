import { installSmoothMessageSend } from '../components/smooth-stream/src/client/smoothMessageSend.ts'

const flow = document.querySelector<HTMLElement>('[data-chat-flow]')!
const port = document.querySelector<HTMLElement>('[data-conversation-scroll]')!
const input = document.querySelector<HTMLTextAreaElement>('[data-composer-input]')!
const suppliedMessage = new URLSearchParams(location.search).get('message')
if (suppliedMessage !== null) input.value = suppliedMessage

function addUser(text: string, kind: 'echo' | 'user'): HTMLElement {
  const row = document.createElement('div')
  row.className = 'row user'
  if (kind === 'echo') row.setAttribute('data-submission-echo', '')
  else row.setAttribute('data-chat-flow-kind', 'user')
  const seat = document.createElement('div')
  seat.setAttribute('data-slot', 'conversation.chat.node')
  const userRow = document.createElement('div')
  userRow.className = 'host_userRow'
  const stack = document.createElement('div')
  stack.className = 'host_userStack'
  const bubble = document.createElement('div')
  bubble.className = 'host_bubble'
  bubble.textContent = text
  stack.appendChild(bubble)
  const actions = document.createElement('div')
  actions.className = 'actions'
  actions.textContent = '复制 · 编辑'
  userRow.append(stack, actions)
  seat.appendChild(userRow)
  row.appendChild(seat)
  flow.appendChild(row)
  return row
}

function addAssistant(text: string): HTMLElement {
  const row = document.createElement('div')
  row.className = 'row assistant'
  row.setAttribute('data-chat-flow-kind', 'assistant-step')
  const bubble = document.createElement('div')
  bubble.className = 'bubble'
  bubble.textContent = text
  row.appendChild(bubble)
  flow.appendChild(row)
  return row
}

const historyCount = Math.min(400, Number(new URLSearchParams(location.search).get('history') ?? 0))
for (let index = 0; index < historyCount; index += 1) {
  addUser(`历史消息 ${index + 1}`, 'user')
  addAssistant(`这是一段已有的对话内容，用来模拟较长的 DSH 聊天记录。${index + 1}`)
}
if (!new URLSearchParams(location.search).has('empty')) {
  addUser('你好', 'user')
  addAssistant('你好，我在。有什么需要我帮忙的？')
} else document.body.classList.add('empty-chat')
port.scrollTop = port.scrollHeight
const dispose = installSmoothMessageSend()

const samples: Array<{ t: number; count: number; kind: 'echo' | 'user' | null; top: number | null; width: number | null; stackWidth: number | null; flowTop: number; composerTop: number | null; scrollTop: number; color: string | null; animations: number; fixedGhosts: number }> = []
function sample(): void {
  const rows = flow.querySelectorAll<HTMLElement>('.row.user')
  const last = rows.item(rows.length - 1)
  const bubble = last?.querySelector<HTMLElement>('.host_bubble')
  const ghost = document.querySelector<HTMLElement>('[data-smooth-funnel-visual]')
  const painted = ghost ?? bubble
  // The capsule clip animates every edge now, so read the left inset out of the
  // whole `inset(...)` body instead of expecting a single-sided clip.
  const clipBody = ghost === null ? ''
    : (getComputedStyle(ghost).clipPath.match(/inset\(([^)]*)\)/)?.[1] ?? '')
  const clipLeft = Number.parseFloat(clipBody.split(/\s+/)
    .filter(part => part !== '' && part !== 'round')[3] ?? '0') || 0
  samples.push({
    t: performance.now(),
    count: rows.length,
    kind: last === null ? null : last.hasAttribute('data-submission-echo') ? 'echo' : 'user',
    top: painted?.getBoundingClientRect().top ?? null,
    width: ghost === null ? bubble?.getBoundingClientRect().width ?? null
      : Math.max(0, Number.parseFloat(ghost.style.width) - clipLeft),
    stackWidth: last?.querySelector<HTMLElement>('.host_userStack')?.getBoundingClientRect().width ?? null,
    flowTop: flow.getBoundingClientRect().top,
    composerTop: document.querySelector<HTMLElement>('[data-composer-card]')?.getBoundingClientRect().top ?? null,
    scrollTop: port.scrollTop,
    color: painted === undefined ? null : getComputedStyle(painted).backgroundColor,
    animations: painted?.getAnimations().length ?? 0,
    fixedGhosts: document.querySelectorAll('[data-smooth-funnel-visual]').length,
  })
  requestAnimationFrame(sample)
}
requestAnimationFrame(sample)

function send(text: string): void {
  const echo = addUser(text, 'echo')
  document.body.classList.remove('empty-chat')
  port.scrollTop = port.scrollHeight
  const blockMs = Number(new URLSearchParams(location.search).get('blockMs') ?? 0)
  if (blockMs > 0) setTimeout(() => {
    const until = performance.now() + Math.min(250, blockMs)
    while (performance.now() < until) { /* simulate synchronous send work */ }
  }, 40)
  const shift = Number(new URLSearchParams(location.search).get('shift') ?? 0)
  if (shift !== 0 && !new URLSearchParams(location.search).has('shiftAtAck')) {
    setTimeout(() => { flow.style.transform = `translateY(${shift}px)` }, 20)
  }
  setTimeout(() => {
    if (new URLSearchParams(location.search).has('removeComposerAtAck')) {
      document.querySelector('[data-composer-card]')?.remove()
    }
    if (shift !== 0 && new URLSearchParams(location.search).has('shiftAtAck')) {
      flow.style.transform = `translateY(${shift}px)`
    }
    echo.remove()
    addUser(text, 'user')
    if (!new URLSearchParams(location.search).has('shiftAtAck')) port.scrollTop = port.scrollHeight
  }, Number(new URLSearchParams(location.search).get('ackMs') ?? 380))
  setTimeout(() => {
    addAssistant('● ● ●')
    port.scrollTop = port.scrollHeight
  }, 950)
}

document.querySelector('#send')?.addEventListener('click', () => {
  const text = input.value.trim()
  if (text === '') return
  input.value = ''
  send(text)
})

declare global {
  interface Window { __dot: { samples: typeof samples; send: (text: string) => void; ready: true } }
}
window.__dot = { samples, send, ready: true }
window.addEventListener('beforeunload', dispose)
