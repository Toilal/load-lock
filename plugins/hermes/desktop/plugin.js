/**
 * load-lock — Hermes desktop half (unified package).
 *
 * Runtime-loaded plain ESM: this file ships as raw text and goes through the
 * desktop's plugin pipeline (import allowlist → SDK/react shim blobs → blob
 * import → register). No build step, no JSX syntax — every element is built
 * with h()/jsxs() from react/jsx-runtime, and ONLY '@hermes/plugin-sdk'
 * and 'react*' may be imported.
 *
 * What it contributes:
 *   • a "Load Lock" tiling pane (right edge of the workspace) with live
 *     pool capacity, holders, offers, queue and a recent-activity feed;
 *   • a status-bar chip `LL 2/3`, red over capacity, clicking reveals
 *     the pane;
 *   • a command-palette row "Open Load Lock".
 *
 * Data comes from this package's own dashboard backend
 * (plugins/hermes/dashboard/plugin_api.py) via ctx.rest — the same routes
 * the web dashboard tab uses, so every surface agrees with the daemon.
 * Polling is the source of truth (2s snapshot/events, 15s machine); the
 * backend's plugin-event broadcast is an accelerator that invalidates the
 * queries the instant the daemon logs a state change.
 *
 * On a failure the chip says `LL offline` and the pane shows the error.
 */
import {
  host,
  icons,
  PALETTE_AREA,
  PANES_AREA,
  queryClient,
  STATUSBAR_AREAS,
  StatusDot,
  Tip,
  useQuery
} from '@hermes/plugin-sdk'
import { useEffect, useState } from 'react'
import { jsx, jsxs } from 'react/jsx-runtime'

// createElement-style helper. jsx() from the automatic JSX runtime only takes
// children via props.children — positional children go through here.
function h(type, props, ...children) {
  const p = { ...(props || {}) }
  if (children.length) p.children = children.length === 1 ? children[0] : children
  return jsxs(type, p)
}

const ID = 'load-lock'
const PANE_ID = `${ID}:pane`

const SNAPSHOT_POLL_MS = 2000
const MACHINE_POLL_MS = 15000
const MAX_EVENTS = 40

/* Disk plugins are not scanned by the app's Tailwind build, so this file
 * carries its own CSS (radio-plugin pattern) over the theme's --ui-* vars.
 * Status text mixes its hue with the theme's text color, so it stays readable
 * on a light theme as on a dark one. */
