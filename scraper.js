const fs = require('fs')
const path = require('path')
const { pathToFileURL } = require('url')
const { spawnSync } = require('child_process')
const nodeFetch = require('node-fetch')
const fetchCookieModule = require('fetch-cookie')
require('events').EventEmitter.defaultMaxListeners = 50

const makeFetchCookie = fetchCookieModule.default || fetchCookieModule
const fetchWithCookies = makeFetchCookie(nodeFetch)

// --- CONFIGURATION ---
const HOURS = 6
const CACHE_MAX_AGE = 1000 * 60 * 60 * HOURS // ms

const IN_FILE = './links.txt'
const OUTPUT_HTML = './report.html'
const DATA_DIR = './data/'
const CACHE_DIR = DATA_DIR + 'cache/'
const HISTORY_FILE = DATA_DIR + 'history.json'
const STATE_FILE = DATA_DIR + 'state.json'
const HISTORY_MAX_SNAPSHOTS = 80
const TREND_WINDOW_DAYS = 7
const FORECAST_MIN_DAYS = 0.9 // history needed before predicting a sell-out
const CHANGES_KEEP_DAYS = 7

const FORCE = process.argv.includes('--force') // ignore the cache
const NOTIFY = process.argv.includes('--notify') // Windows notification when something changed

const HEADERS = {
    'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36',
    'Accept': 'text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8',
    'Accept-Language': 'el,en-US;q=0.8,en;q=0.7',
    'Cache-Control': 'max-age=0',
    'Upgrade-Insecure-Requests': '1'
}

// --- GENERIC HELPERS ---
const sleep = ms => new Promise(resolve => setTimeout(resolve, ms))

function readJson(file, fallback) {
    try { return JSON.parse(fs.readFileSync(file, 'utf-8')) } catch (e) { return fallback }
}

// windows-1253 fallback for runtimes without full ICU
function decodeGreek(buf) {
    let out = ''
    for (const b of buf) {
        if (b < 0x80) out += String.fromCharCode(b)
        else if (b === 0xA1) out += '\u0385'
        else if (b === 0xA2) out += '\u0386'
        else if (b >= 0xB8 && b <= 0xFE && b !== 0xBB && b !== 0xBD) out += String.fromCharCode(b + 0x2D0)
        else out += String.fromCharCode(b)
    }
    return out
}

