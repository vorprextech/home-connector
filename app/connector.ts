/**
 * Links Home Assistant to the family's database. It only calls out. Plain Node 24, no packages.
 * States go up when they change. A ping on a channel with an unguessable name says that a command is waiting, and the
 * command itself is fetched with this connector's own key. If pings do not work, it looks every few seconds.
 */
import { createHash } from 'node:crypto'
import { readFileSync, writeFileSync } from 'node:fs'
import { pathToFileURL } from 'node:url'

export const VERSION = '1.5.4'
type Data = Record<string, unknown>
type Entity = { entity_id: string; state: string; attributes: Data; last_updated?: string }
type Command = { id: string; domain: string; service: string; data: Data }
type Link = { url: string; anon: string; key: string; topic: string }

/** A second lock on the door: whatever the database asks, nothing outside this list is ever done. */
const SERVICES: Record<string, string[]> = {
  light: ['turn_on', 'turn_off'], switch: ['turn_on', 'turn_off'], fan: ['turn_on', 'turn_off', 'set_percentage'], media_player: ['turn_on', 'turn_off'],
  climate: ['turn_on', 'turn_off', 'set_temperature', 'set_hvac_mode', 'set_fan_mode'], scene: ['turn_on'], script: ['turn_on'], automation: ['trigger'],
}
const FIELDS = ['entity_id', 'brightness_pct', 'color_temp_kelvin', 'percentage', 'temperature', 'hvac_mode', 'fan_mode']
/** The music on the family's tablet, as its Home Assistant app reports it. Home Assistant has no player for it, so this one is made here. */
export const MUSIC = 'media_player.rumah_kita_music'
const APPS = ['com.spotify.music', 'com.google.android.apps.youtube.music']
const PRESS: Record<string, string> = { media_play: 'play', media_pause: 'pause', media_next_track: 'next', media_previous_track: 'previous' }
/** Turning the music on at a percentage sets the tablet's volume. */
const loudness = (c: Command) => (c.service === 'turn_on' && typeof c.data?.percentage === 'number' && c.data.percentage >= 0 && c.data.percentage <= 100 ? c.data.percentage : null)
/** Turning it on without one asks the tablet to report now, because by itself that can take a quarter of an hour. */
const fresh = (c: Command) => c.service === 'turn_on' && !!c.data && Object.keys(c.data).join() === 'entity_id'
const musical = (c: Command) => c.domain === 'media_player' && !!c.data && (loudness(c) != null ? Object.keys(c.data).sort().join() === 'entity_id,percentage' : (fresh(c) || Object.hasOwn(PRESS, c.service)) && Object.keys(c.data).join() === 'entity_id') && [c.data.entity_id].flat().join() === MUSIC
export const permitted = (c: Command) => musical(c) || Object.hasOwn(SERVICES, c.domain) && SERVICES[c.domain].includes(c.service) && !!c.data && Object.keys(c.data).every(k => FIELDS.includes(k))
  && ![c.data.entity_id].flat().includes(MUSIC) && [c.data.entity_id].flat().every(i => typeof i === 'string' && i.startsWith(`${c.domain}.`)) && [c.data.entity_id].flat().length > 0

/** `null` sends every device of that kind. A list sends only those device classes. */
const SHARED: Record<string, string[] | null> = { light: null, switch: null, fan: null, media_player: null, climate: null, scene: null, script: null, automation: null, lock: null, binary_sensor: ['door', 'window', 'garage_door', 'opening', 'moisture'], sensor: ['temperature', 'humidity'] }
const ATTRIBUTES = ['friendly_name', 'device_class', 'unit_of_measurement', 'brightness', 'color_temp_kelvin', 'min_color_temp_kelvin', 'max_color_temp_kelvin', 'supported_color_modes', 'percentage', 'temperature', 'current_temperature', 'min_temp', 'max_temp', 'hvac_modes', 'fan_mode', 'fan_modes']
type Registered = { entity_id: string; area_id: string | null; device_id: string | null; hidden_by: string | null; entity_category: string | null }