const CSS = `
.hermes-ll-pane{--ll-good:var(--ui-green,#22c55e);--ll-warn:var(--ui-status-warning,#d97706);--ll-bad:var(--ui-red,#ef4444);--ll-info:var(--ui-blue,#3b82f6);display:flex;flex-direction:column;gap:10px;height:100%;min-height:0;padding:10px 12px;font-size:12px;color:var(--ui-text-primary)}
.hermes-ll-scroll{flex:1;min-height:0;overflow-y:auto;overscroll-behavior:contain;display:flex;flex-direction:column;gap:10px}
.hermes-ll-head{display:flex;align-items:center;gap:8px;flex-wrap:nowrap;min-width:0}
.hermes-ll-title{font-weight:600;letter-spacing:-.01em;white-space:nowrap;flex:none}
.hermes-ll-machine{font-size:11px;color:var(--ui-text-tertiary);cursor:help;white-space:nowrap;overflow:hidden;text-overflow:ellipsis;min-width:0;flex:0 1 auto}
.hermes-ll-updated{margin-left:auto;font-size:11px;color:var(--ui-text-tertiary);white-space:nowrap;flex:none}
.hermes-ll-updated[data-stale=true]{color:var(--ui-status-warning,#d97706)}
.hermes-ll-chip{display:inline-flex;height:100%;align-items:center;gap:4px;padding:0 6px;font-size:11px;line-height:1;color:var(--ui-text-tertiary);background:none;border:0;cursor:pointer;font-variant-numeric:tabular-nums}
.hermes-ll-chip:hover{background:var(--chrome-action-hover);color:var(--ui-text-primary)}
.hermes-ll-error{border:1px solid color-mix(in srgb,var(--ll-bad) 55%,transparent);background:color-mix(in srgb,var(--ll-bad) 12%,transparent);color:color-mix(in srgb,var(--ll-bad) 40%,var(--ui-text-primary));padding:6px 10px;border-radius:8px;font-size:11px;overflow-wrap:anywhere}
.hermes-ll-pool{flex:none;display:flex;flex-direction:column;gap:2px;border:1px solid var(--ui-stroke-secondary,#8884);border-radius:8px;padding:8px 10px}
.hermes-ll-pool-head{display:flex;align-items:center;gap:6px;flex-wrap:wrap}
.hermes-ll-pool-name{font-weight:600;font-size:12px}
.hermes-ll-badge{display:inline-flex;align-items:center;font-size:10px;line-height:1.5;padding:1px 7px;border-radius:9999px;border:1px solid transparent;white-space:nowrap;flex:none}
.hermes-ll-tone-good{color:color-mix(in srgb,var(--ll-good) 40%,var(--ui-text-primary));border-color:color-mix(in srgb,var(--ll-good) 45%,transparent);background:color-mix(in srgb,var(--ll-good) 12%,transparent)}
.hermes-ll-tone-warn{color:color-mix(in srgb,var(--ll-warn) 40%,var(--ui-text-primary));border-color:color-mix(in srgb,var(--ll-warn) 45%,transparent);background:color-mix(in srgb,var(--ll-warn) 12%,transparent)}
.hermes-ll-tone-bad{color:color-mix(in srgb,var(--ll-bad) 40%,var(--ui-text-primary));border-color:color-mix(in srgb,var(--ll-bad) 45%,transparent);background:color-mix(in srgb,var(--ll-bad) 12%,transparent)}
.hermes-ll-tone-info{color:color-mix(in srgb,var(--ll-info) 40%,var(--ui-text-primary));border-color:color-mix(in srgb,var(--ll-info) 45%,transparent);background:color-mix(in srgb,var(--ll-info) 12%,transparent)}
.hermes-ll-tone-muted{color:var(--ui-text-tertiary);border-color:var(--ui-stroke-secondary,#8884);background:color-mix(in srgb,currentColor 6%,transparent)}
.hermes-ll-bar{height:6px;border-radius:9999px;background:color-mix(in srgb,currentColor 10%,transparent);overflow:hidden;margin:6px 0 4px}
.hermes-ll-bar-fill{height:100%;border-radius:9999px;transition:width .4s ease,background .4s ease}
.hermes-ll-bar-fill[data-tone=good]{background:var(--ll-good)}
.hermes-ll-bar-fill[data-tone=bad]{background:var(--ll-bad)}
.hermes-ll-section{font-size:10px;font-weight:600;text-transform:uppercase;letter-spacing:.06em;color:var(--ui-text-tertiary);margin-top:6px}
.hermes-ll-row{display:flex;align-items:center;gap:6px;font-size:11px;padding:2px 0;min-width:0}
.hermes-ll-dot{width:7px;height:7px;border-radius:9999px;flex:none}
.hermes-ll-dot[data-run=true]{background:var(--ll-good);animation:hermes-ll-pulse 2s ease-in-out infinite}
.hermes-ll-dot[data-hold=true]{background:var(--ll-warn)}
.hermes-ll-dot[data-info=true]{background:var(--ll-info)}
@keyframes hermes-ll-pulse{0%,100%{opacity:1}50%{opacity:.45}}
.hermes-ll-agent{font-family:var(--font-mono,ui-monospace,monospace);font-size:10px;font-weight:500;white-space:nowrap;flex:none;max-width:42%;overflow:hidden;text-overflow:ellipsis}
.hermes-ll-reason{flex:1;min-width:0;color:var(--ui-text-secondary);overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
.hermes-ll-age{color:var(--ui-text-tertiary);font-size:10px;flex:none;min-width:2.75rem;text-align:right;font-variant-numeric:tabular-nums}
.hermes-ll-empty{color:var(--ui-text-tertiary);font-size:11px;padding:2px 0}
.hermes-ll-evt{display:flex;align-items:baseline;gap:6px;font-size:11px;padding:1px 0;min-width:0}
.hermes-ll-evt-time{color:var(--ui-text-tertiary);min-width:2.5rem;flex:none;font-variant-numeric:tabular-nums}
.hermes-ll-evt-agent{font-family:var(--font-mono,ui-monospace,monospace);font-size:10px;color:var(--ui-text-tertiary);flex:none;max-width:30%;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
.hermes-ll-evt-text{flex:1;min-width:0;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;color:var(--ui-text-secondary)}
.hermes-ll-events{border:1px solid var(--ui-stroke-secondary,#8884);border-radius:8px;padding:8px 10px;display:flex;flex-direction:column;gap:1px;flex:0 1 auto;min-height:6rem;overflow:hidden}
.hermes-ll-evt-list{flex:1 1 auto;min-height:0;overflow-y:auto;overscroll-behavior:contain;display:flex;flex-direction:column;gap:1px}
`