function decodeBody(buf, contentType) {
    const head = buf.slice(0, 4096).toString('latin1')
    const m = (contentType || '').match(/charset=([\w-]+)/i) || head.match(/charset=["']?([\w-]+)/i)
    const charset = (m ? m[1] : 'utf-8').toLowerCase()
    if (charset === 'utf-8' || charset === 'utf8') return buf.toString('utf-8')
    try { return new TextDecoder(charset).decode(buf) } catch (e) { return decodeGreek(buf) }
}

async function fetchPage(url) {
    let lastErr
    for (let attempt = 0; attempt < 2; attempt++) {
        if (attempt > 0) await sleep(4000)
        try {
            const res = await fetchWithCookies(url, { headers: HEADERS, redirect: 'follow', timeout: 30000 })
            if (/queue-it\.net/i.test(res.url)) throw new Error('Site waiting room (queue) is active, try again later')
            if (!res.ok) throw new Error(`HTTP ${res.status}`)
            return decodeBody(await res.buffer(), res.headers.get('content-type'))
        } catch (e) { lastErr = e }
    }
    throw lastErr
}

// Returns the balanced {...} / [...] block starting at or after `from`
function sliceBalanced(str, from) {
    let i = from
    while (i < str.length && str[i] !== '{' && str[i] !== '[') i++
    const start = i
    let depth = 0, inStr = false, quote = ''
    for (; i < str.length; i++) {
        const c = str[i]
        if (inStr) {
            if (c === '\\') i++
            else if (c === quote) inStr = false
        } else if (c === '"' || c === "'") { inStr = true; quote = c }
        else if (c === '{' || c === '[') depth++
        else if (c === '}' || c === ']') { depth--; if (depth === 0) return str.slice(start, i + 1) }
    }
    return null
}

const ENTITIES = { nbsp: ' ', amp: '&', lt: '<', gt: '>', quot: '"', apos: "'", euro: '€', ndash: '–', mdash: '—' }
function htmlToText(html) {
    return (html || '')
        .replace(/<br\s*\/?>|<\/p>|<\/div>|<\/li>/gi, '\n')
        .replace(/<[^>]+>/g, '')
        .replace(/&#(\d+);/g, (_, n) => String.fromCodePoint(+n))
        .replace(/&(\w+);/g, (m, n) => ENTITIES[n] !== undefined ? ENTITIES[n] : m)
        .split('\n').map(l => l.replace(/\s+/g, ' ').trim()).filter(Boolean).join('\n')
}

function median(nums) {
    const s = [...nums].sort((a, b) => a - b)
    return s.length ? s[Math.floor(s.length / 2)] : null
}

function priceRange(prices) {
    const p = prices.filter(n => Number.isFinite(n) && n > 0)
    if (!p.length) return ''
    const lo = Math.min(...p), hi = Math.max(...p)
    return lo === hi ? `${lo}€` : `${lo}€ – ${hi}€`
}

// --- SITE PARSERS ---
// Every parser returns: { title, venue, priceRange, priceLists, priceText, perfs }
// perf: { id, dt: 'YYYY-MM-DDTHH:MM', status: 'available'|'soldout'|'inactive', free, total, pct, note }

function parseMore(html) {
    const m = html.match(/(?:bookingPanel\.init|scheduleDisplay\.initCalendar)\s*\(/)
    if (!m) throw new Error('No schedule data found in page')
    const raw = sliceBalanced(html, m.index + m[0].length)
    if (!raw) throw new Error('Schedule data is malformed')
    const json = JSON.parse(raw)

    const events = json.events || []
    const venues = {}
    for (const v of json.venues || []) venues[v.id] = v['venue-name']

    // more.com gives free seats + free %, so the hall capacity is derived per venue
    const derived = {}
    for (const e of events) {
        const pct = e['availability-percentage'], free = e.availability
        if (pct >= 20 && free > 0) (derived[e.venueId] = derived[e.venueId] || []).push(Math.round(free * 100 / pct))
    }
    const capacity = {}
    for (const id in derived) capacity[id] = median(derived[id])

    const perfs = events.map(e => {
        const total = capacity[e.venueId] || (e['availability-percentage'] > 0 ? Math.round(e.availability * 100 / e['availability-percentage']) : null)
        const perf = {
            id: String(e.eventId),
            dt: (e['event-date'] || '').slice(0, 16),
            status: e.isSoldout ? 'soldout' : (e.isBookingActive ? 'available' : 'inactive'),
            free: null, total, pct: null,
            note: htmlToText(e.inactiveBookingMsg || '')
        }
        if (perf.status === 'available') {
            perf.free = e.availability
            perf.pct = e['availability-percentage']
            if (perf.free === 0 && perf.pct === 0 && e['show-availability']) perf.status = 'soldout'
        }
        if (perf.status === 'soldout') { perf.free = 0; perf.pct = 0 }
        return perf
    })

    const priceLists = (json.pricelists || []).map((list, i) => ({
        name: list.name || '',
        items: (list.discounts || []).map(d => ({ label: d['discount-name'], price: d.price }))
    })).filter(l => l.items.length)

    // The per-event "prices" string is the range the site itself shows (excludes group tickets etc.)
    const shown = []
    for (const e of events) for (const x of (e.prices || '').match(/[\d.,]+(?=€)/g) || []) shown.push(parseFloat(x.replace(',', '.')))
    const all = priceLists.flatMap(l => l.items.map(i => i.price))

    const venueNames = [...new Set(events.map(e => venues[e.venueId]).filter(Boolean))]
    return {
        title: (json.plays && json.plays[0] && json.plays[0]['play-title'] || '').trim(),
        venue: venueNames.join(' / '),
        priceRange: priceRange(shown.length ? shown : all),
        priceLists, priceText: '',
        perfs
    }
}

function parseTicketServices(html) {
    const attr = (tag, name) => (tag.match(new RegExp("(?:^|\\s)" + name + "='([^']*)'")) || [])[1]
    const inner = (block, cls) => {
        const m = block.match(new RegExp("<span class='" + cls + "'>([\\s\\S]*?)</span>"))
        return m ? htmlToText(m[1]).replace(/\n/g, ' ') : ''
    }

    let avshows = {}
    const av = html.match(/var\s+avshows\s*=\s*/)
    if (av) {
        const raw = sliceBalanced(html, av.index + av[0].length)
        try { avshows = JSON.parse(raw) || {} } catch (e) { avshows = {} }
    }

    const title = htmlToText((html.match(/<h1>\s*<a[^>]*class='eventurl'[^>]*>([\s\S]*?)<\/a>/) || html.match(/<h1[^>]*>([\s\S]*?)<\/h1>/) || [])[1] || '').replace(/\n/g, ' ')
    const venue = inner(html, 'venuetitle')

    const perfs = []
    const seen = new Set()
    const liRe = /<li\b([^>]*\sdata-showid='\d+'[^>]*)>([\s\S]*?)<\/li>/g
    let m
    while ((m = liRe.exec(html))) {
        const tag = m[1], body = m[2]
        const id = attr(tag, 'data-showid'), date = attr(tag, 'data-date'), time = attr(tag, 'data-time') || '00:00'
        if (!id || !date || seen.has(id)) continue
        seen.add(id)

        const cls = ' ' + (attr(tag, 'class') || '') + ' '
        const avails = avshows[id] && avshows[id].avails
        let total = avails ? Number(avails.total) : null
        let free = avails ? Number(avails.free) : null
        if (!Number.isFinite(total) || total <= 0) total = null
        if (!Number.isFinite(free)) free = null
        if (free === null) {
            const left = body.match(/απομένουν:\s*(\d+)/)
            if (left) free = Number(left[1])
        }

        let status
        if (cls.includes(' soldout ')) status = 'soldout'
        else if (/class='buy'/.test(body)) status = free === 0 ? 'soldout' : 'available'
        else status = 'inactive'

        const custom = inner(body, 'customtitle')
        const expired = status === 'inactive' ? inner(body, 'expired') : ''
        const perf = { id, dt: `${date}T${time}`, status, free: null, total, pct: null, note: [custom !== title ? custom : '', expired].filter(Boolean).join(' · ') }
        if (status === 'available') {
            perf.free = free
            if (free !== null && total) perf.pct = Math.round(free * 100 / total)
            else {
                const rate = body.match(/avrate:\s*([\d.]+)/)
                if (rate) perf.pct = Math.round(parseFloat(rate[1]))
            }
        } else if (status === 'soldout') { perf.free = 0; perf.pct = 0 }
        perfs.push(perf)
    }
    if (!perfs.length && !title) throw new Error('No performances found in page')

    // Prices only exist as free text in the event description
    let priceText = ''
    const pm = html.match(/<p\b[^>]*>(?:(?!<\/p>)[\s\S])*?ΤΙΜ[ΕΈ]Σ(?:(?!<\/p>)[\s\S])*?<\/p>(\s*<p\b[^>]*>(?:(?!<\/p>)[\s\S])*?€(?:(?!<\/p>)[\s\S])*?<\/p>)*/i)
    if (pm) priceText = htmlToText(pm[0])
    const nums = (priceText.match(/\d+(?:[.,]\d+)?\s*(?=€)/g) || []).map(x => parseFloat(x.replace(',', '.')))

    return { title, venue, priceRange: priceRange(nums), priceLists: [], priceText, perfs }
}

const SITES = [
    { id: 'more', label: 'more.com', test: host => /(^|\.)more\.com$/.test(host), parse: parseMore },
    { id: 'ticketservices', label: 'ticketservices.gr', test: host => /(^|\.)ticketservices\.gr$/.test(host), parse: parseTicketServices }
]

function identify(url) {
    let u
    try { u = new URL(url) } catch (e) { return null }
    const site = SITES.find(s => s.test(u.hostname.toLowerCase()))
    if (!site) return null
    const slug = u.pathname.split('/').filter(Boolean).pop() || 'unknown'
    return { site, slug, key: `${site.id}_${slug}`.replace(/[^\w.-]/g, '_') }
}

// --- STATS / URGENCY ---
function localIso(date) {
    const p = n => String(n).padStart(2, '0')
    return `${date.getFullYear()}-${p(date.getMonth() + 1)}-${p(date.getDate())}T${p(date.getHours())}:${p(date.getMinutes())}`
}

function daysUntil(dt, now) {
    const [y, mo, d] = dt.slice(0, 10).split('-').map(Number)
    const today = new Date(now.getFullYear(), now.getMonth(), now.getDate())
    return Math.round((new Date(y, mo - 1, d) - today) / 86400000)
}

// Straight-line projection of the recent selling speed, for each date and for the whole run
function forecast(play, bookable, span, now) {
    let sold = 0, free = 0, filling = 0
    for (const p of bookable) {
        if (p.delta === undefined) continue
        sold -= p.delta
        free += p.free
        if (p.delta > -2) continue // one seat is noise
        const fullAt = play.fetchedAt + p.free / (-p.delta / span) * 86400000
        if (fullAt < new Date(p.dt).getTime()) {
            p.fullBy = localIso(new Date(Math.max(fullAt, now.getTime()))).slice(0, 10)
            filling++
        }
    }
    let sellOutIn = null
    if (sold >= 5) {
        const fullAt = play.fetchedAt + free / (sold / span) * 86400000
        const lastShow = new Date(bookable[bookable.length - 1].dt).getTime()
        if (fullAt < lastShow) sellOutIn = Math.max(1, Math.ceil((fullAt - now.getTime()) / 86400000))
    }
    return { sellOutIn, filling }
}

function computeStats(play, history, now) {
    const nowIso = localIso(now)
    play.perfs = play.perfs.filter(p => p.dt >= nowIso).sort((a, b) => a.dt.localeCompare(b.dt))
    const perfs = play.perfs

    const bookable = perfs.filter(p => p.status === 'available')
    const soldOut = perfs.filter(p => p.status === 'soldout')
    const knownTotals = perfs.map(p => p.total).filter(Boolean)
    const fallbackTotal = median(knownTotals)

    let free = 0, capacity = 0, countable = true
    for (const p of [...bookable, ...soldOut]) {
        const total = p.total || fallbackTotal
        if (p.status === 'available' && p.free === null) { countable = false; continue }
        if (!total) { if (p.status === 'available') countable = false; continue }
        free += p.free
        capacity += total
    }

    const s = {
        nTotal: perfs.length, nBookable: bookable.length, nSoldOut: soldOut.length,
        nInactive: perfs.length - bookable.length - soldOut.length,
        free: countable || free > 0 ? free : null,
        capacity: capacity || null,
        soldPct: capacity ? Math.round(100 - free * 100 / capacity) : (bookable.length ? null : (soldOut.length ? 100 : null)),
        nextBookable: bookable.length ? bookable[0].dt : null,
        lastBookable: bookable.length ? bookable[bookable.length - 1].dt : null,
        lastDate: perfs.length ? perfs[perfs.length - 1].dt : null,
        daysLeft: bookable.length ? daysUntil(bookable[bookable.length - 1].dt, now) : null,
        trend: null,
        forecast: null
    }

    // Selling speed: compare with an older snapshot of the same performances
    const snaps = (history[play.key] || []).filter(x => x.t <= play.fetchedAt - 3 * 3600000)
    if (snaps.length) {
        const windowStart = play.fetchedAt - TREND_WINDOW_DAYS * 86400000
        const base = snaps.find(x => x.t >= windowStart) || snaps[snaps.length - 1]
        let delta = 0, matched = 0
        for (const p of perfs) {
            const before = base.p[p.id]
            if (before === undefined || before === null || p.free === null) continue
            p.delta = p.free - before
            delta += p.delta
            matched++
        }
        const span = (play.fetchedAt - base.t) / 86400000
        if (matched) s.trend = { delta, days: Math.round(span * 10) / 10 }
        if (matched && span >= FORECAST_MIN_DAYS) s.forecast = forecast(play, bookable, span, now)
    }

    if (!bookable.length) {
        s.level = soldOut.length ? 'soldout' : 'none'
        s.reason = soldOut.length ? 'Every listed date is sold out' : 'No dates on sale'
    } else {
        const reasons = { now: [], soon: [] }
        if (s.soldPct !== null && s.soldPct >= 80) reasons.now.push(`${s.soldPct}% of all seats gone`)
        else if (s.soldPct !== null && s.soldPct >= 50) reasons.soon.push(`${s.soldPct}% of all seats gone`)
        if (s.daysLeft <= 7) reasons.now.push(s.daysLeft <= 0 ? 'last bookable date is today' : `last bookable date in ${s.daysLeft}d`)
        else if (s.daysLeft <= 21) reasons.soon.push(`last bookable date in ${s.daysLeft}d`)
        const sellOut = s.forecast && s.forecast.sellOutIn
        if (sellOut && sellOut <= 7) reasons.now.push(`sells out in ~${sellOut}d at this pace`)
        else if (sellOut && sellOut <= 21) reasons.soon.push(`sells out in ~${sellOut}d at this pace`)
        if (bookable.length <= 2) reasons.now.push(bookable.length === 1 ? 'only 1 date left with seats' : 'only 2 dates left with seats')
        s.level = reasons.now.length ? 'now' : (reasons.soon.length ? 'soon' : 'relaxed')
        s.reason = (reasons.now.length ? reasons.now : reasons.soon).join(' · ') || (s.soldPct !== null ? `${s.soldPct}% of all seats gone` : 'Seats available')
    }
    play.stats = s
    return play
}

// --- CHANGES SINCE THE PREVIOUS RUN ---
const LEVEL_NAMES = { now: 'Book now', soon: 'Book soon', relaxed: 'No rush', soldout: 'Sold out', none: 'Not on sale' }
const LEVEL_RANK = { now: 0, soon: 1, relaxed: 2 }

function shortDate(dt) {
    const d = new Date(dt)
    return d.toLocaleDateString('en-GB', { weekday: 'short', day: 'numeric', month: 'short' }).replace(',', '')
}

function dateList(dts) {
    const names = [...new Set([...dts].sort().map(shortDate))]
    return names.slice(0, 4).join(', ') + (names.length > 4 ? ` +${names.length - 4} more` : '')
}

// tone: 'bad' = harder to get a seat, 'good' = easier, '' = neutral
function diffPlay(before, play, nowIso) {
    const out = []
    const groups = { soldout: [], reopened: [], added: [], stopped: [], removed: [], moved: [] }
    const current = new Set()
    for (const p of play.perfs) {
        current.add(p.id)
        const old = before.perfs[p.id]
        if (!old) { groups.added.push(p.dt); continue }
        const [oldDt, oldStatus] = old
        if (oldDt !== p.dt) groups.moved.push(p.dt)
        if (oldStatus === p.status) continue
        if (p.status === 'soldout') groups.soldout.push(p.dt)
        else if (p.status === 'available') groups.reopened.push(p.dt)
        else if (oldStatus === 'available') groups.stopped.push(p.dt)
    }
    for (const id in before.perfs) {
        const [dt, status] = before.perfs[id]
        if (!current.has(id) && dt >= nowIso && status === 'available') groups.removed.push(dt)
    }

    const from = before.level, to = play.stats.level
    if (from !== to) {
        const a = LEVEL_RANK[from], b = LEVEL_RANK[to]
        const tone = to === 'soldout' || (a !== undefined && b !== undefined && b < a) ? 'bad' : (b !== undefined ? 'good' : '')
        out.push({ tone, text: `${LEVEL_NAMES[from]} → ${LEVEL_NAMES[to]} (${play.stats.reason})` })
    }
    const add = (list, tone, label) => {
        if (list.length) out.push({ tone, text: `${list.length} ${list.length === 1 ? 'date' : 'dates'} ${label}: ${dateList(list)}` })
    }
    add(groups.soldout, 'bad', 'sold out')
    add(groups.stopped, 'bad', 'no longer on sale')
    add(groups.removed, 'bad', 'no longer listed')
    add(groups.reopened, 'good', 'available again')
    add(groups.added, 'good', 'added')
    add(groups.moved, '', 'rescheduled')
    return out
}

// Compares with the state saved by the previous run and returns the changes found now
function trackChanges(plays, linkedKeys, state, now) {
    const nowIso = localIso(now)
    const found = []
    for (const play of plays) {
        const before = state.plays[play.key]
        if (before) {
            for (const c of diffPlay(before, play, nowIso)) found.push({ t: now.getTime(), title: play.title, url: play.url, ...c })
        }
        const perfs = {}
        for (const p of play.perfs) perfs[p.id] = [p.dt, p.status]
        state.plays[play.key] = { level: play.stats.level, perfs }
    }
    for (const key in state.plays) if (!linkedKeys.has(key)) delete state.plays[key]
    state.log = found.concat(state.log).filter(c => c.t >= now.getTime() - CHANGES_KEEP_DAYS * 86400000)
    state.lastRun = now.getTime()
    return found
}

function notify(title, lines) {
    if (process.platform !== 'win32') return
    // Text comes from web pages, so it goes through the environment and never into the script
    const script = `
        [void][Windows.UI.Notifications.ToastNotificationManager, Windows.UI.Notifications, ContentType = WindowsRuntime]
        $xml = [Windows.UI.Notifications.ToastNotificationManager]::GetTemplateContent([Windows.UI.Notifications.ToastTemplateType]::ToastText02)
        $text = $xml.GetElementsByTagName('text')
        [void]$text.Item(0).AppendChild($xml.CreateTextNode($env:TOAST_TITLE))
        [void]$text.Item(1).AppendChild($xml.CreateTextNode($env:TOAST_BODY))
        $xml.DocumentElement.SetAttribute('activationType', 'protocol')
        $xml.DocumentElement.SetAttribute('launch', $env:TOAST_LINK)
        $app = '{1AC14E77-02E7-4E5D-B744-2EB1AE5198B7}\\WindowsPowerShell\\v1.0\\powershell.exe'
        [Windows.UI.Notifications.ToastNotificationManager]::CreateToastNotifier($app).Show([Windows.UI.Notifications.ToastNotification]::new($xml))`
    const res = spawnSync('powershell.exe', ['-NoProfile', '-NonInteractive', '-EncodedCommand', Buffer.from(script, 'utf16le').toString('base64')], {
        env: { ...process.env, TOAST_TITLE: title, TOAST_BODY: lines.join('\n'), TOAST_LINK: pathToFileURL(path.resolve(OUTPUT_HTML)).href },
        windowsHide: true, timeout: 20000, encoding: 'utf-8'
    })
    if (res.error || res.status !== 0) console.log('Could not show the notification')
}

// --- REPORT TEMPLATE ---
const REPORT_HEAD = String.raw`<!DOCTYPE html>
<html lang="en">
<head>
<meta charset="UTF-8">
<meta name="viewport" content="width=device-width, initial-scale=1.0">
<title>Theatre availability</title>
<style>
:root {
    --bg: #111315; --panel: #1a1d21; --panel2: #20242a; --line: #2c3138; --text: #e6e8eb; --muted: #969ca6;
    --accent: #5ec4b6; --red: #e5484d; --orange: #f08c3a; --yellow: #e2c044; --green: #46a758; --grey: #4a4f57; --gone: #6b2a2d;
}
* { box-sizing: border-box; }
body { font-family: 'Segoe UI', system-ui, -apple-system, sans-serif; background: var(--bg); color: var(--text); margin: 0; padding: 24px; font-size: 14px; line-height: 1.4; }
header { display: flex; flex-wrap: wrap; align-items: baseline; gap: 6px 16px; margin-bottom: 14px; }
h1 { font-size: 22px; margin: 0; font-weight: 650; }
.stamp { color: var(--muted); font-size: 13px; }
.summary { display: flex; flex-wrap: wrap; gap: 8px; margin-bottom: 14px; }
.chip { background: var(--panel); border: 1px solid var(--line); border-radius: 999px; padding: 4px 12px; font-size: 13px; color: var(--muted); cursor: pointer; user-select: none; }
.chip b { color: var(--text); font-variant-numeric: tabular-nums; }
.chip.on { border-color: var(--accent); color: var(--text); }
.controls { display: flex; flex-wrap: wrap; gap: 10px; margin-bottom: 14px; align-items: center; }
.controls input, .controls select { background: var(--panel); color: var(--text); border: 1px solid var(--line); border-radius: 6px; padding: 7px 10px; font: inherit; }
.controls input { flex: 1 1 220px; max-width: 340px; }
.controls label { color: var(--muted); font-size: 13px; display: flex; gap: 6px; align-items: center; }
.wrap { overflow-x: auto; border: 1px solid var(--line); border-radius: 10px; background: var(--panel); }
table { width: 100%; border-collapse: collapse; min-width: 980px; }
th { text-align: left; font-size: 11px; letter-spacing: .06em; text-transform: uppercase; color: var(--muted); font-weight: 600; padding: 10px 14px; border-bottom: 1px solid var(--line); white-space: nowrap; }
td { padding: 12px 14px; border-bottom: 1px solid var(--line); vertical-align: top; }
tr.play { cursor: pointer; }
tr.play:hover { background: var(--panel2); }
tr.play.open { background: var(--panel2); }
tr.play.open td { border-bottom-color: transparent; }
tbody tr:last-child td { border-bottom: 0; }
.title { font-size: 16px; font-weight: 650; color: var(--text); text-decoration: none; }
.title:hover { color: var(--accent); text-decoration: underline; }
.sub { color: var(--muted); font-size: 12.5px; margin-top: 2px; }
.src { display: inline-block; font-size: 10.5px; letter-spacing: .04em; text-transform: uppercase; border: 1px solid var(--line); border-radius: 4px; padding: 0 5px; margin-right: 6px; color: var(--muted); }
.pill { display: inline-block; border-radius: 999px; padding: 2px 11px; font-weight: 650; font-size: 12.5px; white-space: nowrap; }
.pill.now { background: var(--red); color: #fff; }
.pill.soon { background: var(--orange); color: #1b1206; }
.pill.relaxed { background: #234a2c; color: #a9e2b4; }
.pill.soldout { background: var(--gone); color: #f3b9bb; }
.pill.none { background: var(--grey); color: #d7dae0; }
.num { font-variant-numeric: tabular-nums; }
.big { font-size: 16px; font-weight: 650; }
.bar { height: 6px; width: 130px; background: #33383f; border-radius: 3px; overflow: hidden; margin: 5px 0 3px; }
.bar i { display: block; height: 100%; }
.down { color: #ff8f8f; } .up { color: #8fd69c; }
.strip { display: flex; flex-wrap: wrap; gap: 3px; max-width: 330px; margin-top: 6px; }
.cell { width: 11px; height: 16px; border-radius: 2px; }
.nowrap { white-space: nowrap; }
tr.detail > td { background: #15181b; padding: 14px 18px 18px; }
.dgrid { display: flex; flex-wrap: wrap; gap: 24px; }
.dgrid > div { flex: 1 1 420px; min-width: 0; }
.dgrid > div.prices { flex: 0 1 300px; }
.dgrid h3 { margin: 0 0 8px; font-size: 11px; letter-spacing: .06em; text-transform: uppercase; color: var(--muted); font-weight: 600; }
table.perfs { min-width: 0; width: 100%; }
table.perfs td { padding: 5px 10px 5px 0; border-bottom: 1px dashed var(--line); vertical-align: middle; }
table.perfs .bar { width: 110px; margin: 0; }
.note { color: var(--muted); font-size: 12px; }
.plist { margin-bottom: 12px; }
.plist .pname { font-weight: 600; margin-bottom: 3px; font-size: 12.5px; }
.prow { display: flex; justify-content: space-between; gap: 14px; border-bottom: 1px dashed var(--line); padding: 3px 0; font-size: 13px; }
.prow span:first-child { color: var(--muted); }
.ptext { white-space: pre-line; color: var(--muted); font-size: 13px; }
.legend { display: flex; flex-wrap: wrap; gap: 6px 16px; margin-top: 12px; color: var(--muted); font-size: 12px; align-items: center; }
.legend span { display: inline-flex; align-items: center; gap: 5px; }
.errors { margin-top: 26px; border: 1px solid #7a2e31; background: #1d1213; border-radius: 10px; padding: 14px 18px; }
.errors h2 { margin: 0 0 10px; font-size: 14px; color: #ff8f8f; }
.errors a { color: #ffb3b3; font-family: Consolas, monospace; font-size: 12.5px; word-break: break-all; }
.errors div { margin-bottom: 8px; }
.errors small { display: block; color: var(--muted); }
.empty { padding: 30px; text-align: center; color: var(--muted); }
.controls .export { margin-left: auto; display: flex; gap: 12px; align-items: center; }
.controls .export label { white-space: nowrap; }
.controls .export input { flex: none; }
.controls button { background: var(--accent); color: #0d2421; border: 0; border-radius: 6px; padding: 8px 14px; font: inherit; font-weight: 650; cursor: pointer; }
.controls button:hover { filter: brightness(1.1); }
.changes { background: var(--panel); border: 1px solid var(--line); border-radius: 10px; padding: 12px 16px; margin-bottom: 14px; }
.changes h2 { margin: 0 0 6px; font-size: 14px; }
.changes h2 span { font-weight: 400; color: var(--muted); font-size: 12.5px; margin-left: 6px; }
.changes ul { margin: 0; padding: 0; list-style: none; }
.changes li { padding: 3px 0; font-size: 13px; }
.changes li a { color: var(--text); font-weight: 650; text-decoration: none; }
.changes li a:hover { color: var(--accent); }
.changes summary { cursor: pointer; color: var(--muted); font-size: 12.5px; margin-top: 8px; }
.changes .when { color: var(--muted); font-size: 12px; margin: 8px 0 2px; }
@page { size: A4 landscape; margin: 10mm; }
@media print {
    :root { --bg: #fff; --panel: #fff; --panel2: #fff; --line: #d5d8dc; --text: #15181b; --muted: #59606a; --accent: #15181b; --gone: #7d3236; --grey: #a4a9b1; }
    * { print-color-adjust: exact; -webkit-print-color-adjust: exact; }
    body { padding: 0; font-size: 11px; }
    .controls, .chip:not(.on), .changes details { display: none; }
    .wrap { overflow: visible; border: 0; }
    table { min-width: 0; }
    th, td { padding: 6px 8px; }
    .title { font-size: 13px; } .big { font-size: 13px; }
    .bar { background: #dfe2e6; width: 100px; }
    .strip { max-width: 250px; } .cell { width: 9px; height: 12px; }
    .down { color: #b3261e; } .up { color: #1f7a35; }
    tr.play, table.perfs tr, .plist, .changes li { break-inside: avoid; }
    tr.play.open { break-after: avoid; }
    tr.detail > td { background: #fff; }
    .dgrid { display: block; } .dgrid > div.prices { margin-top: 10px; max-width: 360px; }
    .errors { background: #fff; } .errors h2, .errors a { color: #b3261e; }
}
</style>
</head>
<body>
<header><h1>Theatre availability</h1><span class="stamp" id="stamp"></span></header>
<div id="changes"></div>
<div class="summary" id="summary"></div>
<div class="controls">
    <input id="q" type="search" placeholder="Filter by title or venue…">
    <label>Sort <select id="sort">
        <option value="urgency">Urgency</option>
        <option value="sold">% of seats gone</option>
        <option value="free">Seats left (fewest first)</option>
        <option value="next">Next bookable date</option>
        <option value="last">Closing soonest</option>
        <option value="speed">Selling fastest</option>
        <option value="title">Title</option>
    </select></label>
    <label>Site <select id="site"><option value="">All</option></select></label>
    <span class="export"><label><input type="checkbox" id="pdfall"> include every date</label><button id="pdf" type="button">Export PDF</button></span>
</div>
<div class="wrap"><table>
    <thead><tr><th>Play</th><th>Urgency</th><th>Seats left</th><th>Dates</th><th>Period</th><th>Prices</th></tr></thead>
    <tbody id="rows"></tbody>
</table></div>
<div class="legend">
    <span>Each block is one performance:</span>
    <span><i class="cell" style="background:var(--green)"></i>60%+ free</span>
    <span><i class="cell" style="background:var(--yellow)"></i>30–60%</span>
    <span><i class="cell" style="background:var(--orange)"></i>10–30%</span>
    <span><i class="cell" style="background:var(--red)"></i>under 10%</span>
    <span><i class="cell" style="background:var(--gone)"></i>sold out</span>
    <span><i class="cell" style="background:var(--grey)"></i>not on sale</span>
</div>
<div id="errors"></div>
<script>
var DATA = `

const REPORT_TAIL = String.raw`;
(function () {
    var LEVELS = { now: 'Book now', soon: 'Book soon', relaxed: 'No rush', soldout: 'Sold out', none: 'Not on sale' };
    var RANK = { now: 0, soon: 1, relaxed: 2, soldout: 3, none: 4 };
    var DAYS = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'];
    var MONTHS = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];
    var state = { q: '', sort: 'urgency', site: '', level: '', open: {}, openAll: false };

    function esc(s) { return String(s == null ? '' : s).replace(/[&<>"']/g, function (c) { return { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]; }); }
    function parse(dt) { var p = dt.split(/[-T:]/).map(Number); return new Date(p[0], p[1] - 1, p[2], p[3] || 0, p[4] || 0); }
    function fmtDate(dt, withYear) { if (!dt) return '—'; var d = parse(dt); return DAYS[d.getDay()] + ' ' + d.getDate() + ' ' + MONTHS[d.getMonth()] + (withYear ? ' ' + d.getFullYear() : ''); }
    function fmtNum(n) { return n == null ? '?' : n.toLocaleString('en-US'); }
    function color(p) {
        if (p.status === 'soldout') return 'var(--gone)';
        if (p.status !== 'available') return 'var(--grey)';
        if (p.pct == null) return '#5b8def';
        return p.pct < 10 ? 'var(--red)' : p.pct < 30 ? 'var(--orange)' : p.pct < 60 ? 'var(--yellow)' : 'var(--green)';
    }
    function perfLabel(p) {
        if (p.status === 'soldout') return 'Sold out';
        if (p.status !== 'available') return 'Not on sale';
        if (p.free == null) return p.pct == null ? 'Available' : p.pct + '% free';
        return fmtNum(p.free) + (p.total ? ' / ' + fmtNum(p.total) : '') + ' free' + (p.pct != null ? ' (' + p.pct + '%)' : '');
    }
    function trendHtml(t) {
        if (!t) return '';
        var per = t.days >= 1 ? Math.round(t.days) + 'd' : Math.max(1, Math.round(t.days * 24)) + 'h';
        if (t.delta === 0) return '<span class="note">no change in ' + per + '</span>';
        return '<span class="' + (t.delta < 0 ? 'down' : 'up') + '">' + (t.delta < 0 ? '▼ ' : '▲ ') + fmtNum(Math.abs(t.delta)) + '</span> <span class="note">in ' + per + '</span>';
    }
    function isOpen(p) { return state.openAll || state.open[p.key]; }
    function forecastHtml(s) {
        if (!s.forecast) return '';
        var f = s.forecast, h = '';
        if (f.sellOutIn) h += '<div class="sub down">sells out in ~' + f.sellOutIn + (f.sellOutIn === 1 ? ' day' : ' days') + '</div>';
        if (f.filling) h += '<div class="sub">' + f.filling + ' of ' + s.nBookable + ' dates filling up</div>';
        return h;
    }
    function speed(p) { var t = p.stats.trend; return t && t.days > 0 ? -t.delta / t.days : 0; }

    var SORTS = {
        urgency: function (a, b) { return RANK[a.stats.level] - RANK[b.stats.level] || (b.stats.soldPct || 0) - (a.stats.soldPct || 0) || (a.stats.daysLeft || 0) - (b.stats.daysLeft || 0); },
        sold: function (a, b) { return (b.stats.soldPct == null ? -1 : b.stats.soldPct) - (a.stats.soldPct == null ? -1 : a.stats.soldPct); },
        free: function (a, b) { return (a.stats.free == null ? 1e9 : a.stats.free) - (b.stats.free == null ? 1e9 : b.stats.free); },
        next: function (a, b) { return (a.stats.nextBookable || '9').localeCompare(b.stats.nextBookable || '9'); },
        last: function (a, b) { return (a.stats.lastBookable || '9').localeCompare(b.stats.lastBookable || '9'); },
        speed: function (a, b) { return speed(b) - speed(a); },
        title: function (a, b) { return a.title.localeCompare(b.title, 'el'); }
    };

    function rowHtml(p) {
        var s = p.stats, h = '';
        var strip = p.perfs.map(function (f) {
            return '<i class="cell" style="background:' + color(f) + '" title="' + esc(fmtDate(f.dt) + ' ' + f.dt.slice(11) + ' — ' + perfLabel(f)) + '"></i>';
        }).join('');
        var seats = s.nBookable === 0 ? '<span class="big num">0</span>'
            : '<span class="big num">' + fmtNum(s.free) + '</span>' + (s.capacity ? ' <span class="note num">of ' + fmtNum(s.capacity) + '</span>' : '');
        var barColor = s.soldPct == null ? 'var(--grey)' : s.soldPct >= 80 ? 'var(--red)' : s.soldPct >= 50 ? 'var(--orange)' : 'var(--green)';
        var counts = [s.nBookable + ' bookable'];
        if (s.nSoldOut) counts.push(s.nSoldOut + ' sold out');
        if (s.nInactive) counts.push(s.nInactive + ' not on sale');
        var period = s.nextBookable
            ? '<div class="nowrap">' + fmtDate(s.nextBookable) + ' → ' + fmtDate(s.lastBookable) + '</div><div class="sub">' + (s.daysLeft <= 0 ? 'ends today' : 'last seats in ' + s.daysLeft + ' days') + '</div>'
            : (s.lastDate ? '<div class="nowrap note">until ' + fmtDate(s.lastDate) + '</div>' : '<span class="note">—</span>');

        h += '<tr class="play' + (isOpen(p) ? ' open' : '') + '" data-key="' + esc(p.key) + '">';
        h += '<td><a class="title" href="' + esc(p.url) + '" target="_blank" rel="noopener">' + esc(p.title) + '</a><div class="sub"><span class="src">' + esc(p.siteLabel) + '</span>' + esc(p.venue) + '</div></td>';
        h += '<td><span class="pill ' + s.level + '">' + LEVELS[s.level] + '</span><div class="sub">' + esc(s.reason) + '</div></td>';
        h += '<td>' + seats + '<div class="bar" title="' + (s.soldPct == null ? 'unknown' : s.soldPct + '% of all seats gone') + '"><i style="width:' + (s.soldPct || 0) + '%;background:' + barColor + '"></i></div><div class="sub">' + (s.soldPct == null ? '' : '<span class="num">' + s.soldPct + '%</span> gone ') + trendHtml(s.trend) + '</div>' + forecastHtml(s) + '</td>';
        h += '<td><div class="note">' + counts.join(' · ') + '</div><div class="strip">' + strip + '</div></td>';
        h += '<td>' + period + '</td>';
        h += '<td class="nowrap">' + (esc(p.priceRange) || '<span class="note">—</span>') + '</td>';
        h += '</tr>';
        if (isOpen(p)) h += detailHtml(p);
        return h;
    }

    function detailHtml(p) {
        var rows = p.perfs.map(function (f) {
            var gone = f.status === 'available' && f.pct != null ? 100 - f.pct : (f.status === 'soldout' ? 100 : 0);
            var delta = f.delta ? '<span class="' + (f.delta < 0 ? 'down' : 'up') + ' num">' + (f.delta < 0 ? '▼ ' : '▲ ') + Math.abs(f.delta) + '</span>' : '';
            return '<tr><td class="nowrap">' + fmtDate(f.dt, true) + '</td><td class="num">' + f.dt.slice(11) + '</td>' +
                '<td><div class="bar"><i style="width:' + gone + '%;background:' + color(f) + '"></i></div></td>' +
                '<td class="num nowrap">' + perfLabel(f) + '</td><td class="nowrap">' + delta + (f.fullBy ? ' <span class="note">full ~' + fmtDate(f.fullBy) + '</span>' : '') + '</td><td class="note">' + esc(f.note) + '</td></tr>';
        }).join('');
        var prices = p.priceLists.map(function (l, i) {
            return '<div class="plist">' + (p.priceLists.length > 1 ? '<div class="pname">' + esc(l.name || 'Price list ' + (i + 1)) + '</div>' : '') +
                l.items.map(function (it) { return '<div class="prow"><span>' + esc(it.label) + '</span><span class="num">' + esc(it.price) + '€</span></div>'; }).join('') + '</div>';
        }).join('');
        if (p.priceText) prices += '<div class="ptext">' + esc(p.priceText) + '</div>';
        return '<tr class="detail"><td colspan="6"><div class="dgrid"><div><h3>Performances</h3>' +
            (rows ? '<table class="perfs">' + rows + '</table>' : '<span class="note">No upcoming performances listed.</span>') +
            '</div><div class="prices"><h3>Prices</h3>' + (prices || '<span class="note">Not listed</span>') + '</div></div></td></tr>';
    }

    function render() {
        var q = state.q.toLowerCase();
        var list = DATA.plays.filter(function (p) {
            return (!state.site || p.site === state.site) && (!state.level || p.stats.level === state.level) &&
                (!q || (p.title + ' ' + p.venue).toLowerCase().indexOf(q) !== -1);
        }).sort(SORTS[state.sort]);
        document.getElementById('rows').innerHTML = list.map(rowHtml).join('') || '<tr><td colspan="6" class="empty">Nothing to show.</td></tr>';

        var counts = {};
        DATA.plays.forEach(function (p) { counts[p.stats.level] = (counts[p.stats.level] || 0) + 1; });
        document.getElementById('summary').innerHTML = Object.keys(LEVELS).filter(function (l) { return counts[l]; }).map(function (l) {
            return '<span class="chip' + (state.level === l ? ' on' : '') + '" data-level="' + l + '"><b>' + counts[l] + '</b> ' + LEVELS[l].toLowerCase() + '</span>';
        }).join('');
    }

    document.getElementById('stamp').textContent = DATA.plays.length + ' plays · generated ' + DATA.generated;
    var sites = {};
    DATA.plays.forEach(function (p) { sites[p.site] = p.siteLabel; });
    document.getElementById('site').innerHTML += Object.keys(sites).map(function (k) { return '<option value="' + esc(k) + '">' + esc(sites[k]) + '</option>'; }).join('');
    document.getElementById('q').addEventListener('input', function (e) { state.q = e.target.value; render(); });
    document.getElementById('sort').addEventListener('change', function (e) { state.sort = e.target.value; render(); });
    document.getElementById('site').addEventListener('change', function (e) { state.site = e.target.value; render(); });
    document.getElementById('summary').addEventListener('click', function (e) {
        var chip = e.target.closest('.chip'); if (!chip) return;
        state.level = state.level === chip.dataset.level ? '' : chip.dataset.level; render();
    });
    document.getElementById('rows').addEventListener('click', function (e) {
        if (e.target.closest('a') || e.target.closest('tr.detail')) return;
        var tr = e.target.closest('tr.play'); if (!tr) return;
        state.open[tr.dataset.key] = !state.open[tr.dataset.key]; render();
    });
    document.getElementById('pdf').addEventListener('click', function () {
        var title = document.title;
        state.openAll = document.getElementById('pdfall').checked;
        document.title = 'Theatre availability ' + DATA.day; // becomes the suggested file name
        render();
        window.addEventListener('afterprint', function () { state.openAll = false; document.title = title; render(); }, { once: true });
        window.print();
    });

    function changeList(list) {
        return '<ul>' + list.map(function (c) {
            var cls = c.tone === 'bad' ? 'down' : c.tone === 'good' ? 'up' : '';
            return '<li><a href="' + esc(c.url) + '" target="_blank" rel="noopener">' + esc(c.title) + '</a> <span class="' + cls + '">' + esc(c.text) + '</span></li>';
        }).join('') + '</ul>';
    }
    if (DATA.previousRun) {
        var fresh = DATA.changes.filter(function (c) { return c.t === DATA.run; });
        var older = DATA.changes.filter(function (c) { return c.t !== DATA.run; });
        var stamp = function (t) { return new Date(t).toLocaleString('en-GB', { weekday: 'short', day: 'numeric', month: 'short', hour: '2-digit', minute: '2-digit' }); };
        var html = '<h2>What changed<span>since ' + stamp(DATA.previousRun) + '</span></h2>' + (fresh.length ? changeList(fresh) : '<div class="note">Nothing.</div>');
        if (older.length) {
            var times = older.map(function (c) { return c.t; }).filter(function (t, i, a) { return a.indexOf(t) === i; });
            html += '<details><summary>Earlier changes, last 7 days (' + older.length + ')</summary>' + times.map(function (t) {
                return '<div class="when">' + stamp(t) + '</div>' + changeList(older.filter(function (c) { return c.t === t; }));
            }).join('') + '</details>';
        }
        document.getElementById('changes').innerHTML = '<div class="changes">' + html + '</div>';
    }

    if (DATA.errors.length) {
        document.getElementById('errors').innerHTML = '<div class="errors"><h2>Failed links (' + DATA.errors.length + ')</h2>' + DATA.errors.map(function (x) {
            return '<div><a href="' + esc(x.url) + '" target="_blank" rel="noopener">' + esc(x.url) + '</a><small>' + esc(x.msg) + '</small></div>';
        }).join('') + '</div>';
    }
    render();
})();
</script>
</body>
</html>
`

// --- MAIN EXECUTION ---
;(async () => {
    if (!fs.existsSync(IN_FILE)) {
        fs.writeFileSync(IN_FILE, '# Paste more.com / ticketservices.gr event links under here, one per line\n', 'utf-8')
        console.log(`Created ${IN_FILE} - add your links there and run again.`)
        return
    }
    fs.mkdirSync(CACHE_DIR, { recursive: true })

    const links = [...new Set(fs.readFileSync(IN_FILE, 'utf-8').split(/\r?\n/).map(l => l.trim()).filter(l => /^https?:\/\//i.test(l)))]
    const history = readJson(HISTORY_FILE, {})
    const now = new Date()
    const state = Object.assign({ plays: {}, log: [], lastRun: null }, readJson(STATE_FILE, {}))
    const previousRun = state.lastRun
    const linkedKeys = new Set()
    const plays = []
    const errors = []
    let fetched = 0

    for (const url of links) {
        const info = identify(url)
        if (!info) {
            errors.push({ url, msg: 'Unsupported site (only more.com and ticketservices.gr links work)' })
            continue
        }
        linkedKeys.add(info.key)
        const cachePath = path.join(CACHE_DIR, info.key + '.json')
        let play = null

        if (!FORCE) {
            const cached = readJson(cachePath, null)
            if (cached && cached.url === url && now.getTime() - cached.fetchedAt < CACHE_MAX_AGE) play = cached
        }

        if (!play) {
            try {
                if (fetched > 0) await sleep(Math.random() * 3000 + 2000)
                fetched++
                console.log(`Loading ${url}`)
                const parsed = info.site.parse(await fetchPage(url))
                play = Object.assign({ key: info.key, site: info.site.id, siteLabel: info.site.label, url, fetchedAt: Date.now() }, parsed)
                if (!play.title) play.title = info.slug
                fs.writeFileSync(cachePath, JSON.stringify(play, null, 2), 'utf-8')

                const snapshot = { t: play.fetchedAt, p: {} }
                for (const p of play.perfs) snapshot.p[p.id] = p.free
                history[info.key] = (history[info.key] || []).concat(snapshot).slice(-HISTORY_MAX_SNAPSHOTS)
            } catch (e) {
                console.log(`  failed: ${e.message}`)
                errors.push({ url, msg: e.message })
                continue
            }
        }

        try {
            plays.push(computeStats(play, history, now))
        } catch (e) {
            errors.push({ url, msg: `Data error: ${e.message}` })
        }
    }

    fs.writeFileSync(HISTORY_FILE, JSON.stringify(history), 'utf-8')

    const changes = trackChanges(plays, linkedKeys, state, now)
    fs.writeFileSync(STATE_FILE, JSON.stringify(state), 'utf-8')

    const data = {
        generated: now.toLocaleString('en-GB', { hour12: false }), day: localIso(now).slice(0, 10),
        run: now.getTime(), previousRun, changes: state.log, plays, errors
    }
    const json = JSON.stringify(data).replace(/</g, '\\u003c').replace(/\u2028/g, '\\u2028').replace(/\u2029/g, '\\u2029')
    fs.writeFileSync(OUTPUT_HTML, REPORT_HEAD + json + REPORT_TAIL, 'utf-8')

    console.log(`\n${plays.length} plays written to ${OUTPUT_HTML} (${fetched} fetched, ${links.length - fetched - errors.filter(e => /Unsupported/.test(e.msg)).length} from cache), ${errors.length} failed.`)
    changes.forEach(c => console.log(`* ${c.title}: ${c.text}`))

    if (NOTIFY) {
        if (links.length && !plays.length) notify('Theatre check failed', ['None of the links could be loaded'])
        else if (changes.length) {
            const lines = changes.slice(0, 3).map(c => `${c.title}: ${c.text}`)
            if (changes.length > 3) lines.push(`+${changes.length - 3} more`)
            notify(`Theatre: ${changes.length} ${changes.length === 1 ? 'change' : 'changes'}`, lines)
        }
    }
})()
