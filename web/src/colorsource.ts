export interface ColorSourceFixture {
  name: string
  manufacturer: string
  model: string
  mode: string
  channels: number
  universe: number
  address: number
  rawAddress: number
  channelNumber?: number
}

export interface ColorSourcePatch {
  fileName: string
  format: 'lsf-zip' | 'lsf-gzip' | 'lsf-binary-json' | 'json' | 'csv'
  fixtures: ColorSourceFixture[]
  warnings: string[]
}

export interface MatchedColorSourceFixture extends ColorSourceFixture {
  matchedManufacturer: string
  matchedModel: string
  matchedMode: string
  matchedChannels: number
  fallback: boolean
}

export interface LibraryLookupApi {
  manufacturers: (search?: string) => Promise<{ manufacturers: string[] }>
  models: (manufacturer: string) => Promise<{ models: string[] }>
  modes: (
    manufacturer: string,
    model: string,
  ) => Promise<{ modes: { name: string; channels: number }[] }>
}

/**
 * ETC ColorSource consoles store either (universe, 1..512 address) or a linear
 * multi-universe address (e.g. 513 = Universe 2 ch 1). Normalize cleanly into 1-based universe & 1..512 DMX.
 */
export function normalizeDmxAddress(
  rawAddress: number,
  explicitUniverse?: number,
): { universe: number; address: number } {
  const safeRaw = Math.max(1, Math.floor(Number.isFinite(rawAddress) ? rawAddress : 1))
  if (safeRaw > 512) {
    return {
      universe: Math.floor((safeRaw - 1) / 512) + 1,
      address: ((safeRaw - 1) % 512) + 1,
    }
  }
  const universe =
    explicitUniverse !== undefined && Number.isFinite(explicitUniverse) && explicitUniverse >= 1
      ? Math.floor(explicitUniverse)
      : 1
  return { universe, address: safeRaw }
}

async function gunzip(bytes: Uint8Array): Promise<Uint8Array | null> {
  if (typeof DecompressionStream === 'undefined') return null
  try {
    const stream = new DecompressionStream('gzip')
    const writer = stream.writable.getWriter()
    const copy = new Uint8Array(bytes.byteLength)
    copy.set(bytes)
    void writer.write(copy)
    void writer.close()
    const buf = await new Response(stream.readable).arrayBuffer()
    return new Uint8Array(buf)
  } catch {
    return null
  }
}

async function inflateRaw(bytes: Uint8Array): Promise<Uint8Array | null> {
  if (typeof DecompressionStream === 'undefined') return null
  try {
    const stream = new DecompressionStream('deflate-raw')
    const writer = stream.writable.getWriter()
    const copy = new Uint8Array(bytes.byteLength)
    copy.set(bytes)
    void writer.write(copy)
    void writer.close()
    const buf = await new Response(stream.readable).arrayBuffer()
    return new Uint8Array(buf)
  } catch {
    return null
  }
}

function readUint16LE(bytes: Uint8Array, offset: number): number {
  return (bytes[offset] ?? 0) | ((bytes[offset + 1] ?? 0) << 8)
}

function readUint32LE(bytes: Uint8Array, offset: number): number {
  return (
    ((bytes[offset] ?? 0) |
      ((bytes[offset + 1] ?? 0) << 8) |
      ((bytes[offset + 2] ?? 0) << 16) |
      ((bytes[offset + 3] ?? 0) << 24)) >>>
    0
  )
}

function findNextZipSignature(bytes: Uint8Array, start: number): number {
  for (let i = start; i + 3 < bytes.length; i++) {
    if (
      bytes[i] === 0x50 &&
      bytes[i + 1] === 0x4b &&
      ((bytes[i + 2] === 0x03 && bytes[i + 3] === 0x04) ||
        (bytes[i + 2] === 0x01 && bytes[i + 3] === 0x02) ||
        (bytes[i + 2] === 0x07 && bytes[i + 3] === 0x08))
    ) {
      return i
    }
  }
  return bytes.length
}