/* ------------------------------------------------------------------ *
 * helpers                                                             *
 * ------------------------------------------------------------------ */

/** The state of the machine; rejects with the reason when load-lock could not tell it. */
async function fetchSnapshot(ctx) {
  const snap = await ctx.rest('/snapshot').catch(err => {
    throw new Error('the Hermes dashboard backend did not answer: ' + String((err && err.message) || err))
  })
  if (!snap || !snap.ok) throw new Error(String((snap && snap.error) || 'load-lock is not available').replace(/^load-lock: /, ''))
  return snap
}

function fmtAge(ms) {
  if (ms == null || ms < 0 || Number.isNaN(ms)) return '—'
  let s = Math.floor(ms / 1000)
  if (s < 60) return s + 's'
  let m = Math.floor(s / 60)
  s %= 60
  if (m < 60) return m + 'm ' + s + 's'
  let hr = Math.floor(m / 60)
  m %= 60
  if (hr < 24) return hr + 'h ' + m + 'm'
  const d = Math.floor(hr / 24)
  hr %= 24
  return d + 'd ' + hr + 'h'
}

// Wall-clock time of an event (24h HH:MM): unlike an age, it never
// changes once rendered, so the feed doesn't churn every second. Older
// than today gets a date prefix; the full timestamp is in the tooltip.
function fmtClock(ts) {
  if (ts == null || Number.isNaN(ts)) return '—'
  const d = new Date(ts)
  const time = d.toLocaleTimeString([], { hour: '2-digit', minute: '2-digit', hourCycle: 'h23' })
  return d.toDateString() === new Date().toDateString()
    ? time
    : d.toLocaleDateString([], { month: 'short', day: 'numeric' }) + ' ' + time
}

function fmtBytes(bytes) {
  if (bytes == null || Number.isNaN(bytes)) return '—'
  const units = ['B', 'KB', 'MB', 'GB', 'TB']
  let v = bytes
  let i = 0
  while (v >= 1024 && i < units.length - 1) {
    v /= 1024
    i++
  }
  return (i === 0 ? Math.round(v) : v.toFixed(1)) + ' ' + units[i]
}

function shortAgent(agentId) {
  if (!agentId) return 'unknown'
  const s = String(agentId)
  const idx = s.indexOf(':')
  const origin = idx > 0 ? s.slice(0, idx) : ''
  let rest = idx > 0 ? s.slice(idx + 1) : s
  if (rest.length > 12) rest = rest.slice(0, 12) + '…'
  return origin ? origin + ':' + rest : rest
}

function agentName(entry) {
  return entry.agentLabel || shortAgent(entry.agentId)
}

// The same words as `load-lock dashboard` (src/dashboard/view.ts).
const PHASE_LABEL = {
  claimed: 'claimed (must start)',
  running_tracked: 'running (tracked)',
  running_untracked: 'running (untracked)'
}

// Whether the capacity decides, or what the jobs are expected to need (ignoresCapacity in src/dashboard/view.ts).
function byCapacity(pool) {
  return pool.mode !== 'auto' || pool.unmeasured != null || !pool.capacity
}

const atOnce = pool => (pool.holders || []).length + (pool.offers || []).length

function totalsText(pools) {
  const fixed = pools.filter(byCapacity)
  const sum = (list, of) => list.reduce((total, pool) => total + of(pool), 0)
  return [
    fixed.length || !pools.length ? `${sum(fixed, p => p.used || 0)}/${sum(fixed, p => p.capacity || 0)}` : null,
    fixed.length < pools.length ? `${sum(pools.filter(p => !byCapacity(p)), atOnce)} auto` : null
  ].filter(Boolean).join(' + ')
}

