// Goal Meter: a progress bar built from Claude's own task plan, on by default.
// - The system prompt asks Claude to plan any multi-step task; a turn that runs a few tools with
//   no plan gets one hidden reminder. Until a plan exists the row says "working", never a /goal hint.
// - /goal also starts it. The mod asks Claude to plan the goal as sized tasks (S, M, L)
//   with the mod's tool, mcp__goal-meter__tasks, then mark each task started and
//   done. Claude Code stopped shipping a task-list tool after 2.1.229, so the mod
//   brings its own. A plan made outside a /goal shows the same way.
// - The band above the prompt: the bar (finished work out of the plan, weighted
//   by size), elapsed time, the ETA at this goal's own pace, what's running and
//   who runs it, the next tasks, and the goal check's latest "not met yet" reason.
// - The footer: "◎ goal 69% · ~15m" in every view, terminal and Desktop.
// - /goals: a pane with this chat's whole task list and every other chat's goal.
//   /goals hide|show (the band), /goals strict on|off, /goals clear.
// - Each chat writes ~/.claude/mods-data/goal-meter/<session>.json for /goals.
//   The mod sends no model requests of its own.

import { minutes, duration, clock, clip, bar, basename } from './fmt.mjs'
import { makeMasker } from './privacy.mjs'
import { rowOf, rowSvg, rowSpans, describe, stepsSvg, cropSvg, othersSvg, othersCardSvg, fitRow, LINE, FRAME } from './row.mjs'
import { newGoal, applyAction, progress, shown, ownWork, foldBackground, placeBackground, planRunning, stepAt, mainStep, launchInLog, endInLog, launchMatch, eta, bgLeft, bgAskDue, bgReestimate, bgForkPrompt, pausedSince, resume, clockOf, askDue, markAsked, minutesHint, ledgerLine, earlyNudge, lateNudge, reestimate, forkPrompt, minutesIn, parseCheck, isStopWord, normalizeTasks, TOOL_SPEC, instruction, nudge, strictDeny, autoPlan, autoNudge, titleOf, isWatcher } from './plan.mjs'

const DIR = '/.claude/mods-data/goal-meter'
const PANE = 'goal-meter'
const RECENT_MS = 10 * 60000 // a finished goal stays on screen this long
const OTHERS_MS = 12 * 3600000 // other chats' goals shown in /goals and at the row's right end
const OTHERS_CARD = 8 // chats listed in the card the row's right end pops
const REOPEN_MS = 5 * 60000 // a goal closed on its tasks reopens if Claude carries on this soon
const NUDGE_AFTER = 4 // tool calls into a goal with no plan before the reminder
const CELEBRATE_MS = 6000 // a finished plan's rainbow sweep plays only in renders this soon after
const AUTO_NUDGE_AT = 3 // tool calls into a turn with no plan before the reminder outside /goal
const WRITERS = new Set(['Edit', 'Write', 'NotebookEdit', 'MultiEdit'])

let G = null
let sessionId = ''
let home = ''
let cwd = ''
let now = 0
let toolName = 'mcp__goal-meter__tasks'
let commandName = 'goals'
let settings = { strict: false, ask: true }
let hidden = false
let nudged = false
let callsWithoutPlan = 0
let working = false // a main turn is running
let background = 0 // background tasks still in flight when the last turn stopped
let backgroundWork = [] // what they are, in a few words each
const bgSeen = new Map() // each background task's id → { at: when it started, step: the step running then }
let bgLaunches = [] // background tool calls of this session not yet matched to a task: { command, description, at, step }
let forking = false // a fork of the conversation is asking how much longer
let turnCalls = 0 // its tool calls so far, the mod's own left out
let turnNudged = false
let ops = [] // this turn's tool calls, newest last: the hover card's details while there is no plan
const OPS_KEEP = 8
let turnAt = 0 // when the running main turn started
let lastTurn = null // the latest finished turn that did work: { calls, ms, at }
let pendingGoal = null
let paneOpen = false
let others = []
let transcriptPath = ''
let stopped = false // the running main turn's classic.Stop has come (none when it dies on an API error)
const agentNames = new Map()
const runningAgents = new Set()
let rec = { on: false, strict: false }
let mask = (s) => s

function goalFile(id) {
  return `${home}${DIR}/${id}.json`
}

function isRecent(g) {
  return g && g.status !== 'running' && g.endedAt && now - g.endedAt < RECENT_MS
}

function visibleTasks(g) {
  return g.tasks.filter((t) => !t.replaced && t.status !== 'dropped')
}

// The card's rows: each step, the plan's background work still running set under the step running now,
// whichever launched it (listed, not counted); then background work that ran with no step running, a
// step of its own (running ▶ with its
// clock, done ✓ with what it took); then work running outside the plan (started before it, or of
// unknown start), listed last and never counted (Neo, 2026-10-09: three background tasks ran in
// neo-mate and the card showed one step at work)
const OUTSIDE_ROWS = 2

function cardRows(g) {
  const bg = Array.isArray(g.bg) ? g.bg : []
  const clock = (b) => (b.startedAt ? duration(Math.max(0, now - b.startedAt)) : '')
  const rows = []
  for (const t of visibleTasks(g)) {
    rows.push(t)
    if (t.status !== 'active') continue
    // the step running now lists its background work in the order it began: what already ended in it,
    // ✓ with what it took, and what still runs, ↳ with its clock, so its time adds up (Neo, 2026-10-09:
    // a step at 41m 56s over a rerun at 15m 41s, the first 26m run gone from the card)
    const mine = bg.filter((b) => !b.outside && (b.status === 'running' || (!b.own && b.startedAt && mainStep(g, b, now) === t.id)))
    for (const b of mine.sort((x, y) => x.startedAt - y.startedAt)) {
      rows.push(b.status === 'running'
        ? { id: 'bg-' + b.id, title: b.title, status: 'active', sub: true, op: true, tail: clock(b) }
        : { id: 'bg-' + b.id, title: b.title, status: 'done', sub: true, op: true, tail: duration(Math.max(0, b.doneAt - b.startedAt)) })
    }
  }
  for (const b of ownWork(g)) rows.push({ id: 'bg-' + b.id, title: '后台 · ' + b.title, status: b.status === 'running' ? 'active' : 'done', bgRow: true, startedAt: b.startedAt, doneAt: b.doneAt })
  // work outside the plan: the longest-running two, then one line for the rest, so it never crowds out
  // the steps (Neo, 2026-11-12: seven 计划外 rows under seven steps, "内容一多，我就懒得看了")
  const outside = bg.filter((b) => b.outside && b.status === 'running' && !isWatcher(b))
    .sort((x, y) => (x.startedAt || Infinity) - (y.startedAt || Infinity))
  for (const b of outside.slice(0, OUTSIDE_ROWS)) rows.push({ id: 'bg-' + b.id, title: '计划外 · ' + b.title, status: 'outside', op: true, tail: clock(b) })
  if (outside.length > OUTSIDE_ROWS) rows.push({ id: 'bg-outside-more', title: '计划外还有 ' + (outside.length - OUTSIDE_ROWS) + ' 项', status: 'outside', op: true, tail: '' })
  return rows
}