/** Minimal ZIP reader (stored + deflate-raw) for browser environments without extra dependencies. */
export async function extractZipTextEntries(
  bytes: Uint8Array,
): Promise<{ name: string; text: string }[]> {
  const decoder = new TextDecoder('utf-8', { fatal: false })
  const out: { name: string; text: string }[] = []
  let offset = 0

  while (offset + 30 <= bytes.length) {
    if (
      bytes[offset] !== 0x50 ||
      bytes[offset + 1] !== 0x4b ||
      bytes[offset + 2] !== 0x03 ||
      bytes[offset + 3] !== 0x04
    ) {
      break
    }

    const flags = readUint16LE(bytes, offset + 6)
    const method = readUint16LE(bytes, offset + 8)
    let compressedSize = readUint32LE(bytes, offset + 18)
    const nameLen = readUint16LE(bytes, offset + 26)
    const extraLen = readUint16LE(bytes, offset + 28)

    const nameStart = offset + 30
    const dataStart = nameStart + nameLen + extraLen
    if (dataStart > bytes.length) break

    const name = decoder.decode(bytes.subarray(nameStart, nameStart + nameLen))
    if (compressedSize === 0 && (flags & 0x08) !== 0) {
      compressedSize = findNextZipSignature(bytes, dataStart) - dataStart
    }
    const dataEnd = Math.min(bytes.length, dataStart + compressedSize)
    const payload = bytes.subarray(dataStart, dataEnd)

    if (!name.endsWith('/')) {
      let uncompressed: Uint8Array | null = null
      if (method === 0) uncompressed = payload
      else if (method === 8) uncompressed = await inflateRaw(payload)

      if (uncompressed !== null) {
        out.push({ name, text: decoder.decode(uncompressed) })
      }
    }

    offset = dataEnd
    if (
      (flags & 0x08) !== 0 &&
      bytes[offset] === 0x50 &&
      bytes[offset + 1] === 0x4b &&
      bytes[offset + 2] === 0x07 &&
      bytes[offset + 3] === 0x08
    ) {
      offset += 16
    }
  }

  return out
}

function asRecord(value: unknown): Record<string, unknown> | null {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : null
}

function firstString(obj: Record<string, unknown>, keys: string[]): string {
  for (const key of keys) {
    const val = obj[key]
    if (typeof val === 'string' && val.trim() !== '') return val.trim()
  }
  return ''
}

function firstNumber(obj: Record<string, unknown>, keys: string[]): number | undefined {
  for (const key of keys) {
    const val = obj[key]
    if (typeof val === 'number' && Number.isFinite(val)) return val
    if (typeof val === 'string' && val.trim() !== '') {
      const parsed = Number(val.trim())
      if (Number.isFinite(parsed)) return parsed
    }
  }
  return undefined
}

function buildPersonalityLookup(
  root: Record<string, unknown>,
): Map<string, Record<string, unknown>> {
  const map = new Map<string, Record<string, unknown>>()
  const play = asRecord(root.play)
  const lists = [
    root.personalities,
    root.fixtureTypes,
    root.templates,
    asRecord(root.patch)?.personalities,
    asRecord(root.library)?.personalities,
    asRecord(root.show)?.personalities,
    play?.personalities,
    asRecord(play?.patch)?.personalities,
  ]
  for (const list of lists) {
    if (Array.isArray(list)) {
      for (const item of list) {
        const rec = asRecord(item)
        if (!rec) continue
        const id = firstString(rec, ['dcid', 'id', 'uuid', 'name', 'type'])
        if (id && !/^0+$/.test(id.replace(/-/g, ''))) map.set(id, rec)
      }
    } else {
      const dict = asRecord(list)
      if (dict) {
        for (const [key, item] of Object.entries(dict)) {
          const rec = asRecord(item)
          if (rec) map.set(key, rec)
        }
      }
    }
  }
  return map
}

function splitManufacturerModel(raw: string): { manufacturer: string; model: string } {
  const trimmed = raw.trim()
  const sep = trimmed.match(/^([^-/:]+?)\s*[-/:]\s*(.+)$/)
  if (sep?.[1] && sep[2]) {
    return { manufacturer: sep[1].trim(), model: sep[2].trim() }
  }
  return { manufacturer: 'Generic', model: trimmed }
}