export function shareable(e: Entity, r?: Registered) {
  const domain = e.entity_id.split('.')[0], classes = SHARED[domain]
  if (!Object.hasOwn(SHARED, domain) || r?.hidden_by || r?.entity_category) return false
  if (classes && !classes.includes(String(e.attributes.device_class))) return false
  // A group only repeats devices that are sent on their own.
  return domain === 'scene' || !Array.isArray(e.attributes.entity_id)
}
export const trim = (e: Entity, area: string | null) => ({ entity_id: e.entity_id, state: e.state, area, attributes: Object.fromEntries((e.entity_id === MUSIC ? ['app', 'title', 'artist', 'media_id', 'volume', 'heard'] : ATTRIBUTES).flatMap(k => (e.attributes[k] == null ? [] : [[k, e.attributes[k]]]))) })

/**
 * What is playing, from the tablet's "Media session" and "Last notification" sensors. Only the two music apps are read:
 * a video, a message or anything else on the tablet stays there. A new song can reach the notification first.
 */
export function nowPlaying(session?: Entity, note?: Entity, before?: Entity): Entity {
  if (!session) return { entity_id: MUSIC, state: 'unavailable', attributes: {} }
  const a = session.attributes, text = (x: unknown) => (typeof x === 'string' && x ? x.slice(0, 200) : undefined)
  const open = APPS.filter(p => text(a[`title_${p}`]) && !['None', 'Stopped', 'Error'].includes(String(a[`playback_state_${p}`]))), going = (p: string) => a[`playback_state_${p}`] !== 'Paused'
  const app = open.find(going) ?? open.find(p => p === before?.attributes.app) ?? open[0]
  if (!app || session.state === 'unavailable') return { entity_id: MUSIC, state: 'off', attributes: {} }
  const n = note?.attributes, newer = n?.package === app && text(n['android.title']) && Date.parse(note!.last_updated ?? '') > Date.parse(session.last_updated ?? '') && n['android.title'] !== a[`title_${app}`]
  return { entity_id: MUSIC, state: going(app) ? 'playing' : 'paused', attributes: newer ? { app, title: text(n!['android.title']), artist: text(n!['android.text']) } : { app, title: text(a[`title_${app}`]), artist: text(a[`artist_${app}`]), media_id: text(a[`media_id_${app}`]) } }
}

/** The tablet's music volume in steps of its own, from its "Volume level music" sensor. Null while that is switched off. */
export function volumeOf(e?: Entity) {
  const now = Number(e?.state), max = Number(e?.attributes.max)
  return e && max > 0 && now >= 0 && now <= max ? { max, percent: Math.round((now / max) * 100) } : null
}

/** What the family app needs to draw the home as it is in NextFloor. Notes, Bluetooth tags, cameras and settings stay behind. */
const DRAWN: Record<string, string[]> = {
  rooms: ['id', 'name', 'area_id', 'points', 'floor_material', 'floor_color', 'floor_direction', 'wall_material', 'wall_splits', 'wall_thickness', 'wall_heights', 'floor_offset', 'ceiling'],
  openings: ['id', 'room_id', 'edge', 'offset', 'wall', 'width', 'type', 'sill', 'height', 'hinge', 'leaves', 'swing', 'style', 'panes', 'opens', 'open_angle', 'color'],
  furniture: ['id', 'type', 'x', 'z', 'rotation', 'tilt_x', 'tilt_z', 'w', 'd', 'h', 'variant', 'name', 'entity', 'fan_entity', 'color', 'material', 'mesh', 'mount_y', 'ceiling_y', 'mirror', 'stair', 'tilt', 'upright'],
  placements: ['entity_id', 'x', 'z', 'y', 'mount', 'rotation', 'tilt', 'color', 'mesh', 'name'],
  walls: ['id', 'a', 'b', 'thickness', 'height', 'height_end', 'bottom', 'bottom_end'],
}
const FLOOR = ['id', 'name', 'elevation', 'height', 'cut_height', 'layer']
const SETTINGS = ['wall_exterior', 'wall_interior', 'wall_paint_outside', 'wall_paint_inside', 'door_color', 'furniture_colors', 'north']
const pick = (o: Data, keys: string[]) => Object.fromEntries(keys.flatMap(k => (o?.[k] == null ? [] : [[k, o[k]]])))
export const drawing = (b: Data) => ({
  settings: pick(b.settings as Data, SETTINGS),
  floors: ((b.floors ?? []) as Data[]).map(f => ({ ...pick(f, FLOOR), ...Object.fromEntries(Object.entries(DRAWN).map(([k, keys]) => [k, ((f[k] ?? []) as Data[]).map(x => pick(x, keys))])) })),
})
/** Models over this size in all stay behind, and are drawn as boxes. */
const PIECE = 500_000, ROOM = 30_000_000