async function save($) {
  if (!G || !sessionId) return
  G.updatedAt = now
  try {
    await $.fs.write(goalFile(sessionId), JSON.stringify({ ...G, label: basename(cwd) }))
  } catch {
    // the pane falls back to this chat alone
  }
}

async function restore($) {
  try {
    const path = goalFile(sessionId)
    if (!(await $.fs.exists(path))) return
    const saved = JSON.parse(await $.fs.read(path))
    if (saved && Array.isArray(saved.tasks) && now - (saved.updatedAt || 0) < 24 * 3600000) G = saved
  } catch {
    G = null
  }
  // A reload (an update does one) starts the module's own values over, the count of background work
  // with them, and the next count comes only when a turn stops: until then a plan whose step waits on
  // background work read ⏸ and its clocks stood still (neo-mate, 2026-10-09). Take the count from the
  // plan's file, and put right from the log whatever was filed before its start was known.
  if (G && G.status === 'running' && Array.isArray(G.bg) && G.bg.some((b) => b.status === 'running')) {
    for (const b of G.bg) {
      if (b.status !== 'running' || bgSeen.has(b.id)) continue
      const at = await launchAt($, b.id)
      if (at) bgSeen.set(b.id, { at, step: stepAt(G, at) })
    }
    placeBackground(G, bgSeen)
    background = planRunning(G)
  }
}

async function loadOthers($) {
  const dir = home + DIR
  const list = []
  try {
    for (const entry of await $.fs.list(dir)) {
      if (entry.kind !== 'file' || !entry.name.endsWith('.json') || entry.name === sessionId + '.json') continue
      if (now - (entry.mtimeMs || 0) > OTHERS_MS) continue
      try {
        const g = JSON.parse(await $.fs.read(dir + '/' + entry.name))
        if (!g || !Array.isArray(g.tasks)) continue
        if (g.status !== 'running' && now - (g.endedAt || 0) > OTHERS_MS) continue
        list.push(g)
      } catch {
        // a file another chat is writing right now; next refresh reads it
      }
    }
  } catch {
    // no folder yet
  }
  others = list.sort((a, b) => (a.status === 'running' ? 0 : 1) - (b.status === 'running' ? 0 : 1) || b.updatedAt - a.updatedAt)
}

async function readRecording($) {
  try {
    const path = (home || '.') + '/.claude/mods-data/recording.json'
    if (!(await $.fs.exists(path))) rec = { on: false, strict: false }
    else {
      const flag = JSON.parse(await $.fs.read(path))
      rec = { on: !!flag.on, strict: !!flag.on && !!flag.strict }
    }
  } catch {
    rec = { on: false, strict: false }
  }
  mask = rec.on ? makeMasker({ strict: rec.strict }) : (s) => s
}

async function registerCommand($) {
  const spec = { name: 'goals', description: 'Goal meter: this chat\'s goal task list and every chat\'s goal (/goals hide|show|strict on|off|clear)', argumentHint: '[hide|show|strict on|off|clear]', immediate: true }
  try {
    await $.command.register(spec)
    return 'goals'
  } catch {
    try {
      await $.command.register({ ...spec, name: 'goal-meter' })
      return 'goal-meter'
    } catch {
      return null
    }
  }
}

// Where a new plan's own background work begins: the start of the turn it is made in, or the end of
// an earlier plan within that turn (work launched before then was that plan's). A plan whose steps
// are all marked is closed only when the turn ends, so its last step's end counts as its end: a plan
// made after it in the same turn took its server for its own (Codex review of 1.8.30, 2026-10-22)
const planSince = () => Math.max(working ? turnAt : now, (G && G.endedAt) || 0, ...(G ? G.tasks.map((t) => t.doneAt || 0) : []))

async function startGoal($, condition) {
  G = newGoal({ sessionId, condition, now, cwd, since: planSince() })
  hidden = false
  nudged = false
  callsWithoutPlan = 0
  pendingGoal = null
  await save($)
  $.ui.invalidate('ui.render')
}

async function stopGoal($, status) {
  if (!G || G.status !== 'running') return
  G.status = status
  G.endedAt = now
  G.active = false
  await save($)
  $.ui.invalidate('ui.render')
}

async function finishGoal($, how) {
  if (!G || G.status !== 'running') return
  G.status = 'met'
  G.endedAt = now
  G.active = false
  G.finishedBy = how
  await save($)
  const took = minutes(G.endedAt - G.startedAt)
  $.ui.toast(`完成 ✓ ${clip(mask(G.title), 60)}，用时 ${took}`)
  $.ui.invalidate('ui.render')
}

async function serveTool($, e) {
  now = await $.clock.now()
  const action = String(e.action || 'show').toLowerCase()
  const first = normalizeTasks(e.tasks)[0]
  const named = typeof e.goal === 'string' && e.goal.trim() ? e.goal.trim() : ''
  // a new plan outside /goal: when there is none running, or Claude names a different task
  const fresh = !G || (G.status !== 'running' && (action === 'plan' || action === 'add')) ||
    (action === 'plan' && G.kind === 'plan' && named && titleOf(named) !== G.title)
  if (fresh) {
    if (!first) return { result: `Goal meter: no plan in this chat yet. Call action "plan" with the tasks first, each { "title": "...", "size": "S" | "M" | "L" }.` }
    // tracked like a /goal, named after the task Claude gave, else its first step; whether the chat
    // was already asked for minutes carries over
    const minutesAsked = !!(G && G.minutesAsked)
    G = newGoal({ sessionId, condition: named || first.title, now, cwd, kind: 'plan', since: planSince() })
    if (minutesAsked) G.minutesAsked = true
    hidden = false
  }
  const by = e.by ? String(e.by) : e.agentId ? agentNames.get(e.agentId) || 'agent' : ''
  const open = new Set(G.tasks.filter((t) => t.status !== 'done').map((t) => t.id))
  const r = applyAction(G, e, { now, by })
  let text = r.text
  // every step this call finished goes into the estimate ledger
  const finished = r.ok ? G.tasks.filter((t) => t.status === 'done' && open.has(t.id)) : []
  if (finished.length) {
    let model = ''
    try { model = await $.session.model() } catch {}
    await appendLines($, 'ledger.jsonl', finished.map((t) => ledgerLine(t, { now, session: sessionId, model })), 5000)
  }
  // a plan without minutes, once in a chat: ask for them in the reply
  if (r.ok && (action === 'plan' || action === 'add') && !G.minutesAsked && normalizeTasks(e.tasks).some((t) => !t.minutes)) {
    G.minutesAsked = true
    text += minutesHint(toolName, G.tasks.find((t) => t.status === 'active' && !t.replaced))
  }
  if (r.ok) {
    await save($)
    $.ui.invalidate('ui.render')
  }
  return { result: text }
}