function extractFixturesFromObject(root: Record<string, unknown>): ColorSourceFixture[] {
  const personalities = buildPersonalityLookup(root)
  const show = asRecord(root.show)
  const play = asRecord(root.play)
  const playPatch = asRecord(play?.patch)
  const rootPatch = asRecord(root.patch)
  const candidates: unknown[][] = []

  const sources = [root, show, rootPatch, play, playPatch].filter(
    (s): s is Record<string, unknown> => s !== null,
  )
  for (const source of sources) {
    for (const key of ['devices', 'patch', 'fixtures', 'channels', 'lamps', 'fixtureList']) {
      const arr = source[key]
      if (Array.isArray(arr) && arr.length > 0) candidates.push(arr)
      const dict = asRecord(arr)
      if (dict) {
        const values = Object.values(dict)
        if (values.length > 0) candidates.push(values)
      }
    }
  }

  const results: ColorSourceFixture[] = []
  const seenKey = new Set<string>()

  for (const list of candidates) {
    for (let i = 0; i < list.length; i++) {
      const rec = asRecord(list[i])
      if (!rec) continue

      const rawAddress = firstNumber(rec, [
        'address',
        'dmxAddress',
        'startAddress',
        'dmx',
        'patchAddress',
        'addr',
        'dmxStart',
      ])
      if (rawAddress === undefined || rawAddress < 1) continue

      const explicitUniverse = firstNumber(rec, ['universe', 'univ', 'dmxUniverse'])
      const normalized = normalizeDmxAddress(rawAddress, explicitUniverse)

      const personalityRef = firstString(rec, [
        'personalityDcid',
        'personalityId',
        'typeId',
        'fixtureTypeId',
        'templateId',
      ])
      const personalityObj =
        (personalityRef ? personalities.get(personalityRef) : undefined) ??
        asRecord(rec.personality) ??
        asRecord(rec.fixtureType)

      let manufacturer =
        firstString(rec, ['manufacturer', 'manufacturerName', 'make', 'brand']) ||
        (personalityObj
          ? firstString(personalityObj, ['manufacturerName', 'manufacturer', 'make', 'brand'])
          : '')

      let model =
        firstString(rec, [
          'model',
          'modelName',
          'fixtureType',
          'personalityName',
          'personality',
          'typeName',
          'fixture',
        ]) ||
        (personalityObj
          ? firstString(personalityObj, ['modelName', 'model', 'name', 'typeName', 'fixture'])
          : '')

      if (!manufacturer && model) {
        if (/^dimmer$/i.test(model)) {
          manufacturer = 'Generic'
        } else {
          const split = splitManufacturerModel(model)
          manufacturer = split.manufacturer
          model = split.model
        }
      }

      const mode =
        firstString(rec, ['mode', 'modeName', 'profile', 'dmxMode']) ||
        (personalityObj ? firstString(personalityObj, ['modeName', 'mode']) : '')

      const maxOffset = personalityObj ? firstNumber(personalityObj, ['maxOffset']) : undefined
      const channelsRaw =
        firstNumber(rec, [
          'footprint',
          'channels',
          'channelCount',
          'dmxFootprint',
          'numChannels',
          'size',
        ]) ??
        (personalityObj
          ? firstNumber(personalityObj, ['footprint', 'channels', 'channelCount', 'size'])
          : undefined) ??
        (maxOffset !== undefined && maxOffset >= 0 ? maxOffset + 1 : undefined)
      const channels = Math.max(1, Math.min(512, Math.floor(channelsRaw ?? 1)))

      const rawChannel = firstNumber(rec, ['channel', 'channelNumber', 'ch', 'number'])
      const isColorSourceZeroBased =
        rawChannel !== undefined && ('deviceId' in rec || 'personalityDcid' in rec)
      const channelNumber =
        rawChannel !== undefined
          ? isColorSourceZeroBased
            ? rawChannel + 1
            : rawChannel
          : undefined
      const label = firstString(rec, ['name', 'label', 'text', 'caption', 'title'])
      const displayModel = model || (channels === 1 ? 'Dimmer' : `${channels}ch Fixture`)
      const fallbackName =
        channelNumber !== undefined && channelNumber > 0
          ? `${displayModel} (Ch ${channelNumber})`
          : `${displayModel} #${i + 1}`
      const name = label || fallbackName

      const key = `${normalized.universe}:${normalized.address}:${name}`
      if (seenKey.has(key)) continue
      seenKey.add(key)

      results.push({
        name,
        manufacturer: manufacturer || 'Generic',
        model: displayModel,
        mode: mode || `${channels} Channel`,
        channels,
        universe: normalized.universe,
        address: normalized.address,
        rawAddress,
        ...(channelNumber !== undefined && channelNumber > 0 ? { channelNumber } : {}),
      })
    }
  }

  return results
}