const capOf = pool => (byCapacity(pool) ? pool.capacity || 0 : Math.max(pool.used || 0, 1))

// The one scale of a pool: in use is normal, full included; over its capacity is not.
function poolTone(used, cap) {
  return used > cap ? 'bad' : used > 0 ? 'good' : 'muted'
}

function worstTone(pools) {
  const tones = pools.map(p => poolTone(p.used || 0, capOf(p)))
  return ['bad', 'good'].find(tone => tones.includes(tone)) || 'muted'
}

function overBy(used, cap) {
  return used > cap ? ` · over by ${used - cap}` : ''
}

// Keyed by the daemon's EventType union (src/shared/protocol.ts).
const EVENT_TONE = {
  granted: 'hermes-ll-tone-good',
  claimed: 'hermes-ll-tone-good',
  started: 'hermes-ll-tone-info',
  released: 'hermes-ll-tone-muted',
  auto_released: 'hermes-ll-tone-good',
  queued: 'hermes-ll-tone-muted',
  rejoined: 'hermes-ll-tone-muted',
  offered: 'hermes-ll-tone-info',
  paused: 'hermes-ll-tone-warn',
  reclaimed: 'hermes-ll-tone-warn',
  cancelled: 'hermes-ll-tone-warn',
  offer_expired: 'hermes-ll-tone-warn',
  declined: 'hermes-ll-tone-warn',
  state_recovered: 'hermes-ll-tone-warn',
  daemon_started: 'hermes-ll-tone-info',
  daemon_recovered: 'hermes-ll-tone-info',
  config_changed: 'hermes-ll-tone-info',
  lowered: 'hermes-ll-tone-warn',
  priority_restored: 'hermes-ll-tone-info'
}

/* ------------------------------------------------------------------ *
 * data (React Query over this plugin's own REST namespace)           *
 * ------------------------------------------------------------------ */

function useSnapshot(ctx) {
  return useQuery({
    queryKey: [ID, 'snapshot'],
    queryFn: () => fetchSnapshot(ctx),
    refetchInterval: SNAPSHOT_POLL_MS,
    staleTime: SNAPSHOT_POLL_MS - 250,
    retry: 1
  })
}

function useEvents(ctx) {
  return useQuery({
    queryKey: [ID, 'events'],
    // since=0 + limit → the backend returns only the newest `limit` events,
    // so this stays a stateless poll (no cursor to lose on reload).
    queryFn: () => ctx.rest(`/events?since=0&limit=${MAX_EVENTS}`),
    refetchInterval: SNAPSHOT_POLL_MS,
    staleTime: SNAPSHOT_POLL_MS - 250,
    retry: 1
  })
}

function useMachine(ctx) {
  return useQuery({
    queryKey: [ID, 'machine'],
    queryFn: () => ctx.rest('/machine'),
    refetchInterval: MACHINE_POLL_MS,
    staleTime: MACHINE_POLL_MS - 1000,
    retry: 1
  })
}

function useNow() {
  const [now, setNow] = useState(() => Date.now())
  useEffect(() => {
    const timer = window.setInterval(() => setNow(Date.now()), 1000)
    return () => window.clearInterval(timer)
  }, [])
  return now
}

/* ------------------------------------------------------------------ *
 * rows                                                                *
 * ------------------------------------------------------------------ */

/** Nothing for the weight of an ordinary request. */
const weightBadge = e =>
  e.weight > 1 ? h('span', { className: 'hermes-ll-badge hermes-ll-tone-muted' }, 'weight ' + e.weight) : null

/** Only while the job gives way to the rest of the machine. */
const loweredBadge = e =>
  e.lowered && e.lowered.until == null
    ? h('span', { className: 'hermes-ll-badge hermes-ll-tone-warn' }, 'priority lowered')
    : null