// When a background task was launched: the one line of the chat's log that names its id, found with
// grep (logs reach 200 MB, and $.fs.read refuses anything over 4 MiB: neo-mate's 7 MB log read
// nothing, 2026-10-09); 0 when the log does not have it
// The first few lines of the chat's log that hold `needle`, by grep: never the whole file read in
// (logs reach 200 MB; $.fs.read refuses past 4 MiB)
async function logLines($, needle, max) {
  const path = transcriptPath
  if (!path) return ''
  const windows = /^[A-Za-z]:/.test(path)
  const argv = windows
    ? ['powershell.exe', '-NoProfile', '-NonInteractive', '-Command', `Select-String -LiteralPath '${path.replace(/'/g, "''")}' -SimpleMatch -Pattern '${needle}' | Select-Object -First ${max} | ForEach-Object { $_.Line }`]
    : ['grep', '-m', String(max), '-F', needle, path]
  try {
    const r = await $.process.run(argv, { timeoutMs: 15000 })
    return r.stdout || ''
  } catch {
    return ''
  }
}

async function launchAt($, id) {
  if (!/^[A-Za-z0-9_-]+$/.test(id)) return 0
  return launchInLog(await logLines($, `ID: ${id}`, 3), id)
}

// when a background task ended, by the notification it woke the session with
async function endAt($, id, after) {
  if (!/^[A-Za-z0-9_-]+$/.test(id)) return 0
  return endInLog(await logLines($, `<task-id>${id}</task-id>`, 3), id, after)
}

// The plan's background work that has ended, with when, from the log
async function endedInLog($, ids) {
  const ended = new Map()
  for (const x of Array.isArray(G && G.bg) ? G.bg : []) {
    if (x.status !== 'running' || !ids.has(x.id)) continue
    const at = await endAt($, x.id, x.startedAt)
    if (at) ended.set(x.id, at)
  }
  return ended
}

// The goal check's verdict. Its row reaches session.append with no content (the
// payload is stored beside it, seen live 2026-10-02), so read the record from
// the end of the chat's log: a few lines, never the whole file (logs reach 200 MB).
async function lastGoalStatus($, since) {
  const path = transcriptPath
  if (!path) return null
  const windows = /^[A-Za-z]:/.test(path)
  const argv = windows
    ? ['powershell.exe', '-NoProfile', '-NonInteractive', '-Command', `Get-Content -LiteralPath '${path.replace(/'/g, "''")}' -Tail 12 -Encoding UTF8`]
    : ['tail', '-n', '12', path]
  let out = ''
  try {
    const r = await $.process.run(argv, { timeoutMs: 15000 })
    out = r.stdout || ''
  } catch {
    return null
  }
  const lines = out.split(/\r?\n/).filter((l) => l.includes('"goal_status"')).reverse()
  for (const line of lines) {
    try {
      const row = JSON.parse(line)
      const a = row.attachment
      if (!a || a.type !== 'goal_status') continue
      // an older check's record is not this check's verdict
      const ts = Date.parse(row.timestamp || '') || 0
      return ts && since && ts < since - 3000 ? null : a
    } catch {
      // a line cut by the tail
    }
  }
  return null
}

// The log is written a moment after the row reaches the hook: read it now, and
// again after 1.5 and 4 seconds when the verdict isn't there yet
async function onCheck($, message, at, attempt = 0) {
  if (!G || G.kind !== 'goal' || G.status !== 'running') return
  let verdict = await lastGoalStatus($, at)
  if (!verdict) {
    // a build that renders the verdict into the row itself
    const blocks = Array.isArray(message.content) ? message.content : []
    const c = parseCheck(blocks.filter((b) => b && b.type === 'text' && typeof b.text === 'string').map((b) => b.text).join('\n'))
    verdict = c.met ? { met: true } : c.notMet ? { met: false, reason: c.reason } : null
  }
  if (!verdict && attempt < 2) {
    $.clock.after(attempt ? 4000 : 1500, async () => {
      now = await $.clock.now()
      await onCheck($, message, at, attempt + 1).catch(() => {})
    })
    return
  }
  if (!verdict || verdict.sentinel) return // the row written when the goal is set
  if (verdict.met) return finishGoal($, 'check')
  G.check = { met: false, reason: clip(verdict.reason || 'no reason given', 300), at: now }
  G.checks += 1
  await save($)
  $.ui.invalidate('ui.render')
}