function tryExtractEmbeddedJsonStrings(text: string): unknown[] {
  const trimmed = text.trim()
  if (trimmed.startsWith('{') || trimmed.startsWith('[')) {
    try {
      return [JSON.parse(trimmed)]
    } catch {
      // fall through to scan for embedded JSON objects
    }
  }

  const parsed: unknown[] = []
  let i = 0
  while (i < text.length) {
    const start = text.indexOf('{', i)
    if (start === -1) break
    let depth = 0
    let inString = false
    let escaped = false
    let end = -1

    for (let j = start; j < text.length; j++) {
      const ch = text[j]
      if (inString) {
        if (escaped) escaped = false
        else if (ch === '\\') escaped = true
        else if (ch === '"') inString = false
      } else {
        if (ch === '"') inString = true
        else if (ch === '{') depth++
        else if (ch === '}') {
          depth--
          if (depth === 0) {
            end = j
            break
          }
        }
      }
    }

    if (end !== -1) {
      const slice = text.slice(start, end + 1)
      if (
        slice.includes('address') ||
        slice.includes('dmx') ||
        slice.includes('patch') ||
        slice.includes('fixture')
      ) {
        try {
          parsed.push(JSON.parse(slice))
        } catch {
          // ignore non-JSON binary braces
        }
      }
      i = end + 1
    } else {
      i = start + 1
    }
  }

  return parsed
}

function parseCsvPatch(text: string): ColorSourceFixture[] {
  const lines = text
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter((line) => line !== '' && !line.startsWith('#'))
  if (lines.length < 2) return []

  const sep = (lines[0] ?? '').includes('\t') ? '\t' : (lines[0] ?? '').includes(';') ? ';' : ','
  const headers = (lines[0] ?? '').split(sep).map((h) => h.trim().toLowerCase())
  const addrIdx = headers.findIndex((h) => /addr|dmx/.test(h))
  if (addrIdx === -1) return []

  const nameIdx = headers.findIndex((h) => /name|label|title/.test(h))
  const uniIdx = headers.findIndex((h) => /univ/.test(h))
  const chIdx = headers.findIndex((h) => /footprint|channel|size|count/.test(h))
  const mfgIdx = headers.findIndex((h) => /manuf|make|brand/.test(h))
  const modelIdx = headers.findIndex((h) => /model|fixture|type|person/.test(h))
  const modeIdx = headers.findIndex((h) => /mode|profile/.test(h))

  const fixtures: ColorSourceFixture[] = []
  for (let r = 1; r < lines.length; r++) {
    const cols = (lines[r] ?? '').split(sep).map((c) => c.trim().replace(/^"|"$/g, ''))
    const rawAddr = Number(cols[addrIdx])
    if (!Number.isFinite(rawAddr) || rawAddr < 1) continue
    const explicitUniv = uniIdx !== -1 ? Number(cols[uniIdx]) : undefined
    const norm = normalizeDmxAddress(rawAddr, explicitUniv)
    const channels = Math.max(1, Math.floor((chIdx !== -1 ? Number(cols[chIdx]) : 1) || 1))
    const mfg = (mfgIdx !== -1 ? cols[mfgIdx] : '') || 'Generic'
    const model =
      (modelIdx !== -1 ? cols[modelIdx] : '') || (channels === 1 ? 'Dimmer' : `${channels}ch`)
    const mode = (modeIdx !== -1 ? cols[modeIdx] : '') || `${channels} Channel`
    const name = (nameIdx !== -1 ? cols[nameIdx] : '') || `${model} #${r}`
    fixtures.push({
      name,
      manufacturer: mfg,
      model,
      mode,
      channels,
      universe: norm.universe,
      address: norm.address,
      rawAddress: rawAddr,
    })
  }
  return fixtures
}