function HolderRow({ entry: e, now }) {
  const phase = PHASE_LABEL[e.phase] ? e.phase : 'claimed'
  const running = phase !== 'claimed'
  const title = [
    e.agentId || e.agentLabel || '',
    e.cwd || '',
    e.opKey ? 'op: ' + e.opKey : ''
  ]
    .filter(Boolean)
    .join('\n')
  return jsxs('div', {
    className: 'hermes-ll-row',
    title,
    children: [
      h('span', { className: 'hermes-ll-dot', 'data-run': running, 'data-hold': !running, 'aria-hidden': true }),
      h('span', { className: 'hermes-ll-agent' }, agentName(e)),
      h('span', { className: 'hermes-ll-reason' }, e.reason || e.opKey || ''),
      weightBadge(e),
      loweredBadge(e),
      h('span', { className: 'hermes-ll-badge hermes-ll-tone-' + (running ? 'good' : 'warn') }, PHASE_LABEL[phase]),
      h('span', { className: 'hermes-ll-age' }, fmtAge(e.heldFor != null ? e.heldFor : now - (e.since || now)))
    ]
  })
}

function OfferRow({ entry: e, now }) {
  const expires = e.offerExpiresAt != null ? e.offerExpiresAt : e.startDeadline
  return jsxs('div', {
    className: 'hermes-ll-row',
    title: e.agentId || '',
    children: [
      h('span', { className: 'hermes-ll-dot', 'data-info': true, 'aria-hidden': true }),
      h('span', { className: 'hermes-ll-agent' }, agentName(e)),
      h('span', { className: 'hermes-ll-reason' }, e.reason || 'offered — claim it (offers expire)'),
      weightBadge(e),
      h('span', { className: 'hermes-ll-badge hermes-ll-tone-info' }, expires ? 'expires in ' + fmtAge(expires - now) : 'offered')
    ]
  })
}

function QueueRow({ entry: e, position }) {
  return jsxs('div', {
    className: 'hermes-ll-row',
    title: e.agentId || '',
    children: [
      h('span', { className: 'hermes-ll-badge hermes-ll-tone-muted' }, '#' + position),
      h('span', { className: 'hermes-ll-agent' }, agentName(e)),
      h('span', { className: 'hermes-ll-reason' }, e.reason || ''),
      weightBadge(e)
    ]
  })
}

function PausedRow({ entry: e }) {
  return jsxs('div', {
    className: 'hermes-ll-row',
    title: e.agentId || '',
    children: [
      h('span', { className: 'hermes-ll-agent' }, agentName(e)),
      h('span', { className: 'hermes-ll-reason' }, e.reason || ''),
      weightBadge(e),
      h('span', { className: 'hermes-ll-badge hermes-ll-tone-warn' }, 'paused, rejoin required')
    ]
  })
}

function SectionLabel({ children }) {
  return h('div', { className: 'hermes-ll-section' }, children)
}

function PoolCard({ pool, now }) {
  const used = pool.used || 0
  const cap = capOf(pool)
  const tone = poolTone(used, cap)
  const fixed = byCapacity(pool)
  const inUse = fixed ? `${used} of ${cap} in use${overBy(used, cap)}` : `${atOnce(pool)} at once, auto mode`
  const holders = pool.holders || []
  const offers = pool.offers || []
  const queue = pool.queue || []
  const paused = pool.paused || []
  const idle = !holders.length && !offers.length && !queue.length && !paused.length
  return jsxs('div', {
    className: 'hermes-ll-pool',
    children: [
      jsxs('div', { className: 'hermes-ll-pool-head', children: [
        h('span', { className: 'hermes-ll-pool-name' }, pool.pool),
        h('span', { className: 'hermes-ll-badge hermes-ll-tone-' + tone }, fixed ? `${used} / ${cap} in use${overBy(used, cap)}` : inUse)
      ] }),
      h('div', {
        className: 'hermes-ll-bar',
        role: 'progressbar',
        'aria-label': 'Capacity of pool ' + pool.pool,
        'aria-valuemin': 0,
        'aria-valuemax': cap,
        'aria-valuenow': Math.min(used, cap),
        'aria-valuetext': inUse,
        title: inUse
      }, h('div', {
        className: 'hermes-ll-bar-fill',
        'data-tone': tone,
        style: { width: (used < cap ? (used / cap) * 100 : used > 0 ? 100 : 0) + '%' }
      })),
      idle ? h('div', { className: 'hermes-ll-empty' }, fixed ? 'idle — full capacity available for heavy work' : 'idle') : null,
      holders.length ? h(SectionLabel, { children: 'Holders' }) : null,
      ...holders.map(e => h(HolderRow, { entry: e, now }, e.requestId)),
      offers.length ? h(SectionLabel, { children: 'Offers' }) : null,
      ...offers.map(e => h(OfferRow, { entry: e, now }, e.requestId)),
      queue.length ? h(SectionLabel, { children: 'Queue' }) : null,
      ...queue.map((e, i) => h(QueueRow, { entry: e, position: e.position != null ? e.position : i + 1 })),
      paused.length ? h(SectionLabel, { children: 'Paused' }) : null,
      ...paused.map(e => h(PausedRow, { entry: e }))
    ]
  })
}