export function register(on) {
  on('session.start', async ($, e, next) => {
    now = await $.clock.now()
    home = (await $.env.get('USERPROFILE')) || (await $.env.get('HOME')) || ''
    sessionId = await $.session.id()
    cwd = await $.session.cwd()
    // where Claude Code keeps this chat's log; a settings-hook event confirms it below
    transcriptPath = `${home}/.claude/projects/${String(cwd).replace(/[^A-Za-z0-9]/g, '-')}/${sessionId}.jsonl`
    const saved = await $.store.get('settings')
    if (saved && typeof saved === 'object') settings = { ...settings, ...saved }
    await readRecording($)
    try {
      const reg = await $.tool.register(TOOL_SPEC)
      if (reg && reg.tool) toolName = reg.tool
    } catch (err) {
      $.ui.log(`goal-meter: the task tool did not register (${err && err.message ? err.message : err})`)
    }
    commandName = (await registerCommand($)) || commandName
    await restore($)
    now = await $.clock.now()
    await loadOthers($)
    $.clock.every(15000, async () => {
      now = await $.clock.now()
      // the other chats show at the right end of the row, so they are read on every tick
      await loadOthers($)
      // a finished row says how long ago it finished, so it redraws too
      if (paneOpen || G || lastTurn || others.length) $.ui.invalidate('ui.render')
    })
    // a plan restored after a reload waits on background work with no turn ending to start the asks
    // (Codex review of 1.8.33, 2026-10-22)
    askEvery($)
    $.clock.every(10000, () => readRecording($).catch(() => {}))
    // a step's clock counts by the second, as the background-task panel's does
    $.clock.every(1000, async () => {
      // background work listed in the card counts by the second too, the plan's or not
      if (!busy(G) && !(G && G.status === 'running' && (G.bg || []).some((b) => b.status === 'running'))) return
      now = await $.clock.now()
      $.ui.invalidate('ui.render')
    })
    return next(e)
  })

  // On by default: the system prompt tells Claude to plan any multi-step task with the tool, so
  // the row fills in without anyone typing /goal. One fixed section, so the prompt cache holds.
  on('prompt.compose', async ($, e, next) => {
    const r = await next(e)
    if (!e.tools.includes(toolName)) return r
    return { sections: [...r.sections, { id: 'goal-meter:auto-plan', text: autoPlan(toolName), scope: 'session' }] }
  })

  // The tool sits in Claude's list from the start, not behind ToolSearch
  on('tool.describe', { tool: 'mcp__goal-meter__tasks' }, async ($, e, next) => ({ ...(await next(e)), isDeferred: false }))

  // /goal <condition> starts the meter and asks Claude to plan. The ask rides as
  // the command's hidden note, so the cached prefix is untouched.
  on('command.run', { command: 'goal' }, async ($, e, next) => {
    const args = String(e.args || '').trim()
    const r = await next(e)
    now = await $.clock.now()
    pendingGoal = null
    if (!args) return r
    if (isStopWord(args)) {
      await stopGoal($, 'stopped')
      return r
    }
    await startGoal($, args)
    const notes = r && Array.isArray(r.context) ? r.context : []
    return { ...(r || {}), context: [...notes, instruction(toolName)] }
  })

  // Fallback when /goal reaches the session without a command.run: remember it
  // here and start at turn.start, asking for the plan with an appended note.
  on('prompt.submit', async ($, e, next) => {
    const m = String(e.text || '').match(/^\s*\/goal\s+([\s\S]+)$/)
    if (m && !isStopWord(m[1])) pendingGoal = { args: m[1].trim(), at: await $.clock.now() }
    return next(e)
  })

  on('turn.start', async ($, e, next) => {
    now = await $.clock.now()
    working = true
    turnCalls = 0
    ops = []
    turnAt = now
    turnNudged = false
    stopped = false
    $.ui.invalidate('ui.render')
    if (pendingGoal && (!G || G.startedAt < pendingGoal.at)) {
      const args = pendingGoal.args
      await startGoal($, args)
      try {
        await $.session.append({ message: { type: 'user', content: [{ type: 'text', text: instruction(toolName) }] } })
      } catch {
        // the nudge after a few tool calls is the second chance
      }
    }
    pendingGoal = null
    // closed on its tasks, but the goal loop carries on without a new prompt: reopen
    if (G && G.status === 'met' && G.finishedBy === 'tasks' && G.kind === 'goal' && !String(e.text || '').trim() && now - G.endedAt < REOPEN_MS) {
      G.status = 'running'
      G.endedAt = 0
      G.finishedBy = ''
    }
    if (G && G.status === 'running') {
      if (!e.agentId) resume(G, now)
      G.active = true
      G.interrupted = false
      // other chats read the file: at work again, not frozen at the pause
      if (!e.agentId) await save($)
    }
    return next(e)
  })

  // The settings hooks' events carry the log's real path
  on('classic.Stop', async ($, e, next) => {
    if (e && typeof e.transcript_path === 'string' && e.transcript_path) transcriptPath = e.transcript_path
    // a turn that stops with shells or agents still running in the background is not done: the
    // step being worked on keeps its clock until they wake the next turn
    const list = e && Array.isArray(e.background_tasks) ? e.background_tasks : []
    const at = await $.clock.now()
    // when each task started and under which step: the background tool call that launched it (the
    // latest with the same description and command, launchMatch); for one launched before this
    // process loaded (an update reloads the mod), the log's tool result that names its id; else
    // unknown
    for (const b of list) {
      const id = String(b.id)
      if (bgSeen.has(id)) continue
      const i = launchMatch(bgLaunches, b)
      if (i >= 0) {
        bgSeen.set(id, { at: bgLaunches[i].at, step: bgLaunches[i].step })
        bgLaunches.splice(i, 1)
        continue
      }
      const from = await launchAt($, id)
      bgSeen.set(id, from ? { at: from, step: G ? stepAt(G, from) : 0 } : { at, step: 0, unknown: true })
    }
    // a running plan counts only the work it started; that work shows on its row and card as steps
    stopped = true
    if (G && G.status === 'running') {
      const live = new Set(list.map((b) => String(b.id)))
      const gone = new Set((Array.isArray(G.bg) ? G.bg : []).filter((x) => x.status === 'running' && !live.has(x.id)).map((x) => x.id))
      background = foldBackground(G, list, bgSeen, at, await endedInLog($, gone))
      await save($)
    } else background = list.length
    // what the fork is told Claude waits on: never an Artifact page's watcher (it does no work)
    backgroundWork = list.filter((b) => !isWatcher(b)).map((b) => clip(String(b.description || ''), 80)).filter(Boolean).slice(0, 5)
    return next(e)
  })

  on('tool.call', async ($, e, next) => {
    if (e.tool === toolName) return serveTool($, e)
    let op = null
    if (!e.agentId && e.tool !== 'ToolSearch') {
      turnCalls += 1
      op = { title: opLabel(e), at: await $.clock.now(), doneAt: 0 }
      if ((e.tool === 'Bash' && e.run_in_background) || ((e.tool === 'Agent' || e.tool === 'Task') && e.run_in_background !== false)) {
        const step = G && G.status === 'running' ? (G.tasks.find((t) => t.status === 'active' && !t.replaced) || {}).id || 0 : 0
        bgLaunches = [...bgLaunches, { command: String(e.command || ''), description: String(e.description || ''), at: op.at, step }].slice(-20)
      }
      ops = [...ops, op].slice(-OPS_KEEP)
      if (!(G && G.status === 'running')) $.ui.invalidate('ui.render')
    }
    // runs the call and marks its row in the card finished
    const run = async () => {
      try {
        return await next(e)
      } finally {
        if (op) {
          op.doneAt = await $.clock.now()
          if (!(G && G.status === 'running')) $.ui.invalidate('ui.render')
        }
      }
    }
    // time to ask how much longer the running step has (early on a long step, or once late), read
    // after this call's result and never shown to the person
    const at = await $.clock.now()
    const ask = !e.agentId && G && G.status === 'running' ? askDue(G, at) : null
    if (ask) {
      const t = ask.task
      markAsked(t, ask.late, at)
      await save($)
      const r = await run()
      if (!r || r.deny || !('result' in r)) return r
      return { ...r, context: [...(r.context || []), ask.late ? lateNudge(toolName, t) : earlyNudge(toolName, t, at)] }
    }
    // outside /goal: a turn a few tools deep with no plan gets one reminder, read after this
    // call's result and never shown to the person
    if (!e.agentId && !(G && G.status === 'running') && turnCalls >= AUTO_NUDGE_AT && !turnNudged) {
      turnNudged = true
      const r = await run()
      if (!r || r.deny || !('result' in r)) return r
      return { ...r, context: [...(r.context || []), autoNudge(toolName)] }
    }
    if (G && G.status === 'running' && G.kind === 'goal' && !(G.planned || G.planAt) && !e.agentId) {
      if (settings.strict && WRITERS.has(e.tool)) return { deny: strictDeny(toolName) }
      if (e.tool !== 'ToolSearch') callsWithoutPlan += 1
      if (callsWithoutPlan >= NUDGE_AFTER && !nudged) {
        nudged = true
        try {
          await $.session.append({ message: { type: 'user', content: [{ type: 'text', text: nudge(toolName) }] } })
        } catch {
          // the band says the plan is missing either way
        }
        $.ui.invalidate('ui.render')
      }
    }
    return run()
  })

  on('agent.spawn', async ($, e, next) => {
    const r = await next(e)
    if (r && r.agentId) {
      agentNames.set(r.agentId, clip(e.name || e.description || e.subagentType || 'agent', 32))
      runningAgents.add(r.agentId)
      if (G && G.status === 'running') $.ui.invalidate('ui.render')
    }
    return r
  })

  // The goal check writes its verdict as an attachment row
  on('session.append', { door: 'attachment' }, async ($, e, next) => {
    const r = await next(e)
    if (!e.agentId && e.message && e.message.name === 'goal_status') {
      now = await $.clock.now()
      try {
        await onCheck($, e.message, now)
      } catch {
        // the row is stored whatever the parser makes of it
      }
    }
    return r
  })

  on('turn.complete', async ($, e, next) => {
    const r = await next(e)
    now = await $.clock.now()
    if (!e.agentId) {
      working = false
      if (turnCalls > 0) lastTurn = { calls: turnCalls, ms: now - (turnAt || now), at: now }
      $.ui.invalidate('ui.render')
    }
    if (!e.agentId) askEvery($)
    if (e.agentId) {
      runningAgents.delete(e.agentId)
      if (G && G.status === 'running') $.ui.invalidate('ui.render')
      return r
    }
    // a turn that died on an API error (an expired login, 2026-10-09) raises no classic.Stop, so
    // what the last Stop left running would keep every clock going: what the log shows has ended
    // since is done, at its own time
    // (any work still on the plan's list, outside work too; a plan made this turn may have none)
    const live = G && Array.isArray(G.bg) ? G.bg.filter((x) => x.status === 'running') : []
    if (!stopped && G && G.status === 'running' && live.length) {
      const ended = await endedInLog($, new Set(live.map((x) => x.id)))
      if (ended.size) background = foldBackground(G, live.filter((x) => !ended.has(x.id)), bgSeen, now, ended)
    }
    if (G && G.status === 'running') {
      // the count follows this plan's list: one made this turn has none of the earlier plan's work
      background = planRunning(G)
      G.active = false
      G.lastTurnEnd = now
      if (e.isAborted) G.interrupted = true
      const p = progress(G)
      // the turn ended with every task done: finished (the goal check's own
      // verdict, read from the log, usually closed it a moment earlier). Not while work the
      // turn started still runs in the background (classic.Stop, which comes just before this,
      // counted it): the turn that work wakes when it ends closes the plan instead
      if (e.reason === 'answer' && !e.isAborted && p.n > 0 && p.doneN === p.n && background === 0) await finishGoal($, 'tasks')
      else await save($)
      $.ui.invalidate('ui.render')
    }
    return r
  })

  on('command.run', { command: ['goals', 'goal-meter'] }, async ($, e) => {
    now = await $.clock.now()
    const [key, value] = String(e.args || '').trim().toLowerCase().split(/\s+/)
    if (key === 'ask') {
      settings.ask = value !== 'off'
      await $.store.set('settings', settings)
      $.ui.toast(`Asking how much longer while Claude waits on background work: ${settings.ask ? 'on' : 'off'}`)
      return {}
    }
    if (key === 'strict') {
      settings.strict = value !== 'off'
      await $.store.set('settings', settings)
      $.ui.toast(`Strict planning ${settings.strict ? 'on: no file edits in a /goal before the plan' : 'off'}`)
      return {}
    }
    if (key === 'hide' || key === 'show') {
      hidden = key === 'hide'
      $.ui.invalidate('ui.render')
      return {}
    }
    if (key === 'clear') {
      await stopGoal($, 'stopped')
      return {}
    }
    await loadOthers($)
    const surface = await $.session.surface()
    if (!surface) return { text: plainText() }
    paneOpen = true
    await $.ui.open({ id: PANE, title: 'Goal meter', focus: true, closeOnEscape: true })
    return {}
  })

  on('ui.close', async ($, e, next) => {
    if (e.id === PANE) paneOpen = false
    return next(e)
  })

  // One row above the prompt, always there (idle when the chat has no goal), stacked on top of
  // whatever the hooks beneath drew (usage-band's row) and never in place of it
  on('ui.render', { component: 'AbovePrompt' }, async ($, e, next) => {
    const below = await next(e)
    if ((e.props && e.props.hasSurvey) || hidden) return below
    now = await $.clock.now() // the row's clock (ETA, the finish sweep) reads the time it is drawn at
    const el = $.ui.resolve(e)
    const mine = drawRow(el, e)
    if (!mine) return below
    if (!below) return mine
    return el.Box({ flexDirection: 'column', children: [mine, below] })
  })

  // The footer shows even when the band is hidden or collapsed
  on('ui.render', { component: 'SessionMode' }, async ($, e, next) => {
    const label = footerLabel()
    if (!label) return next(e)
    const modes = Array.isArray(e.props && e.props.modes) ? e.props.modes : []
    return next({ ...e, props: { ...e.props, modes: [...modes, label] } })
  })

  on('ui.render', { component: 'Pane' }, async ($, e, next) => {
    if (e.requestId !== PANE) return next(e)
    const el = $.ui.resolve(e)
    const width = Math.max(50, (e.props && e.props.bodyColumns) || 100)
    return drawPane(el, width, e.surface)
  })
}