/**
 * Parses an ETC ColorSource `.lsf`, JSON, or CSV patch file into normalized DMX fixtures.
 */
export async function parseColorSourceFile(
  buffer: ArrayBuffer,
  fileName: string,
): Promise<ColorSourcePatch> {
  const bytes = new Uint8Array(buffer)
  const warnings: string[] = []
  const fixtures: ColorSourceFixture[] = []
  let format: ColorSourcePatch['format'] = 'json'

  const collectFromJson = (text: string) => {
    for (const candidate of tryExtractEmbeddedJsonStrings(text)) {
      const rec = asRecord(candidate)
      if (rec) fixtures.push(...extractFixturesFromObject(rec))
      else if (Array.isArray(candidate)) {
        fixtures.push(...extractFixturesFromObject({ patch: candidate }))
      }
    }
  }

  if (
    bytes.length >= 4 &&
    bytes[0] === 0x50 &&
    bytes[1] === 0x4b &&
    bytes[2] === 0x03 &&
    bytes[3] === 0x04
  ) {
    format = 'lsf-zip'
    const entries = await extractZipTextEntries(bytes)
    for (const entry of entries) {
      collectFromJson(entry.text)
      if (fixtures.length === 0 && /\.csv$/i.test(entry.name)) {
        fixtures.push(...parseCsvPatch(entry.text))
      }
    }
    if (entries.length === 0) {
      warnings.push('No readable text entries found inside the .lsf archive.')
    }
  } else if (bytes.length >= 2 && bytes[0] === 0x1f && bytes[1] === 0x8b) {
    format = 'lsf-gzip'
    const unpacked = await gunzip(bytes)
    if (unpacked) {
      collectFromJson(new TextDecoder('utf-8', { fatal: false }).decode(unpacked))
    } else {
      warnings.push('Could not decompress gzip-encoded .lsf payload.')
    }
  } else {
    const text = new TextDecoder('utf-8', { fatal: false }).decode(bytes)
    collectFromJson(text)
    if (fixtures.length > 0) {
      format =
        text.trim().startsWith('{') || text.trim().startsWith('[') ? 'json' : 'lsf-binary-json'
    } else if (/\.csv|\.tsv/i.test(fileName) || text.includes(',') || text.includes('\t')) {
      const csvFixtures = parseCsvPatch(text)
      if (csvFixtures.length > 0) {
        format = 'csv'
        fixtures.push(...csvFixtures)
      }
    }
  }

  if (fixtures.length === 0) {
    warnings.push(
      'No fixture patch entries found. Ensure the file is a ColorSource .lsf, JSON export, or CSV patch sheet.',
    )
  }

  return { fileName, format, fixtures, warnings }
}

function normText(s: string): string {
  return s
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, ' ')
    .trim()
}

function bestTextMatch(needle: string, haystack: string[]): string | null {
  const n = normText(needle)
  const nc = n.replace(/ /g, '')
  if (!n) return null
  const exact = haystack.find((item) => normText(item) === n)
  if (exact) return exact
  const compactExact = haystack.find((item) => normText(item).replace(/ /g, '') === nc)
  if (compactExact) return compactExact
  const starts = haystack.find(
    (item) => normText(item).startsWith(n) || n.startsWith(normText(item)),
  )
  if (starts) return starts
  return (
    haystack.find((item) => {
      const h = normText(item)
      const hc = h.replace(/ /g, '')
      return h.includes(n) || n.includes(h) || hc.includes(nc) || nc.includes(hc)
    }) ?? null
  )
}

function syntheticGenericMode(channels: number): { name: string; channels: number } {
  const ch = Math.min(512, Math.max(1, Math.floor(channels) || 1))
  return { name: `${ch} Channel`, channels: ch }
}