/** The fingerprint of the one set of routine changes this version may make. Anything else in the database is refused, and the set is only ever made once. */
export const APPROVED = 'c7278db785c96ccfe7ae128617a6a5a2819109515c2afc1d4ab15c051172bd8d'
type Routine = { kind: 'automation' | 'script'; id: string }
type Changes = {
  /** The white and the brightness that the family chose for each lamp. */
  white?: Record<string, { color_temp_kelvin: number; brightness: number }>
  /** Routines that start by putting these lamps back to their white. */
  routines?: (Routine & { lamps: string[]; brightness: boolean; /** Lights and plugs that it also switches on. */ on?: string[] })[]
  /** A device that no routine may switch off by itself, because the power point that feeds it is switched off instead. `also` are other names it goes by, such as its group and room, which are only reported. */
  spare?: { entity: string; power: string; also: string[] }
  /** Light strips that stay dark, yet say they are on, when they are switched on with the same colour and brightness as last time. These routines first switch them on plainly, then set a slightly different light, so that the routine's own light always counts as a change. */
  rouse?: (Routine & { lights: Record<string, Data> })[]
}
/** Takes one device out of every "turn off" step. Steps that switch it on, and its place in conditions, stay. A step that was only for this device is switched off, not removed. */
export function spared(v: any, entity: string): any {
  if (Array.isArray(v)) return v.map(x => spared(x, entity))
  if (!v || typeof v !== 'object') return v
  const step = Object.fromEntries(Object.entries(v).map(([k, x]) => [k, spared(x, entity)])) as any
  if (!/\.turn_off$/.test(String(v.action ?? v.service ?? ''))) return step
  let gone = false, left = 0
  for (const at of [step, step.target, step.data]) {
    if (!at || typeof at !== 'object') continue
    if (at.entity_id != null) {
      const ids = (Array.isArray(at.entity_id) ? at.entity_id : String(at.entity_id).split(',').map(i => i.trim())) as string[], keep = ids.filter(i => i !== entity)
      if (keep.length < ids.length) { gone = true; if (keep.length) at.entity_id = keep }
      left += keep.length
    }
    for (const k of ['area_id', 'device_id', 'floor_id', 'label_id']) if (at[k]?.length) left++
  }
  if (!gone) return step
  if (left) { for (const at of [step, step.target, step.data]) if (at && [at.entity_id].flat().every((i: unknown) => i === entity)) delete at.entity_id; return step }
  return { ...v, enabled: false }
}
const MARK = 'Back to white', ALSO = 'Also on', ROUSE = 'Wake the light strips'
/** Makes the approved edits. Everything else in a routine stays as it was. Doing it twice changes nothing more. Returns what happened to each. */
export async function makeChanges(body: string, web: string, token: string, approved = APPROVED) {
  if (createHash('sha256').update(body).digest('hex') !== approved) throw new Error('These changes are not the approved ones')
  const { white = {}, routines = [], spare, rouse } = JSON.parse(body) as Changes, done: Record<string, unknown> = {}
  const call = async (path: string, data?: Data) => {
    const r = await fetch(`${web}/api/${path}`, { method: data ? 'POST' : 'GET', headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' }, body: data && JSON.stringify(data), signal: AbortSignal.timeout(60_000) })
    if (r.status === 404 && !data) return null
    if (!r.ok) throw new Error(`Home Assistant answered ${r.status} for ${path.split('?')[0]}: ${(await r.text()).slice(0, 200)}`)
    return await r.json() as any
  }
  const edit = async ({ kind, id }: Routine, change: (now: any) => any) => {
    const path = `${kind}/config/${id}`, now = await call(`config/${path}`)
    if (!now) return 'not found'
    const next = change(now)
    if (JSON.stringify(now) === JSON.stringify(next)) return 'no change needed'
    await call(`config/${path}`, next)
    return 'changed'
  }
  for (const r of routines) {
    let own = false
    done[r.id] = await edit(r, now => {
      const key = r.kind === 'script' ? 'sequence' : now.actions ? 'actions' : 'action', steps = [now[key] ?? []].flat().filter((x: any) => x?.alias !== MARK && x?.alias !== ALSO)
      own = /"(color_temp_kelvin|color_temp|kelvin|hs_color|rgb_color|xy_color|color_name)"/.test(JSON.stringify(steps))
      const first = r.lamps.flatMap(i => { const w = white[i]; return w ? [{ alias: MARK, action: 'light.turn_on', continue_on_error: true, target: { entity_id: i }, data: r.brightness ? w : { color_temp_kelvin: w.color_temp_kelvin } }] : [] })
      const also = ['light', 'switch'].flatMap(d => { const ids = (r.on ?? []).filter(i => i.startsWith(`${d}.`)); return ids.length ? [{ alias: ALSO, action: `${d}.turn_on`, continue_on_error: true, target: { entity_id: ids } }] : [] })
      return { ...now, [key]: [...first, ...steps, ...also] }
    })
    if (own) done[`${r.id} note`] = 'also sets a colour itself'
  }
  if (rouse) {
    for (const r of rouse) done[r.id] = await edit(r, now => {
      const key = r.kind === 'script' ? 'sequence' : now.actions ? 'actions' : 'action', on = (entity_id: string | string[], data?: Data) => ({ alias: ROUSE, action: 'light.turn_on', continue_on_error: true, target: { entity_id }, ...(data && { data }) })
      return { ...now, [key]: [on(Object.keys(r.lights)), { alias: ROUSE, delay: { milliseconds: 500 } }, ...Object.entries(r.lights).map(([i, light]) => on(i, light)), ...[now[key] ?? []].flat().filter((x: any) => x?.alias !== ROUSE)] }
    })
    // Any other routine that names the strips is only reported.
    const strips = [...new Set(rouse.flatMap(r => Object.keys(r.lights)))]
    for (const e of (await call('states') ?? []) as Entity[]) {
      const [kind, name] = e.entity_id.split('.'), id = kind === 'script' ? name : String(e.attributes.id ?? '')
      if ((kind !== 'automation' && kind !== 'script') || rouse.some(r => r.kind === kind && r.id === id)) continue
      const text = id ? JSON.stringify(await call(`config/${kind}/config/${id}`) ?? '') : ''
      if (!text) done[e.entity_id] = 'cannot be read'
      else if (strips.some(i => text.includes(`"${i}"`))) done[e.entity_id] = `names them${/"(color_temp_kelvin|color_temp|kelvin|hs_color|rgb_color|xy_color|color_name|brightness|brightness_pct)"/.test(text) ? ', sets a light' : ''}${/turn_on|toggle/.test(text) ? ', switches on' : ''}`
    }
  }
  if (spare) {
    const all = (await call('states') ?? []) as Entity[]
    for (const e of all) {
      const [kind, name] = e.entity_id.split('.')
      if (kind !== 'automation' && kind !== 'script') continue
      const id = kind === 'script' ? name : String(e.attributes.id ?? '')
      if (!id) { done[e.entity_id] = 'cannot be read'; continue }
      let seen = ''
      const how = await edit({ kind, id }, now => {
        const next = spared(now, spare.entity), text = JSON.stringify(now), others = spare.also.filter(i => text.includes(`"${i}"`))
        seen = [...(text.includes(`"${spare.entity}"`) ? ['names it'] : []), ...others.map(i => `uses ${i}`), ...(text.includes('"device_id"') ? ['has device steps'] : [])].join(', ')
        // Without its power point in the same routine it would stay on, so that one is left for a person to decide.
        if (JSON.stringify(next) !== text && !text.includes(`"${spare.power}"`)) { seen += ', left alone: its power point is not in it'; return now }
        return next
      })
      if (how === 'not found') done[e.entity_id] = 'cannot be read'
      else if (how === 'changed' || seen) done[e.entity_id] = [how, seen].filter(Boolean).join(': ')
    }
  }
  return done
}

const pause = (ms: number) => new Promise(r => setTimeout(r, ms))
class Refused extends Error {}
async function rpc(l: { url: string; anon: string }, name: string, body: object) {
  const r = await fetch(`${l.url}/rest/v1/rpc/${name}`, { method: 'POST', headers: { apikey: l.anon, 'content-type': 'application/json' }, body: JSON.stringify(body), signal: AbortSignal.timeout(15_000) })
  const text = await r.text()
  if (r.ok) return text ? JSON.parse(text) : null
  let why = `The database answered ${r.status}`
  try { why = JSON.parse(text).message ?? why } catch { /* not JSON */ }
  throw r.status === 401 || r.status === 403 ? new Refused(why) : new Error(why)
}
/** The link code holds the database's address, its publishable key and a one-time code. */
export function readCode(code: string) {
  try {
    const { u, k, c } = JSON.parse(Buffer.from(code.trim(), 'base64url').toString()) as Record<string, string>
    if (/^https?:\/\/[^/]+$/.test(u) && k && c) return { url: u, anon: k, code: c }
  } catch { /* fall through */ }
  throw new Error('That link code is not complete. Copy it again from the family app')
}
export async function claim(code: string): Promise<Link> {
  const { url, anon, code: once } = readCode(code), got = await rpc({ url, anon }, 'bridge_claim', { code: once })
  return { url, anon, key: got.key, topic: got.topic }
}

export function run(o: { ha: string; /** Home Assistant's web address, for furniture models. */ web?: string; token: string; link: Link; log?: (s: string) => void; pollMs?: number; /** How often to ask the tablet for a new song. */ askMs?: number; /** The one-time routine changes, and whether they were made. */ changes?: { made: () => boolean; remember: () => void; approved?: string } }) {
  const log = o.log ?? console.log, l = o.link
  const states = new Map<string, Entity>(), changed = new Set<string>(), waiting = new Map<number, { ok: (v: unknown) => void; fail: (e: Error) => void }>()
  let registry = new Map<string, Registered>(), devices = new Map<string, string | null>(), results: { id: string; error: string | null }[] = []
  let ha: WebSocket | null = null, online = false, id = 0, stopped = false, everything = true, busy = false, again = false, last = 0, failures = 0, joined = false, soon: NodeJS.Timeout | undefined, reread: NodeJS.Timeout | undefined

  // Home Assistant
  const ask = (m: Data) => new Promise<any>((ok, fail) => {
    if (ha?.readyState !== WebSocket.OPEN) return fail(new Error('Home Assistant is not reachable'))
    const n = ++id, late = setTimeout(() => { waiting.delete(n); fail(new Error('Home Assistant did not answer in time')) }, 10_000)
    waiting.set(n, { ok: v => { clearTimeout(late); ok(v) }, fail: e => { clearTimeout(late); fail(e) } })
    ha.send(JSON.stringify({ id: n, ...m }))
  })
  async function readAll() {
    const [es, ds, all] = await Promise.all([ask({ type: 'config/entity_registry/list' }), ask({ type: 'config/device_registry/list' }), ask({ type: 'get_states' })])
    registry = new Map((es as Registered[]).map(e => [e.entity_id, e]))
    devices = new Map((ds as { id: string; area_id: string | null }[]).map(d => [d.id, d.area_id]))
    states.clear()
    for (const e of all as Entity[]) states.set(e.entity_id, e)
    listenIn()
    everything = true
  }
  const area = (entity: string) => { const r = registry.get(entity); return r?.area_id ?? (r?.device_id ? devices.get(r.device_id) ?? null : null) }
  const wake = () => { soon ??= setTimeout(() => { soon = undefined; void sync() }, 150) }
  /** The tablet that plays the family's music, named in their database. Nobody else's phone is ever read. */
  let player: string | null = null
  function listenIn() {
    if (!player) return
    const before = states.get(MUSIC), volume = volumeOf(states.get(`sensor.${player}_volume_level_music`)), now = nowPlaying(states.get(`sensor.${player}_media_session`), states.get(`sensor.${player}_last_notification`), before)
    if (volume) now.attributes.volume = volume.percent
    // Which of the tablet's sensors are on and when they last spoke, to find out why a song is missing. No names of anything.
    const session = states.get(`sensor.${player}_media_session`), note = states.get(`sensor.${player}_last_notification`)
    now.attributes.heard = { session: session && [session.state, session.attributes.total_media_session_count ?? null, session.last_updated ?? null], music: APPS.map(p => session?.attributes[`playback_state_${p}`] ?? null), note: note && [APPS.includes(String(note.attributes.package)), note.last_updated ?? null], volume: !!volume }
    if (JSON.stringify(before) === JSON.stringify(now)) return
    states.set(MUSIC, now); changed.add(MUSIC); wake()
  }
  async function findPlayer() {
    try { const p = await rpc(l, 'bridge_music', { key: l.key }) as string | null; if (p === player) return; player = p; if (!p && states.delete(MUSIC)) { everything = true; wake() } listenIn() } catch { /* asked again in five minutes */ }
  }
  const tellTablet = (message: string, data: Data = {}) => ask({ type: 'call_service', domain: 'notify', service: `mobile_app_${player}`, service_data: { message, data: { ...data, ttl: 0, priority: 'high' } } })
  /**
   * A new song on the tablet is reported at once only while its "Last notification" sensor follows the music apps. Without that
   * it can take a quarter of an hour, so ask while something plays. Google delivers 500 messages a day to a device, so stop well before.
   */
  let day = '', asked = 0
  function keepAsking() {
    const today = new Date().toISOString().slice(0, 10)
    if (today !== day) { day = today; asked = 0 }
    if (!online || !player || states.get(MUSIC)?.state !== 'playing' || asked >= 300 || APPS.includes(String(states.get(`sensor.${player}_last_notification`)?.attributes.package))) return
    asked++; void tellTablet('command_update_sensors').catch(() => {})
  }
  const following = setInterval(keepAsking, o.askMs ?? 60_000)
  async function press(c: Command) {
    const app = states.get(MUSIC)?.attributes.app, percent = loudness(c), volume = volumeOf(states.get(`sensor.${player}_volume_level_music`))
    if (percent != null) {
      if (!volume) throw new Error('The tablet does not share its volume')
      return tellTablet('command_volume_level', { media_stream: 'music_stream', command: Math.round((percent / 100) * volume.max) })
    }
    if (player && fresh(c)) return tellTablet('command_update_sensors')
    if (!player || !app) throw new Error('No music is open on the tablet')
    await tellTablet('command_media', { media_command: PRESS[c.service], media_package_name: app })
    setTimeout(() => void tellTablet('command_update_sensors').catch(() => {}), 1500)
  }
  async function followHome() {
    for (let wait = 1000; !stopped; wait = Math.min(wait * 2, 60_000)) {
      await new Promise<void>(closed => {
        const ws = (ha = new WebSocket(o.ha))
        ws.onmessage = async ({ data }) => {
          const m = JSON.parse(String(data))
          if (m.type === 'auth_required') ws.send(JSON.stringify({ type: 'auth', access_token: o.token }))
          else if (m.type === 'auth_invalid') log('Home Assistant did not accept this connector')
          else if (m.type === 'auth_ok') {
            try {
              await Promise.all(['state_changed', 'entity_registry_updated', 'device_registry_updated'].map(event_type => ask({ type: 'subscribe_events', event_type })))
              await readAll()
              online = true; wait = 1000; log(`Connected to Home Assistant, ${[...states.values()].filter(e => shareable(e, registry.get(e.entity_id))).length} devices shared`); wake(); void sharePlan(); void change(); void findPlayer()
            } catch (e) { log(`Home Assistant: ${(e as Error).message}`); ws.close() }
          } else if (m.type === 'result') {
            const w = waiting.get(m.id); waiting.delete(m.id)
            if (m.success) w?.ok(m.result); else w?.fail(new Error(m.error?.message ?? 'Home Assistant refused'))
          } else if (m.type === 'event' && m.event.event_type === 'state_changed') {
            const { entity_id, new_state } = m.event.data
            if (!new_state) { states.delete(entity_id); everything = true; return wake() }
            const before = states.get(entity_id), r = registry.get(entity_id)
            states.set(entity_id, new_state)
            if (player && entity_id.startsWith(`sensor.${player}_`)) listenIn()
            if (shareable(new_state, r) && (!before || JSON.stringify(trim(before, null)) !== JSON.stringify(trim(new_state, null)))) { changed.add(entity_id); wake() }
          } else if (m.type === 'event') { clearTimeout(reread); reread = setTimeout(() => void readAll().then(wake, () => {}), 2000) }
        }
        ws.onerror = () => {}
        ws.onclose = () => closed()
      })
      for (const w of waiting.values()) w.fail(new Error('Home Assistant is not reachable'))
      waiting.clear()
      if (online) { online = false; log('Home Assistant went away. Trying again'); wake() }
      if (!stopped) await pause(wait)
    }
  }
  /** Reads the floor plan and sends it when it has changed, and any model the family's database does not have yet. */
  let sentPlan = '', planning = false
  async function sharePlan() {
    if (!online || planning || !o.web) return
    planning = true
    try {
      const { building } = await ask({ type: 'nextfloor/building/get' }), drawn = drawing(building)
      const things = drawn.floors.flatMap(f => [...(f as any).furniture, ...(f as any).placements] as Data[])
      // Furniture from a pack is described there. Only the pieces in use are sent.
      const packs = things.some(x => String(x.type).startsWith('pack:')) ? (await ask({ type: 'nextfloor/packs/list' })).packs as { id: string; items: Data[] }[] : []
      const pieces = Object.fromEntries(packs.flatMap(k => k.items.map(i => [`pack:${k.id}:${i.id}`, i] as const)).filter(([k]) => things.some(x => x.type === k)).map(([k, i]) => [k, pick(i, ['size', 'mount', 'wall_y', 'mesh', 'parts', 'colors', 'light'])]))
      const plan = { ...drawn, pieces }
      const get = async (path: string) => { const r = await fetch(`${o.web}/api/nextfloor/${path}`, { headers: { authorization: `Bearer ${o.token}` }, signal: AbortSignal.timeout(60_000) }); return r.ok ? r : null }
      const used = [...new Set([...things, ...Object.values(pieces)].flatMap(x => (typeof x.mesh === 'string' ? [x.mesh] : [])))]
      const files = new Map<string, Buffer>(); let room = ROOM
      for (const id of used) {
        const r = await get(`mesh/${encodeURIComponent(id)}`), file = r && Buffer.from(await r.arrayBuffer())
        if (!file || file.subarray(0, 4).toString() !== 'glTF' || file.length > room) { log(`The model ${id} ${file ? 'is too large or not a model' : 'was not found'}`); continue }
        room -= file.length; files.set(id, file)
      }
      const models = [...files].map(([id, f]) => ({ id, hash: createHash('sha256').update(f).digest('hex').slice(0, 16), parts: Math.ceil(f.length / PIECE) })), all = JSON.stringify([plan, models])
      if (all === sentPlan) return
      const missing = await rpc(l, 'bridge_plan', { key: l.key, plan, models }) as { id: string; part: number }[]
      for (const { id, part } of missing) await rpc(l, 'bridge_model', { key: l.key, id, hash: models.find(m => m.id === id)!.hash, part, data: files.get(id)!.subarray(part * PIECE, (part + 1) * PIECE).toString('base64') })
      sentPlan = all
      log(`Floor plan shared: ${plan.floors.reduce((n, f) => n + (f as any).rooms.length, 0)} rooms, ${models.length} furniture models`)
    } catch (e) { log(`Floor plan not shared: ${(e as Error).message}`) } finally { planning = false }
  }
  let changing = false, settled = o.changes?.made() ?? true
  async function change() {
    if (!online || changing || settled || !o.web || !o.changes) return
    changing = true
    try {
      const body = await rpc(l, 'bridge_change_set', { key: l.key, hash: APPROVED }) as string | null
      if (!body) return
      const done = await makeChanges(body, o.web, o.token, o.changes.approved)
      o.changes.remember(); settled = true
      log(`Routines: ${Object.entries(done).flatMap(([k, v]) => (typeof v === 'string' ? [`${k} ${v}`] : [])).join(', ')}`)
      await rpc(l, 'bridge_change_set_made', { key: l.key, hash: APPROVED, result: done })
    } catch (e) { log(`Routines not changed: ${(e as Error).message}`) } finally { changing = false }
  }
  const redraw = setInterval(() => { void sharePlan(); void change(); void findPlayer() }, 5 * 60_000)
  async function obey(c: Command) {
    let error: string | null = null
    if (!permitted(c)) error = 'That action is not supported'
    else try { if (musical(c)) await press(c); else await ask({ type: 'call_service', domain: c.domain, service: c.service, service_data: c.data }) } catch (e) { error = (e as Error).message }
    results.push({ id: c.id, error }); wake()
  }

  // The family's database
  async function sync(): Promise<void> {
    if (busy) { again = true; return }
    busy = true
    const full = everything && online, list = full ? [...states.keys()] : [...changed], sent = results
    results = []; if (full) everything = false
    changed.clear()
    const send = list.flatMap(i => { const e = states.get(i); return e && shareable(e, registry.get(i)) ? [trim(e, area(i))] : [] })
    try {
      const todo = await rpc(l, 'bridge_sync', { key: l.key, states: send, everything: full, ha_online: online, results: sent, version: VERSION }) as Command[]
      if (failures) log('Connected to the family app again')
      failures = 0; last = Date.now()
      for (const c of todo) void obey(c)
    } catch (e) {
      everything = true; results = [...sent, ...results]; again = false; last = Date.now()
      if (!failures++) log(e instanceof Refused ? `${e.message}. Make a new link code in the family app` : `The family app is not reachable: ${(e as Error).message}`)
    }
    busy = false
    if (again) { again = false; return sync() }
  }
  const tick = setInterval(() => { if (Date.now() - last > (failures ? Math.min(5000 * 2 ** failures, 120_000) : joined ? 10_000 : o.pollMs ?? 4000)) void sync() }, Math.min(1000, o.pollMs ?? 1000))
  let bell: WebSocket | null = null
  async function listen() {
    for (let wait = 1000; !stopped; wait = Math.min(wait * 2, 60_000)) {
      await new Promise<void>(closed => {
        const ws = (bell = new WebSocket(`${l.url.replace(/^http/, 'ws')}/realtime/v1/websocket?apikey=${encodeURIComponent(l.anon)}&vsn=1.0.0`)), topic = `realtime:${l.topic}`
        let n = 1, answered = true
        const beat = setInterval(() => { if (!answered) return ws.close(); answered = false; ws.send(JSON.stringify({ topic: 'phoenix', event: 'heartbeat', payload: {}, ref: String(++n) })) }, 25_000)
        ws.onopen = () => ws.send(JSON.stringify({ topic, event: 'phx_join', ref: '1', join_ref: '1', payload: { config: { broadcast: { ack: false, self: false }, presence: { key: '' }, postgres_changes: [], private: false } } }))
        ws.onmessage = ({ data }) => {
          const m = JSON.parse(String(data))
          answered = true
          if (m.topic === topic && m.event === 'phx_reply' && m.ref === '1') { if (m.payload.status === 'ok') { joined = true; wait = 1000; log('Listening for the family app'); void sync() } else ws.close() }
          else if (m.topic === topic && m.event === 'broadcast') void sync()
          else if (m.topic === topic && (m.event === 'phx_error' || m.event === 'phx_close')) ws.close()
        }
        ws.onerror = () => {}
        ws.onclose = () => { clearInterval(beat); joined = false; closed() }
      })
      if (!stopped) await pause(wait)
    }
  }
  void followHome(); void listen()
  return async () => {
    stopped = true; online = false; clearInterval(tick); clearInterval(redraw); clearInterval(following); clearTimeout(reread); clearTimeout(soon)
    ha?.close(); bell?.close()
    try { await rpc(l, 'bridge_sync', { key: l.key, states: [], everything: false, ha_online: false, results, version: VERSION }) } catch { /* it will be seen as gone within 90 seconds */ }
  }
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? '').href) {
  const FILE = '/data/link.json', CHANGES = '/data/changes.json', read = <T,>(f: string): T | null => { try { return JSON.parse(readFileSync(f, 'utf8')) } catch { return null } }
  const code = read<{ code?: string }>('/data/options.json')?.code?.trim() ?? ''
  let saved = read<Link & { code: string }>(FILE)
  if (code && code !== saved?.code) {
    for (let wait = 5000; ; wait = Math.min(wait * 2, 60_000)) try {
      saved = { ...await claim(code), code }
      writeFileSync(FILE, JSON.stringify(saved), { mode: 0o600 })
      console.log('Linked to the family app')
      break
    } catch (e) {
      console.log((e as Error).message)
      if (e instanceof Refused || !(e instanceof TypeError || (e as Error).name === 'TimeoutError')) break
      await pause(wait)
    }
  }
  if (!saved) { console.log('Not linked yet. Copy a link code from Settings in the family app, paste it under Configuration, save, and start this again'); process.exit(1) }
  const stop = run({ ha: 'ws://supervisor/core/websocket', web: 'http://supervisor/core', token: process.env.SUPERVISOR_TOKEN ?? '', link: saved, changes: { made: () => read<string>(CHANGES) === APPROVED, remember: () => writeFileSync(CHANGES, JSON.stringify(APPROVED)) } })
  for (const s of ['SIGTERM', 'SIGINT'] as const) process.on(s, () => void stop().finally(() => process.exit(0)))
}