// ---------- words ----------

function label(g) {
  return g.kind === 'plan' ? 'Plan' : 'Goal'
}

function paused(g) {
  return g.status === 'running' && !g.active && g.lastTurnEnd > 0
}

// Claude sits idle while background work it started carries the running step: nothing can be said
// to it, so at the times askDue names a fork of the conversation (its own transcript, same model,
// served from the prompt cache, shown to no one) is asked how much longer, and the answer is taken
// as Claude's own. Every ask goes into ~/.claude/mods-data/goal-meter/asks.jsonl with what it cost.
// `/goals ask off` turns it off.
// While Claude waits on background work, ask every 15 seconds whether an ask is due (idleAsk checks
// the rest); one clock, started by whichever comes first, the session's start or a turn's end
let askClock = false
function askEvery($) {
  if (askClock) return
  askClock = true
  $.clock.every(15000, () => idleAsk($).catch(() => {}))
}

async function idleAsk($) {
  if (!settings.ask || forking || !G || G.status !== 'running' || G.active || working || background === 0) return
  const at = await $.clock.now()
  const ask = askDue(G, at)
  if (!ask) return bgAsk($, at)
  const t = ask.task
  markAsked(t, ask.late, at)
  await save($)
  forking = true
  const entry = { at: new Date(at).toISOString(), session: G.sessionId, step: t.title, ranMin: Math.round((at - clockOf(t)) / 60000), givenMin: t.minutes || 0, late: ask.late }
  try {
    const r = await $.model.fork({ prompt: forkPrompt(t, at, backgroundWork) })
    entry.answered = r.isAnswered
    if (r.isAnswered) entry.reply = clip(String(r.text || ''), 200)
    else entry.reason = r.reason
    if (r.usage) entry.usage = r.usage
    const more = r.isAnswered ? minutesIn(r.text) : 0
    entry.moreMin = more
    if (more && G && t.status === 'active') {
      reestimate(t, more, await $.clock.now())
      await save($)
      $.ui.invalidate('ui.render')
    }
  } catch (err) {
    entry.error = clip(String(err && err.message ? err.message : err), 200)
  } finally {
    forking = false
    await logAsk($, entry)
  }
}