function pickGenericModel(fx: ColorSourceFixture, genModels: string[]): string {
  if (/rgbw/i.test(fx.model) && fx.channels === 4) {
    const rgbw = genModels.find((m) => /^generic\s*rgbw$/i.test(m) || /rgbw/i.test(m))
    if (rgbw) return rgbw
  }
  if (/rgb/i.test(fx.model) && fx.channels === 3) {
    const rgb = genModels.find((m) => /^generic\s*rgb$/i.test(m) || /\brgb\b/i.test(m))
    if (rgb) return rgb
  }
  // "Generic / Generic" is synthesized on demand by the daemon (not listed in /api/v1/library/Generic).
  return 'Generic'
}

/**
 * Maps parsed ColorSource fixtures onto the daemon's QLC+ fixture library, falling back cleanly
 * to Generic fixtures of exact channel footprint so every lamp imports without error.
 */
export async function matchColorSourceFixtures(
  fixtures: ColorSourceFixture[],
  libraryApi: LibraryLookupApi,
): Promise<MatchedColorSourceFixture[]> {
  const mfgRes = await libraryApi.manufacturers('')
  const allManufacturers = mfgRes.manufacturers
  const genericMfg = allManufacturers.find((m) => normText(m) === 'generic') ?? 'Generic'

  const modelCache = new Map<string, string[]>()
  const modeCache = new Map<string, { name: string; channels: number }[]>()

  const getModels = async (mfg: string) => {
    const cached = modelCache.get(mfg)
    if (cached) return cached
    const res = await libraryApi.models(mfg).catch(() => ({ models: [] }))
    modelCache.set(mfg, res.models)
    return res.models
  }

  const getModes = async (mfg: string, model: string) => {
    const key = `${mfg}\u0000${model}`
    const cached = modeCache.get(key)
    if (cached) return cached
    const res = await libraryApi.modes(mfg, model).catch(() => ({ modes: [] }))
    modeCache.set(key, res.modes)
    return res.modes
  }

  const resolveGeneric = async (fx: ColorSourceFixture, mfgName: string) => {
    const genModels = await getModels(mfgName)
    let model = pickGenericModel(fx, genModels)
    let mode: { name: string; channels: number } | null = null
    if (model === 'Generic') {
      mode = syntheticGenericMode(fx.channels)
    } else {
      const modes = await getModes(mfgName, model)
      mode = modes.find((m) => m.channels === fx.channels) ?? null
      if (!mode) {
        model = 'Generic'
        mode = syntheticGenericMode(fx.channels)
      }
    }
    return { manufacturer: mfgName, model, mode }
  }

  const matched: MatchedColorSourceFixture[] = []

  for (const fx of fixtures) {
    let matchedMfg = bestTextMatch(fx.manufacturer, allManufacturers)
    let matchedModel: string | null = null
    let matchedMode: { name: string; channels: number } | null = null
    let fallback = false

    if (matchedMfg && normText(matchedMfg) === 'generic') {
      const resolved = await resolveGeneric(fx, matchedMfg)
      matchedMfg = resolved.manufacturer
      matchedModel = resolved.model
      matchedMode = resolved.mode
    } else if (matchedMfg) {
      const models = await getModels(matchedMfg)
      matchedModel = bestTextMatch(fx.model, models)
      if (matchedModel) {
        const modes = await getModes(matchedMfg, matchedModel)
        const targetCh = Math.max(0, Math.floor(fx.channels) || 0)
        if (fx.mode) {
          const byName = modes.find((m) => normText(m.name) === normText(fx.mode))
          if (byName && (targetCh === 0 || byName.channels === targetCh)) {
            matchedMode = byName
          }
        }
        if (!matchedMode && targetCh > 0) {
          matchedMode = modes.find((m) => m.channels === targetCh) ?? null
        } else if (!matchedMode && targetCh === 0) {
          matchedMode = modes[0] ?? null
        }
      }
    }

    if (!matchedMfg || !matchedModel || !matchedMode) {
      fallback = true
      const resolved = await resolveGeneric(fx, genericMfg)
      matchedMfg = resolved.manufacturer
      matchedModel = resolved.model
      matchedMode = resolved.mode
    }

    matched.push({
      ...fx,
      matchedManufacturer: matchedMfg,
      matchedModel,
      matchedMode: matchedMode.name,
      matchedChannels: matchedMode.channels,
      fallback,
    })
  }

  return matched
}