function eventAgent(ev) {
  if (ev.entry) return agentName(ev.entry)
  return ev.targetAgent && ev.targetAgent !== '*' ? shortAgent(ev.targetAgent) : 'daemon'
}

function EventRow({ event: ev }) {
  const tone = EVENT_TONE[ev.type] || 'hermes-ll-tone-muted'
  const text = [ev.entry && ev.entry.reason, ev.outcome, ev.detail].filter(Boolean).join(' — ')
  return jsxs('div', { className: 'hermes-ll-evt', children: [
    h('span', { className: 'hermes-ll-evt-time', title: new Date(ev.ts).toLocaleString() }, fmtClock(ev.ts)),
    h('span', { className: 'hermes-ll-badge ' + tone }, String(ev.type || '?').replace(/_/g, ' ')),
    h('span', { className: 'hermes-ll-evt-agent', title: ev.targetAgent || '' }, eventAgent(ev)),
    text ? h('span', { className: 'hermes-ll-evt-text', title: text }, text) : null
  ] })
}

/* ------------------------------------------------------------------ *
 * status-bar chip                                                     *
 * ------------------------------------------------------------------ */

function LoadLockChip({ ctx }) {
  const query = useSnapshot(ctx)
  const error = query.isError ? query.error.message : null
  const pools = query.data && Array.isArray(query.data.pools) ? query.data.pools : null
  const text = error ? 'LL offline' : pools ? `LL ${totalsText(pools)}` : 'LL …'
  const tone = error ? 'bad' : worstTone(pools || [])
  const state =
    error ||
    (pools
      ? pools
          .map(p => {
            const q = (p.queue || []).length
            const use = byCapacity(p) ? `${p.used || 0}/${p.capacity || 0}${overBy(p.used || 0, p.capacity || 0)}` : `${atOnce(p)} auto`
            return `${p.pool} ${use}${q ? ` · ${q} queued` : ''}`
          })
          .join(' · ')
      : 'connecting to load-lock…')
  const tip = state + ' — click to open the Load Lock pane'
  return h(Tip, {
    label: tip,
    children: h('button', {
      type: 'button',
      className: 'hermes-ll-chip',
      'aria-label': `Load Lock: ${state}`,
      onClick: () => {
        if (typeof host.revealPane === 'function') host.revealPane(PANE_ID)
      },
      children: jsxs('span', { style: { display: 'inline-flex', alignItems: 'center', gap: 4 }, children: [
        h(StatusDot, { tone }),
        h('span', {}, text)
      ] })
    })
  })
}

/* ------------------------------------------------------------------ *
 * pane                                                                *
 * ------------------------------------------------------------------ */