// The same, for work of the plan's own still running after its last step
async function bgAsk($, at) {
  const ask = bgAskDue(G, at)
  if (!ask) return
  const b = ask.bg
  Object.assign(b, { asks: (b.asks || 0) + 1, lastAskAt: at }, ask.late ? { overdueSaid: true } : {})
  await save($)
  forking = true
  const entry = { at: new Date(at).toISOString(), session: G.sessionId, step: '后台 · ' + b.title, ranMin: Math.round((at - b.startedAt) / 60000), givenMin: b.estAt ? Math.round(((b.estAt - b.startedAt + b.span) / 60000) * 10) / 10 : 0, late: ask.late }
  try {
    const r = await $.model.fork({ prompt: bgForkPrompt(b, at) })
    entry.answered = r.isAnswered
    if (r.isAnswered) entry.reply = clip(String(r.text || ''), 200)
    else entry.reason = r.reason
    if (r.usage) entry.usage = r.usage
    const more = r.isAnswered ? minutesIn(r.text) : 0
    entry.moreMin = more
    if (more && G && b.status === 'running') {
      bgReestimate(b, more, await $.clock.now())
      await save($)
      $.ui.invalidate('ui.render')
    }
  } catch (err) {
    entry.error = clip(String(err && err.message ? err.message : err), 200)
  } finally {
    forking = false
    await logAsk($, entry)
  }
}

async function logAsk($, entry) {
  await appendLines($, 'asks.jsonl', [entry], 300)
}

// Adds lines to a .jsonl file in the mod's data folder, keeping the last `keep` (the plan list reads
// .json files only, so these are never taken for plans). 5000 ledger lines are about 1 MB, well
// under the 4 MB a read takes.
async function appendLines($, name, entries, keep) {
  if (!home) return
  const path = `${home}${DIR}/${name}`
  try {
    let old = ''
    try { old = await $.fs.read(path) } catch {}
    const lines = old.split('\n').filter(Boolean)
    await $.fs.write(path, [...lines, ...entries.map((x) => JSON.stringify(x))].slice(-keep).join('\n') + '\n')
  } catch {
    // a log is for looking back; the work it records already happened
  }
}

// Something is still at work on the plan: a turn, or background tasks the last turn left running.
// Otherwise the clocks stand still and no time is left to estimate: the work waits on the person.
function busy(g) {
  return !!g && g.status === 'running' && (g.active || working || background > 0)
}

function headline(g, p) {
  if (g.status === 'met') return `done ✓ in ${minutes((g.endedAt || now) - g.startedAt)}`
  if (g.status !== 'running') return 'stopped'
  if (!(g.planned || g.planAt)) return 'planning…'
  return `${p.doneN} of ${p.n} tasks · ${p.pct}%`
}

function statsLine(g, p) {
  const parts = []
  if (g.status === 'running') {
    parts.push(`${minutes(now - g.startedAt)} elapsed`)
    const t = eta(g, now)
    if (t) parts.push(`about ${minutes(t.ms)} left (≈${clock(t.at)})`)
    else if ((g.planned || g.planAt) && p.doneN < 2) parts.push('ETA after 2 tasks finish')
  }
  if (g.firstPlan && p.n > g.firstPlan) parts.push(`plan grew ${g.firstPlan} → ${p.n}`)
  if (runningAgents.size && g.status === 'running') parts.push(`${runningAgents.size} agent${runningAgents.size === 1 ? '' : 's'} running`)
  if (g.interrupted && g.status === 'running') parts.push('interrupted')
  else if (paused(g) && p.doneN < p.n) parts.push('paused, waiting on you')
  if (g.checks) parts.push(`${g.checks} goal check${g.checks === 1 ? '' : 's'}`)
  return parts.join(' · ')
}

function footerLabel() {
  if (!G) return ''
  const word = G.kind === 'plan' ? 'plan' : 'goal'
  if (G.status === 'running') {
    if (!(G.planned || G.planAt)) return `◎ ${word} · planning`
    const p = shown(G)
    const t = eta(G, now)
    return `◎ ${word} ${p.pct}%` + (t ? ` · ~${minutes(t.ms)}` : ` · ${p.doneN}/${p.n}`)
  }
  if (isRecent(G)) return G.status === 'met' ? `◎ ${word} done ✓` : `◎ ${word} stopped`
  return ''
}

function taskTail(t) {
  // a finished step shows its time, to the second (42s, 3m 05s, 1h 02m); one never started, a dash
  // never started, so its time is not known: a dash, not a made-up 0s
  if (t.status === 'done') return t.untimed ? '—' : duration(t.doneAt - clockOf(t))
  // the running step shows its clock alone: the ▶ already says it is under way
  // (stopped where the work stopped, when nothing runs any more)
  const at = busy(G) ? now : (G && (pausedSince(G) || G.lastTurnEnd)) || now
  if (t.status === 'active') return (t.by ? t.by + ' · ' : '') + duration(Math.max(0, at - clockOf(t)))
  if (t.status === 'dropped') return '已放弃' + (t.note ? '：' + t.note : '')
  return ''
}