function LoadLockPane({ ctx }) {
  const now = useNow()
  const snapQuery = useSnapshot(ctx)
  const machineQuery = useMachine(ctx)
  const eventsQuery = useEvents(ctx)
  const snap = snapQuery.data

  const error = snapQuery.isError ? snapQuery.error.message : null
  const pools = snap && Array.isArray(snap.pools) ? snap.pools : []
  const events = eventsQuery.data && Array.isArray(eventsQuery.data.events) ? eventsQuery.data.events : []
  const machine = machineQuery.data && machineQuery.data.ok ? machineQuery.data : null
  const mem = machine && machine.memory ? machine.memory : null
  const cpu = machine && machine.cpu ? machine.cpu : null
  const pressure = machine && machine.pressure ? machine.pressure : null
  let machineLabel = null
  if (cpu || mem) {
    machineLabel = [
      cpu && cpu.effectiveCores != null ? cpu.effectiveCores + ' cores' : null,
      mem && mem.effectiveLimitBytes != null ? fmtBytes(mem.effectiveLimitBytes) : null,
      pressure && pressure.loadPressure ? 'load ' + pressure.loadPressure : null,
      pressure && pressure.memPressure ? 'mem ' + pressure.memPressure : null
    ]
      .filter(Boolean)
      .join(' · ')
  }

  return jsxs('div', { className: 'hermes-ll-pane', children: [
    error
      ? h('div', { className: 'hermes-ll-error', role: 'alert' }, 'load-lock: ' + error)
      : null,
    jsxs('div', { className: 'hermes-ll-head', children: [
      h('span', { className: 'hermes-ll-title' }, 'Load Lock'),
      machineLabel
        ? h('span', {
          className: 'hermes-ll-machine',
          title: [machineLabel, pressure && pressure.note].filter(Boolean).join(' — ')
        }, machineLabel)
        : null,
      // A static label, not a ticking age: interval polls pause while the
      // window is unfocused (push invalidation still lands instantly), so an
      // age would both churn and cry wolf. Only a failing feed changes it.
      snapQuery.dataUpdatedAt
        ? h('span', {
          className: 'hermes-ll-updated',
          'data-stale': Boolean(error),
          title: 'last update ' + fmtClock(snapQuery.dataUpdatedAt)
        }, error ? 'offline' : 'live')
        : null
    ] }),
    !pools.length && !error
      ? h('div', { className: 'hermes-ll-empty' }, 'connecting to load-lock…')
      : null,
    jsxs('div', { className: 'hermes-ll-scroll', children: [
      ...pools.map(p => h(PoolCard, { pool: p, now }, p.pool)),
      jsxs('div', { className: 'hermes-ll-events', children: [
        h(SectionLabel, { children: 'Recent activity' }),
        events.length
          ? h('div', { className: 'hermes-ll-evt-list' }, events
            .slice()
            .reverse()
            .map(ev => h(EventRow, { event: ev }, ev.id)))
          : h('div', { className: 'hermes-ll-empty' }, 'no events yet — acquire a permit to see the flow')
      ] })
    ] })
  ] })
}

/* ------------------------------------------------------------------ *
 * plugin                                                              *
 * ------------------------------------------------------------------ */

export default {
  id: ID,
  name: 'Load Lock',
  description:
    'Live view of the machine-wide heavy-work budget: pool capacity, holders, offers and queue, plus an LL used/total status chip.',
  defaultEnabled: true,
  register(ctx) {
    const style = document.createElement('style')
    style.textContent = CSS
    document.head.append(style)
    ctx.onDispose(() => style.remove())

    // Push accelerator: the dashboard backend broadcasts a plugin event on
    // every daemon state change; invalidate the shared queries instantly.
    // Polling above remains the fallback (and the only path on hosts
    // without plugin events), so nothing breaks when the broadcast is a
    // no-op. Feature-detect: ctx.onEvent exists everywhere this half loads.
    ctx.onEvent?.('plugin.' + ID + '.state.changed', () => {
      queryClient.invalidateQueries({ queryKey: [ID] })
    })

    ctx.registerMany([
      {
        id: 'pane',
        area: PANES_AREA,
        title: 'Load Lock',
        // dock: adopt into the workspace's right edge (the Routines-pane
        // gesture) so the panel is a first-class tiling pane, visible by
        // default and draggable anywhere the user likes.
        data: { placement: 'main', dock: { pane: 'workspace', pos: 'right' }, width: '320px' },
        render: () => h(LoadLockPane, { ctx })
      },
      {
        id: 'chip',
        area: STATUSBAR_AREAS.right,
        order: 130,
        render: () => h(LoadLockChip, { ctx })
      },
      {
        id: 'open',
        area: PALETTE_AREA,
        data: {
          id: 'load-lock.open',
          label: 'Open Load Lock',
          keywords: ['load-lock', 'permits', 'capacity', 'builds', 'semaphore', 'pressure'],
          icon: icons.Cpu,
          run: () => {
            if (typeof host.revealPane === 'function') host.revealPane(PANE_ID)
          }
        }
      }
    ])
  }
}