// One tool call as a line of the card: what it did, in a few words
function opLabel(e) {
  const short = (v, n = 40) => clip(String(v || '').replace(/\s+/g, ' ').trim(), n)
  const file = (v) => basename(String(v || '')) || short(v)
  switch (e.tool) {
    case 'Bash': return e.description ? short(e.description) : '运行 ' + short(e.command, 32)
    case 'Read': return '读 ' + file(e.file_path)
    case 'Edit': case 'MultiEdit': return '改 ' + file(e.file_path)
    case 'Write': return '写 ' + file(e.file_path)
    case 'NotebookEdit': return '改 ' + file(e.notebook_path)
    case 'Grep': return '搜 ' + short(e.pattern, 30)
    case 'Glob': return '找 ' + short(e.pattern, 30)
    case 'Agent': case 'Task': return '派 ' + short(e.description || e.subagent_type || 'agent', 32)
    case 'WebSearch': return '搜网页 ' + short(e.query, 30)
    case 'WebFetch': return '读网页 ' + short(String(e.url || '').replace(/^https?:\/\//, ''), 30)
    case 'Skill': return '用 skill ' + short(e.skill, 30)
    default: {
      const name = String(e.tool || 'tool')
      return name.startsWith('mcp__') ? name.split('__').slice(2).join('__') || name : name
    }
  }
}

function opStep(o) {
  return o.doneAt
    ? { status: 'done', title: o.title, tail: duration(o.doneAt - o.at), op: true }
    : { status: 'active', title: o.title, tail: duration(now - o.at), op: true }
}

const ICON = { done: '✓', active: '▶', pending: '○', dropped: '×' }

function taskRow(el, t, width) {
  const { Box, Text } = el
  const tail = mask(t.op ? t.tail : taskTail(t))
  const title = mask(t.title)
  const icon = ICON[t.status] || '○'
  const lead = t.sub
    ? Text({ dimColor: true, children: [t.status === 'done' ? '  ✓ ' : '  ↳ '] })
    : t.status === 'done'
    ? Text({ color: 'green', children: [`${icon} `] })
    : t.status === 'active'
      ? Text({ color: 'cyan', bold: true, children: [`${icon} `] })
      : Text({ dimColor: true, children: [`${icon} `] })
  const body = t.status === 'active'
    ? Text({ bold: true, wrap: 'truncate-end', children: [title] })
    : Text({ dimColor: t.status !== 'pending', wrap: 'truncate-end', children: [title] })
  const kids = [lead, body]
  if (tail) kids.push(Text({ dimColor: true, children: ['  ' + clip(tail, Math.max(10, Math.floor(width / 3)))] }))
  return Box({ flexDirection: 'row', children: kids })
}

// ---------- drawing ----------

function drawRow(el, e) {
  const p = G ? shown(G) : null
  const t = busy(G) ? eta(G, now) : null
  const work = working && !(G && G.status === 'running') ? { calls: turnCalls } : null
  const celebrate = !!G && G.status === 'met' && now - (G.endedAt || 0) < CELEBRATE_MS
  const r = rowOf(G ? { ...G, title: mask(G.title), celebrate, background: G.status === 'running' && !working ? background : 0, bgRan: G.status === 'running' ? bgLeft(G).reduce((a, b) => Math.max(a, now - b.startedAt), 0) : 0 } : null, p, t ? t.ms : 0, work, lastTurn, now)
  if (!r) return null // a chat that has done nothing yet: no row at all
  const desk = e.surface === 'desktop' || e.surface === 'mobile'
  const width = Math.max(40, (e.props && e.props.bodyColumns) || 100)
  const planned = G && (r.state === 'running' || r.state === 'planning' || r.state === 'done' || r.state === 'stopped') ? cardRows(G) : []
  // no plan to show: the card lists this turn's latest operations instead, so hovering always
  // shows what Claude is doing, even in a chat where Claude never made a plan
  const steps = planned.length ? planned : (r.state === 'working' || r.state === 'last') ? ops.map(opStep) : []
  const list = steps.slice(0, 20).map((s) => stepRow(el, s, Math.min(60, width - 6)))
  // Collapsed to the one row; while the pointer rests on it the steps show in a card floating
  // right above it, as if the row grew upward: absolutely placed, so nothing moves (the surface
  // does it, no hook runs), and gone when the pointer leaves
  if (desk) {
    const row = rowSvg(r)
    const alt = describe(r)
    const centred = (kids) => el.Box({ flexDirection: 'row', justifyContent: 'center', paddingX: 1, children: kids })
    // Desktop: one fixed line as wide as usage-band's band, so nothing moves when the text changes:
    // this chat's row from the left end (cut to fit, padded to its full share), the other chats in a
    // fixed area at the right end, blank when there are none. Each keyed Box pops its own card, the
    // card's left edge on the Box's left edge (renderer source, 2026-10-09)
    if (e.surface === 'desktop') {
      const pop = (img, a) => el.Box({ position: 'absolute', bottom: 1, left: 0, display: 'none', hover: { display: 'flex' }, children: [el.Svg({ source: img.svg, alt: a, width: img.width, height: img.height })] })
      const fitted = fitRow(r)
      const share = LINE.w - LINE.others
      const mine = [el.Svg({ source: cropSvg(fitted, 0, share), alt, width: share, height: fitted.height })]
      if (steps.length) {
        const card = stepsSvg(steps.slice(0, 20).map((t) => ({ status: t.status === 'active' && !busy(G) && !t.sub && !t.bgRow ? 'paused' : t.status, sub: !!t.sub, title: mask(t.title), tail: mask(t.op ? t.tail : taskTail(t)) })))
        mine.push(pop(card, steps.map((t) => t.title).join(', ')))
      }
      const rest = others.filter((g) => g.sessionId !== sessionId)
      // A blank image as wide as the line holds its place; the row and the other chats' area are
      // laid over it, flush with its two ends (left: 0 and right: 0 are exact; Box sizes and margins
      // are in ch, so they cannot place anything to the pixel)
      const line = [el.Svg({ source: othersSvg(0, 0, LINE.w).svg, alt: '·', width: LINE.w, height: fitted.height })]
      if (rest.length) {
        // The area is a frame wide, so its card, hung from the area's left edge, ends at the line's
        // right end instead of past it (Neo, 2026-10-09: 别伸出行外); its text keeps the right end.
        // It comes before the row: the row, drawn later, lies over the area's blank left part, and
        // the pointer there still pops the row's own steps
        const area = othersSvg(rest.length, rest.filter((g) => g.status === 'running').length, FRAME.w)
        const items = rest.slice(0, OTHERS_CARD).map(otherItem)
        line.push(el.Box({ key: 'goal-others', position: 'absolute', top: 0, right: 0, children: [
          el.Svg({ source: area.svg, alt: `其他对话 ${rest.length}`, width: area.width, height: area.height }),
          pop(othersCardSvg(items), items.map((it) => `${it.name}: ${it.title}`).join(', ')),
        ] }))
      }
      line.push(el.Box({ key: 'goal-row', position: 'absolute', top: 0, left: 0, children: mine }))
      return centred([el.Box({ children: line })])
    }
    // Mobile keeps the one centred row: the steps card centred over it
    if (!steps.length) return centred([el.Svg({ source: row.svg, alt, width: row.width, height: row.height })])
    // The desktop lifts the card out into a popover and sets its left edge on the left edge of the
    // keyed Box it hangs under, whatever the alignment or offsets (renderer source, 2026-10-07);
    // the frame is always FRAME.w wide. So the keyed Box is exactly FRAME.w wide, centred: the
    // row is drawn into it, padded with blank room when narrower, and when wider the parts that
    // stick out are drawn as two more pieces of the same image on either side, outside the hover.
    const card = stepsSvg(steps.slice(0, 20).map((t) => ({ status: t.status === 'active' && !busy(G) && !t.sub && !t.bgRow ? 'paused' : t.status, sub: !!t.sub, title: mask(t.title), tail: mask(t.op ? t.tail : taskTail(t)) })))
    const pop = el.Box({ position: 'absolute', bottom: 1, left: 0, display: 'none', hover: { display: 'flex' }, children: [el.Svg({ source: card.svg, alt: steps.map((t) => t.title).join(', '), width: card.width, height: card.height })] })
    const span = Math.max(row.width, FRAME.w)
    const pad = (span - row.width) / 2
    const side = Math.floor((span - FRAME.w) / 2)
    // every Svg needs a non-blank alt, or the desktop drops it (why 1.8.1's spacer never showed)
    const piece = (x, w, a) => el.Svg({ source: cropSvg(row, x - pad, w), alt: a, width: w, height: row.height })
    const kids = [el.Box({ key: 'goal-row', children: [piece(side, FRAME.w, alt), pop] })]
    if (side > 0) {
      kids.unshift(piece(0, side, '…'))
      kids.push(piece(side + FRAME.w, span - side - FRAME.w, '…'))
    }
    return centred(kids)
  }
  const spans = rowSpans(r, width)
  const row = el.Box({ flexDirection: 'row', paddingX: 1, children: spans.map((sp, i) => el.Text({ key: 's' + i, color: sp.color, dimColor: sp.dim, wrap: 'truncate-end', children: [sp.text] })) })
  if (!list.length) return row
  const card = el.Box({ flexDirection: 'column', borderStyle: 'round', borderColor: 'gray', paddingX: 1, children: list })
  const pop = el.Box({ position: 'absolute', bottom: 1, left: 0, width: '100%', display: 'none', hover: { display: 'flex' }, flexDirection: 'row', justifyContent: 'center', children: [card] })
  return el.Box({ key: 'goal-row', flexDirection: 'column', children: [row, pop] })
}

const STEP_HUE = { done: '#72cf9f' }


function stepRow(el, t, width) {
  const { Box, Text } = el
  const tail = mask(t.op ? t.tail : taskTail(t))
  const lead = t.sub
    ? Text({ dimColor: true, children: [t.status === 'done' ? '  ✓ ' : '  ↳ '] })
    : t.status === 'done'
    ? Text({ color: STEP_HUE.done, children: ['✓ '] })
    : t.status === 'active'
      ? Text({ children: ['▶ '] })
      : Text({ dimColor: true, children: ['○ '] })
  const title = Text({ dimColor: t.status === 'done', wrap: 'truncate-end', children: [mask(t.title)] })
  const kids = [lead, title]
  if (tail) kids.push(Text({ dimColor: true, children: ['  ' + clip(tail, Math.max(10, Math.floor(width / 3)))] }))
  return Box({ flexDirection: 'row', children: kids })
}

async function openPane($) {
  now = await $.clock.now()
  await loadOthers($)
  paneOpen = true
  await $.ui.open({ id: PANE, title: 'Goal meter', focus: true, closeOnEscape: true })
}

// What the card of other chats says about one: its project (the folder the chat runs in, a worktree's
// own folder skipped), goal, bar and either the time left or how it ended
function otherItem(g) {
  const p = shown(g)
  const project = (g.cwd || '').split('/.claude/worktrees/')[0].split('/').filter(Boolean).pop() || g.label || '?'
  const done = g.status === 'met'
  const t = g.status === 'running' && (g.planned || g.planAt) ? eta(g, now) : null
  let right
  if (done) right = '完成 ✓'
  else if (g.status !== 'running') right = '已停止'
  else if (!(g.planned || g.planAt)) right = '列步骤中'
  else {
    // not asked yet: how long the work has run, never a bare 后台在跑 (neo-fitness 2026-10-17)
    const ran = bgLeft(g).reduce((a, b) => Math.max(a, now - b.startedAt), 0)
    right = t ? `剩约 ${minutes(t.ms)}` : ran ? `后台已跑 ${minutes(ran)}` : ownWork(g).some((b) => b.status === 'running') ? '后台在跑' : ''
  }
  return { name: mask(project), title: mask(g.title || ''), fraction: done ? 1 : p.fraction, figure: p.n ? `${p.doneN}/${p.n}` : '', right, done }
}

function otherRow(el, g, width) {
  const { Box, Text } = el
  const p = shown(g)
  const name = clip(mask(`${g.label || basename(g.cwd)}: ${g.title}`), Math.max(16, Math.floor(width * 0.4)))
  let tail
  if (g.status === 'met') tail = 'done ✓'
  else if (g.status !== 'running') tail = 'stopped'
  else if (!(g.planned || g.planAt)) tail = 'planning'
  else {
    const t = eta(g, now)
    tail = `${p.pct}% · ${t ? '~' + minutes(t.ms) : p.doneN + '/' + p.n}`
  }
  const w = Math.max(8, Math.min(24, width - name.length - tail.length - 6))
  return Box({
    flexDirection: 'row',
    columnGap: 2,
    children: [
      Text({ wrap: 'truncate-end', children: [name] }),
      Text({ color: g.status === 'met' ? 'green' : 'cyan', children: [bar(p.fraction, w)] }),
      Text({ dimColor: true, children: [tail] }),
    ],
  })
}

function drawPane(el, width, surface) {
  const { Box, Text } = el
  const rows = []
  if (G) {
    const p = shown(G)
    // the same row as above the prompt, in usage-band's style
    const row = drawRow(el, { surface, props: { bodyColumns: width } })
    if (row) rows.push(row)
    const stats = statsLine(G, p)
    if (stats) rows.push(Text({ dimColor: true, children: [stats] }))
    rows.push(Text({ children: [' '] }))
    const tasks = cardRows(G)
    if (!tasks.length) rows.push(Text({ dimColor: true, children: ['No task plan yet.'] }))
    for (const t of tasks) rows.push(taskRow(el, t, width))
    if (G.check && G.check.reason) {
      rows.push(Text({ children: [' '] }))
      rows.push(Text(G.check.met === false ? { color: 'yellow', children: [`Last goal check: not met yet: ${mask(G.check.reason)}`] } : { dimColor: true, children: [`Last goal check: ${mask(G.check.reason)}`] }))
    }
  } else {
    rows.push(Text({ dimColor: true, children: ['这个对话还没有任务计划。Claude 接到多步任务时会自己列出来。'] }))
  }
  const rest = others.filter((g) => g.sessionId !== sessionId)
  rows.push(Text({ children: [' '] }))
  rows.push(Text({ bold: true, children: [`Other chats (${rest.length})`] }))
  if (!rest.length) rows.push(Text({ dimColor: true, children: ['No other chat has a goal in the last 12 hours.'] }))
  for (const g of rest.slice(0, 15)) rows.push(otherRow(el, g, width))
  rows.push(Text({ children: [' '] }))
  rows.push(Text({ dimColor: true, children: [`/${commandName} hide|show (the band) · /${commandName} strict ${settings.strict ? 'off' : 'on'} · /${commandName} ask ${settings.ask ? 'off' : 'on'} · /${commandName} clear`] }))
  return Box({ flexDirection: 'column', children: rows })
}

function plainText() {
  if (!G) return '这个对话还没有任务计划。'
  const p = shown(G)
  const lines = [`${label(G)}: ${mask(G.title)}`, `${headline(G, p)}  ${bar(p.fraction, 30)}`, statsLine(G, p)]
  for (const t of cardRows(G)) lines.push(`${t.sub ? (t.status === 'done' ? '  ✓' : '  ↳') : ICON[t.status] || '○'} ${mask(t.title)}  ${mask(t.op ? t.tail : taskTail(t))}`)
  return lines.filter(Boolean).join('\n')
}
