import { useEffect, useRef, useState } from 'react'
import {
  type GrandMasterState,
  type IoOptions,
  type UniverseState,
  type WidgetPatch,
  api,
} from './api'
import { t } from './i18n'
import { Icon } from './icons'
import type { VcWidget } from './layout'
import { Sheet } from './ui'

export type LaunchpadFamily = 'rgb' | 'mk1'

export interface LaunchpadSwatch {
  velocity: number
  label: string
  hex: string
}

/**
 * Novation Launchpad RGB velocity palette (Mini MK3 / MK2 / X / Pro).
 * Programmed LED mode uses these MIDI Note/CC velocities directly.
 */
export const LAUNCHPAD_RGB_COLORS: LaunchpadSwatch[] = [
  { velocity: 0, label: 'Off', hex: '#1e2028' },
  { velocity: 3, label: 'White', hex: '#f8fafc' },
  { velocity: 5, label: 'Red', hex: '#ef4444' },
  { velocity: 9, label: 'Orange', hex: '#f97316' },
  { velocity: 13, label: 'Yellow', hex: '#eab308' },
  { velocity: 17, label: 'Lime', hex: '#84cc16' },
  { velocity: 21, label: 'Green', hex: '#22c55e' },
  { velocity: 37, label: 'Cyan', hex: '#06b6d4' },
  { velocity: 45, label: 'Blue', hex: '#3b82f6' },
  { velocity: 49, label: 'Purple', hex: '#8b5cf6' },
  { velocity: 53, label: 'Magenta', hex: '#d946ef' },
  { velocity: 57, label: 'Pink', hex: '#ec4899' },
]

/** Classic Launchpad MK1 / Mini MK1/MK2 legacy velocity palette. */
export const LAUNCHPAD_MK1_COLORS: LaunchpadSwatch[] = [
  { velocity: 12, label: 'Off', hex: '#1e2028' },
  { velocity: 15, label: 'Red', hex: '#ef4444' },
  { velocity: 63, label: 'Amber', hex: '#f97316' },
  { velocity: 62, label: 'Yellow', hex: '#eab308' },
  { velocity: 60, label: 'Green', hex: '#22c55e' },
]

function parseHexRgb(hex: string): [number, number, number] | null {
  const match = /^#?([0-9a-f]{6})$/i.exec(hex.trim())
  if (!match?.[1]) return null
  const value = Number.parseInt(match[1], 16)
  return [(value >> 16) & 255, (value >> 8) & 255, value & 255]
}

/**
 * Picks the closest Launchpad LED velocity for an `#rrggbb` color.
 * Never returns the "Off" swatch unless no other entry exists.
 */
export function nearestLaunchpadColor(hex: string, family: LaunchpadFamily = 'rgb'): number {
  const palette = family === 'mk1' ? LAUNCHPAD_MK1_COLORS : LAUNCHPAD_RGB_COLORS
  const lit = palette.filter((swatch) => swatch.label !== 'Off')
  const rgb = parseHexRgb(hex)
  if (rgb === null) return lit[0]?.velocity ?? 5

  let bestVelocity = lit[0]?.velocity ?? 5
  let bestDistance = Number.POSITIVE_INFINITY

  for (const swatch of lit) {
    const target = parseHexRgb(swatch.hex)
    if (target === null) continue
    const dr = rgb[0] - target[0]
    const dg = rgb[1] - target[1]
    const db = rgb[2] - target[2]
    const dist = dr * dr + dg * dg + db * db
    if (dist < bestDistance) {
      bestDistance = dist
      bestVelocity = swatch.velocity
    }
  }
  return bestVelocity
}

export type MidiLearnTarget =
  | { kind: 'widget'; widget: VcWidget }
  | { kind: 'grandmaster'; state: GrandMasterState }
  | null

type SpeedControlKind = 'tap' | 'multiply' | 'divide' | 'reset'

function formatInputBadge(universe: number, channel: number): string {
  if ((universe === 2 || universe === 3) && channel >= 128 && channel <= 255) {
    const note = channel - 128
    const row = Math.floor(note / 10)
    const col = note % 10
    if (row >= 1 && row <= 9 && col >= 1 && col <= 9) {
      return `Pad R${row}·C${col}`
    }
  }
  if (universe === 1) {
    return `CC ${channel}`
  }
  return `U${universe}:Ch${channel}`
}

/** Compact overlay label shown over each console widget while MIDI Learn is active. */
export function midiBadgeText(widget: VcWidget): string {
  if (widget.type === 'speeddial') {
    const tap = widget.speedInputs?.find((item) => item.control === 'tap')
    if (tap) return `Tap ${formatInputBadge(tap.universe, tap.channel)}`
    const first = widget.speedInputs?.[0]
    if (first) return formatInputBadge(first.universe, first.channel)
    return t('Unmapped')
  }
  if (widget.input) return formatInputBadge(widget.input.universe, widget.input.channel)
  return t('Unmapped')
}

export function isMidiMappable(widget: VcWidget): boolean {
  if (widget.id === undefined) return false
  return widget.type === 'button' || widget.type === 'slider' || widget.type === 'speeddial'
}

export function suggestProfileForLine(line: string, profiles: string[]): string {
  const lower = line.toLowerCase()
  if (lower.includes('bcf2000') || lower.includes('bcf 2000')) {
    return profiles.find((p) => /bcf\s*2000/i.test(p)) ?? ''
  }
  if (lower.includes('launchpad') || lower.includes('lpmini') || lower.includes('lp mini')) {
    if (
      (lower.includes('mini') && (lower.includes('mk3') || lower.includes('mk 3'))) ||
      lower.includes('lpminimk3')
    ) {
      return (
        profiles.find((p) => /launchpad\s*mini\s*mk3/i.test(p)) ??
        profiles.find((p) => /launchpad/i.test(p)) ??
        ''
      )
    }
    if (lower.includes('mk3') || lower.includes('mk 3')) {
      return (
        profiles.find((p) => /launchpad.*mk3/i.test(p)) ??
        profiles.find((p) => /launchpad/i.test(p)) ??
        ''
      )
    }
    if (lower.includes('mini')) {
      return (
        profiles.find((p) => /launchpad\s*mini/i.test(p)) ??
        profiles.find((p) => /launchpad/i.test(p)) ??
        ''
      )
    }
    return profiles.find((p) => /launchpad/i.test(p)) ?? ''
  }
  return ''
}

export function isMidiPlugin(pluginName: string): boolean {
  return /midi/i.test(pluginName)
}

function normalizeMidiPortName(name: string): string {
  return name
    .toLowerCase()
    .replace(/\bmidi\s*(in|out)\s*\d*\b/g, 'midiport')
    .replace(/[^a-z0-9]+/g, ' ')
    .trim()
}

/**
 * Matches a MIDI feedback output port to a MIDI input port (handling both exact matches
 * like "BCF2000" and Windows split names like "MIDIIN2 (LPMiniMK3 MIDI)" / "MIDIOUT2 (LPMiniMK3 MIDI)").
 */
export function matchFeedbackLine(
  inputLine: string,
  feedbackOptions: { plugin: string; line: string }[],
): { plugin: string; line: string } | undefined {
  const exact = feedbackOptions.find((out) => isMidiPlugin(out.plugin) && out.line === inputLine)
  if (exact) return exact
  const needle = normalizeMidiPortName(inputLine)
  if (!needle) return undefined
  return feedbackOptions.find(
    (out) => isMidiPlugin(out.plugin) && normalizeMidiPortName(out.line) === needle,
  )
}

/**
 * Picks which universe a MIDI input port belongs on so multiple controllers (e.g. BCF2000 +
 * Launchpad Mini) each get their own input+feedback universe without overwriting each other.
 */
export function pickTargetUniverseForMidiLine(
  universes: UniverseState[],
  line: string,
): 'new' | number {
  const alreadySame = universes.find((u) => u.input?.line === line)
  if (alreadySame) return alreadySame.id

  const emptyUni = universes.find((u) => !u.input && u.outputs.length === 0)
  if (emptyUni) return emptyUni.id

  return 'new'
}

/**
 * Floating MIDI Learn bar at the bottom of the Console (Daslight 5-style).
 * Arms any clicked button, slider, speed dial, or Grand Master and binds on the next MIDI message.
 */
export function MidiMappingBar({
  target,
  learning,
  onEditWidget,
  onEditGrandMaster,
  onClearSelection,
  onOpenWizard,
  onExit,
}: {
  target: MidiLearnTarget
  learning: { universe: number; channel: number; value: number } | null
  onEditWidget: (id: number, patch: WidgetPatch) => Promise<void>
  onEditGrandMaster: (patch: Partial<GrandMasterState>) => Promise<void>
  onClearSelection: () => void
  onOpenWizard: () => void
  onExit: () => void
}) {
  const [family, setFamily] = useState<LaunchpadFamily>('rgb')
  const [speedControl, setSpeedControl] = useState<SpeedControlKind>('tap')
  const [busy, setBusy] = useState(false)
  const [status, setStatus] = useState<string | null>(null)

  const targetKey =
    target === null
      ? 'none'
      : target.kind === 'grandmaster'
        ? 'gm'
        : `w:${target.widget.id}:${target.widget.type === 'speeddial' ? speedControl : 'main'}`

  /* Capture the last seen MIDI event at arming time so we only learn on a NEW movement. */
  const armedRef = useRef<{ key: string; snapshot: typeof learning }>({
    key: targetKey,
    snapshot: learning,
  })
  if (armedRef.current.key !== targetKey) {
    armedRef.current = { key: targetKey, snapshot: learning }
  }

  // biome-ignore lint/correctness/useExhaustiveDependencies: target/onEdit helpers are intentionally read when a new MIDI input arrives
  useEffect(() => {
    if (target === null || learning === null) return
    if (learning === armedRef.current.snapshot) return
    armedRef.current.snapshot = learning

    if (target.kind === 'grandmaster') {
      setBusy(true)
      void onEditGrandMaster({
        input: { universe: learning.universe, channel: learning.channel },
      })
        .then(() => setStatus(`GM ← U${learning.universe}:Ch${learning.channel}`))
        .finally(() => setBusy(false))
      return
    }

    const widget = target.widget
    if (widget.id === undefined) return

    if (widget.type === 'speeddial') {
      const existing = (widget.speedInputs ?? []).filter((item) => item.control !== speedControl)
      const nextInputs = [
        ...existing,
        { control: speedControl, universe: learning.universe, channel: learning.channel },
      ]
      setBusy(true)
      void onEditWidget(widget.id, { speedInputs: nextInputs })
        .then(() =>
          setStatus(
            `${widget.caption || t('Velocidad')} (${speedControl}) ← U${learning.universe}:Ch${learning.channel}`,
          ),
        )
        .finally(() => setBusy(false))
      return
    }

    const suggestedUpper =
      widget.type === 'button'
        ? (widget.input?.upper ??
          (widget.background ? nearestLaunchpadColor(widget.background, family) : 21))
        : undefined
    const suggestedLower =
      widget.type === 'button' ? (widget.input?.lower ?? (family === 'mk1' ? 12 : 0)) : undefined

    setBusy(true)
    void onEditWidget(widget.id, {
      input: {
        universe: learning.universe,
        channel: learning.channel,
        ...(suggestedLower !== undefined ? { lower: suggestedLower } : {}),
        ...(suggestedUpper !== undefined ? { upper: suggestedUpper } : {}),
      },
    })
      .then(() =>
        setStatus(`${widget.caption || widget.type} ← U${learning.universe}:Ch${learning.channel}`),
      )
      .finally(() => setBusy(false))
  }, [learning])

  const palette = family === 'mk1' ? LAUNCHPAD_MK1_COLORS : LAUNCHPAD_RGB_COLORS
  const widget = target?.kind === 'widget' ? target.widget : null
  const currentSpeedBinding =
    widget?.type === 'speeddial'
      ? widget.speedInputs?.find((item) => item.control === speedControl)
      : undefined
  const boundInput =
    target?.kind === 'grandmaster'
      ? target.state.input
      : widget?.type === 'button' || widget?.type === 'slider'
        ? widget.input
        : undefined

  const canClear =
    target?.kind === 'grandmaster'
      ? Boolean(target.state.input)
      : widget?.type === 'speeddial'
        ? currentSpeedBinding !== undefined
        : Boolean(widget?.input)

  const clearBinding = () => {
    if (target === null) return
    setBusy(true)
    if (target.kind === 'grandmaster') {
      void onEditGrandMaster({ input: null }).finally(() => setBusy(false))
      return
    }
    if (widget?.id === undefined) return
    if (widget.type === 'speeddial') {
      const rest = (widget.speedInputs ?? []).filter((item) => item.control !== speedControl)
      void onEditWidget(widget.id, { speedInputs: rest }).finally(() => setBusy(false))
      return
    }
    void onEditWidget(widget.id, { input: null }).finally(() => setBusy(false))
  }

  const updateLed = (which: 'lower' | 'upper', velocity: number) => {
    if (!widget || widget.id === undefined || !widget.input) return
    setBusy(true)
    void onEditWidget(widget.id, {
      input: {
        universe: widget.input.universe,
        channel: widget.input.channel,
        lower: which === 'lower' ? velocity : (widget.input.lower ?? 0),
        upper: which === 'upper' ? velocity : (widget.input.upper ?? 255),
      },
    }).finally(() => setBusy(false))
  }

  return (
    <aside className="midi-dock" aria-label={t('MIDI Learn')}>
      <div className="midi-dock-main">
        <div className="midi-dock-title">
          <span className="midi-pill">MIDI LEARN</span>
          {target === null ? (
            <span>
              {t(
                'Click any button, fader, speed dial, or GM badge to arm it, then move a MIDI control.',
              )}
            </span>
          ) : target.kind === 'grandmaster' ? (
            <strong>
              {t('Grand Master')}{' '}
              <span className="midi-armed-hint">
                {target.state.input
                  ? `(U${target.state.input.universe}:Ch${target.state.input.channel})`
                  : `— ${t('Move MIDI fader/knob now…')}`}
              </span>
            </strong>
          ) : (
            <strong>
              {widget?.caption || widget?.type}{' '}
              <span className="midi-armed-hint">
                {widget?.type === 'speeddial'
                  ? currentSpeedBinding
                    ? `(${speedControl}: U${currentSpeedBinding.universe}:Ch${currentSpeedBinding.channel})`
                    : `(${speedControl}) — ${t('Tap MIDI pad now…')}`
                  : boundInput
                    ? `(U${boundInput.universe}:Ch${boundInput.channel})`
                    : `— ${t('Move/press MIDI control now…')}`}
              </span>
            </strong>
          )}
          {status && <span className="midi-status-msg">{status}</span>}
        </div>

        <div className="midi-dock-actions">
          {widget?.type === 'speeddial' && (
            <select
              aria-label={t('Speed dial control')}
              value={speedControl}
              onChange={(e) => setSpeedControl(e.target.value as SpeedControlKind)}
            >
              <option value="tap">{t('Tap Tempo')}</option>
              <option value="multiply">{t('Multiply (×2)')}</option>
              <option value="divide">{t('Divide (÷2)')}</option>
              <option value="reset">{t('Reset')}</option>
            </select>
          )}

          {target !== null && (
            <>
              <button type="button" disabled={!canClear || busy} onClick={clearBinding}>
                {t('Clear')}
              </button>
              <button type="button" onClick={onClearSelection}>
                {t('Deselect')}
              </button>
            </>
          )}

          <button type="button" onClick={onOpenWizard}>
            {t('MIDI Devices')}
          </button>
          <button type="button" className="primary" onClick={onExit}>
            {t('Done')}
          </button>
        </div>
      </div>

      {widget?.type === 'button' && widget.input && (
        <div className="midi-led-row">
          <span className="hint">{t('Launchpad LED Feedback')}:</span>
          <div className="midi-family-toggle">
            <button type="button" aria-pressed={family === 'rgb'} onClick={() => setFamily('rgb')}>
              RGB / Mini MK3
            </button>
            <button type="button" aria-pressed={family === 'mk1'} onClick={() => setFamily('mk1')}>
              MK1 / Classic
            </button>
          </div>
          <div className="midi-swatch-group">
            <span className="hint">{t('On')}:</span>
            {palette
              .filter((swatch) => swatch.label !== 'Off')
              .map((swatch) => (
                <button
                  key={`on-${swatch.velocity}`}
                  type="button"
                  className="midi-swatch"
                  title={`${swatch.label} (${swatch.velocity})`}
                  aria-label={`Active LED ${swatch.label}`}
                  aria-pressed={(widget.input?.upper ?? 255) === swatch.velocity}
                  style={{ background: swatch.hex }}
                  disabled={busy}
                  onClick={() => updateLed('upper', swatch.velocity)}
                />
              ))}
          </div>
          <div className="midi-swatch-group">
            <span className="hint">{t('Off')}:</span>
            {palette.slice(0, 6).map((swatch) => (
              <button
                key={`off-${swatch.velocity}`}
                type="button"
                className="midi-swatch"
                title={`${swatch.label} (${swatch.velocity})`}
                aria-label={`Off LED ${swatch.label}`}
                aria-pressed={(widget.input?.lower ?? 0) === swatch.velocity}
                style={{ background: swatch.hex }}
                disabled={busy}
                onClick={() => updateLed('lower', swatch.velocity)}
              />
            ))}
          </div>
        </div>
      )}
    </aside>
  )
}

interface DetectedMidiLine {
  plugin: string
  line: string
  feedbackPlugin: string
  feedbackLine: string
  suggestedProfile: string
  label: string
}

/**
 * One-click MIDI Controller Setup Wizard: detects BCF2000, Launchpad Mini,
 * and generic MIDI ports, then configures Input + Feedback + Input Profile.
 */
export function MidiDeviceWizard({
  onPatched,
  onClose,
}: {
  onPatched: () => void
  onClose: () => void
}) {
  const [io, setIo] = useState<IoOptions | null>(null)
  const [universes, setUniverses] = useState<UniverseState[]>([])
  const [error, setError] = useState<string | null>(null)
  const [busy, setBusy] = useState(false)
  const [doneMsg, setDoneMsg] = useState<string | null>(null)

  const [selectedInput, setSelectedInput] = useState('')
  const [selectedFeedback, setSelectedFeedback] = useState('')
  const [selectedProfile, setSelectedProfile] = useState('')
  const [targetUniverse, setTargetUniverse] = useState<'new' | number>('new')

  const load = () => {
    setError(null)
    Promise.all([api.io(), api.universes()])
      .then(([ioRes, uniRes]) => {
        setIo(ioRes)
        setUniverses(uniRes)

        const midiInputs: DetectedMidiLine[] = []
        const feedbackOptions = ioRes.outputPlugins.flatMap((plugin) =>
          plugin.lines.map((line) => ({ plugin: plugin.name, line })),
        )
        for (const p of ioRes.inputPlugins) {
          if (!isMidiPlugin(p.name)) continue
          for (const line of p.lines) {
            const matchingOut = matchFeedbackLine(line, feedbackOptions)
            midiInputs.push({
              plugin: p.name,
              line,
              feedbackPlugin: matchingOut?.plugin ?? p.name,
              feedbackLine: matchingOut?.line ?? '',
              suggestedProfile: suggestProfileForLine(line, ioRes.inputProfiles),
              label: `${p.name} · ${line}`,
            })
          }
        }

        const first =
          midiInputs.find((d) => /launchpad|bcf2000/i.test(d.line)) ?? midiInputs[0] ?? null
        if (first) {
          setSelectedInput(`${first.plugin}\u0000${first.line}`)
          setSelectedFeedback(
            first.feedbackLine ? `${first.feedbackPlugin}\u0000${first.feedbackLine}` : '',
          )
          setSelectedProfile(first.suggestedProfile)
          setTargetUniverse(pickTargetUniverseForMidiLine(uniRes, first.line))
        } else {
          const emptyUni = uniRes.find((u) => !u.input && u.outputs.length === 0)
          setTargetUniverse(emptyUni ? emptyUni.id : 'new')
        }
      })
      .catch((e: unknown) => setError(e instanceof Error ? e.message : String(e)))
  }

  // biome-ignore lint/correctness/useExhaustiveDependencies: load once when modal opens
  useEffect(() => {
    load()
  }, [])

  const applyPatch = async () => {
    if (!selectedInput) return
    setBusy(true)
    setError(null)
    setDoneMsg(null)
    try {
      const [inPlugin = '', inLine = ''] = selectedInput.split('\u0000')
      const [fbPlugin = '', fbLine = ''] = selectedFeedback ? selectedFeedback.split('\u0000') : []

      let universeId: number
      if (targetUniverse === 'new') {
        const created = await api.addUniverse(`MIDI: ${inLine}`)
        universeId = created.id
      } else {
        universeId = targetUniverse
      }

      await api.patchUniverse(universeId, {
        input: {
          plugin: inPlugin,
          line: inLine,
          ...(selectedProfile ? { profile: selectedProfile } : {}),
        },
        ...(fbPlugin && fbLine ? { feedback: { plugin: fbPlugin, line: fbLine } } : {}),
      })

      setDoneMsg(
        `${t('Configured')} "${inLine}" ${t('on Universe')} ${universeId} (${t('with LED & fader feedback')}).`,
      )
      onPatched()
      load()
    } catch (e: unknown) {
      setError(e instanceof Error ? e.message : String(e))
    } finally {
      setBusy(false)
    }
  }

  const midiInputOptions = (io?.inputPlugins ?? []).flatMap((plugin) =>
    plugin.lines.map((line) => ({ plugin: plugin.name, line })),
  )
  const midiFeedbackOptions = (io?.outputPlugins ?? []).flatMap((plugin) =>
    plugin.lines.map((line) => ({ plugin: plugin.name, line })),
  )
  const highlightedDevices = midiInputOptions.filter((opt) =>
    /bcf\s*2000|launchpad|midi/i.test(`${opt.plugin} ${opt.line}`),
  )
  const patchedMidiUniverses = universes.filter((u) => u.input && isMidiPlugin(u.input.plugin))

  const autoPatchAll = async () => {
    if (highlightedDevices.length === 0) return
    setBusy(true)
    setError(null)
    setDoneMsg(null)
    try {
      let currentUniverses = [...universes]
      const configured: string[] = []
      for (const dev of highlightedDevices) {
        const target = pickTargetUniverseForMidiLine(currentUniverses, dev.line)
        let universeId: number
        if (target === 'new') {
          const created = await api.addUniverse(`MIDI: ${dev.line}`)
          universeId = created.id
          currentUniverses.push({
            id: universeId,
            name: `MIDI: ${dev.line}`,
            outputs: [],
            passthrough: false,
            patched: false,
          })
        } else {
          universeId = target
        }

        const profile = suggestProfileForLine(dev.line, io?.inputProfiles ?? [])
        const matchedOut = matchFeedbackLine(dev.line, midiFeedbackOptions)
        await api.patchUniverse(universeId, {
          input: {
            plugin: dev.plugin,
            line: dev.line,
            ...(profile ? { profile } : {}),
          },
          ...(matchedOut ? { feedback: { plugin: matchedOut.plugin, line: matchedOut.line } } : {}),
        })

        currentUniverses = currentUniverses.map((u) =>
          u.id === universeId
            ? {
                ...u,
                input: { plugin: dev.plugin, line: dev.line, profile: profile || 'None' },
                ...(matchedOut ? { feedback: matchedOut } : {}),
              }
            : u,
        )
        configured.push(`U${universeId}: ${dev.line}`)
      }
      setDoneMsg(`${t('Configured')} ${configured.join(' · ')}`)
      onPatched()
      load()
    } catch (e: unknown) {
      setError(e instanceof Error ? e.message : String(e))
    } finally {
      setBusy(false)
    }
  }

  return (
    <Sheet label={t('MIDI Controller Setup')} size="m" onClose={onClose}>
      <header className="sheet-head">
        <h2>{t('MIDI Controller Setup')}</h2>
        <button type="button" onClick={onClose}>
          {t('Cerrar')}
        </button>
      </header>

      <p className="hint">
        {t(
          'Each MIDI controller (e.g. BCF2000 + Launchpad Mini) uses its own input+feedback universe so both receive independent LED and motorized-fader feedback.',
        )}
      </p>

      {error && (
        <p className="editor-error" role="alert">
          {error}
        </p>
      )}
      {doneMsg && <output className="notice">{doneMsg}</output>}

      {patchedMidiUniverses.length > 0 && (
        <div className="midi-patched-list">
          <span className="hint">{t('Active MIDI Controllers')}:</span>
          <ul>
            {patchedMidiUniverses.map((u) => (
              <li key={u.id}>
                <strong>
                  U{u.id} · {u.input?.line}
                </strong>
                {u.input?.profile && u.input.profile !== 'None' ? ` (${u.input.profile})` : ''}
                {' · '}
                {u.feedback ? (
                  <span>
                    {t('Feedback')}: {u.feedback.line}
                  </span>
                ) : (
                  <span className="editor-error">{t('No feedback port!')}</span>
                )}
              </li>
            ))}
          </ul>
        </div>
      )}

      {highlightedDevices.length > 0 && (
        <div className="fields">
          {highlightedDevices.map((dev) => {
            const key = `${dev.plugin}\u0000${dev.line}`
            const suggested = suggestProfileForLine(dev.line, io?.inputProfiles ?? [])
            const matchedOut = matchFeedbackLine(dev.line, midiFeedbackOptions)
            return (
              <button
                key={key}
                type="button"
                aria-pressed={selectedInput === key}
                onClick={() => {
                  setSelectedInput(key)
                  setSelectedProfile(suggested)
                  setSelectedFeedback(
                    matchedOut ? `${matchedOut.plugin}\u0000${matchedOut.line}` : '',
                  )
                  setTargetUniverse(pickTargetUniverseForMidiLine(universes, dev.line))
                }}
              >
                {dev.line}
                {suggested ? ` · ${suggested}` : ''}
              </button>
            )
          })}
          {highlightedDevices.length > 1 && (
            <button
              type="button"
              className="primary"
              disabled={busy}
              onClick={() => void autoPatchAll()}
            >
              {t('Auto-Patch All MIDI Devices')} ({highlightedDevices.length})
            </button>
          )}
        </div>
      )}

      <div className="sheet-form">
        <label className="field">
          <span>{t('MIDI Input Port')}</span>
          <select
            value={selectedInput}
            onChange={(e) => {
              const val = e.target.value
              setSelectedInput(val)
              const [, line = ''] = val.split('\u0000')
              const suggested = suggestProfileForLine(line, io?.inputProfiles ?? [])
              if (suggested) setSelectedProfile(suggested)
              const matchedOut = matchFeedbackLine(line, midiFeedbackOptions)
              if (matchedOut) setSelectedFeedback(`${matchedOut.plugin}\u0000${matchedOut.line}`)
              if (line) setTargetUniverse(pickTargetUniverseForMidiLine(universes, line))
            }}
          >
            <option value="">{t('(select MIDI input…)')}</option>
            {midiInputOptions.map((opt) => (
              <option key={`${opt.plugin}/${opt.line}`} value={`${opt.plugin}\u0000${opt.line}`}>
                {opt.plugin} · {opt.line}
              </option>
            ))}
          </select>
        </label>

        <label className="field">
          <span>{t('Controller Profile (.qxi)')}</span>
          <select value={selectedProfile} onChange={(e) => setSelectedProfile(e.target.value)}>
            <option value="">{t('(generic MIDI / none)')}</option>
            {(io?.inputProfiles ?? []).map((profile) => (
              <option key={profile} value={profile}>
                {profile}
              </option>
            ))}
          </select>
        </label>

        <label className="field">
          <span>{t('Feedback Output (LEDs / Motorized Faders)')}</span>
          <select value={selectedFeedback} onChange={(e) => setSelectedFeedback(e.target.value)}>
            <option value="">{t('(no feedback)')}</option>
            {midiFeedbackOptions.map((opt) => (
              <option key={`${opt.plugin}/${opt.line}`} value={`${opt.plugin}\u0000${opt.line}`}>
                {opt.plugin} · {opt.line}
              </option>
            ))}
          </select>
        </label>

        <label className="field">
          <span>{t('Target Input Universe')}</span>
          <select
            value={String(targetUniverse)}
            onChange={(e) =>
              setTargetUniverse(e.target.value === 'new' ? 'new' : Number(e.target.value))
            }
          >
            <option value="new">{t('+ Create new dedicated MIDI universe')}</option>
            {universes.map((u) => (
              <option key={u.id} value={String(u.id)}>
                {t('Universo')} {u.id}: {u.name}
                {u.input ? ` (${u.input.line})` : ''}
              </option>
            ))}
          </select>
        </label>

        <div className="sheet-actions">
          <button type="button" onClick={load} disabled={busy}>
            <Icon name="rotate" size={16} /> {t('Refresh Ports')}
          </button>
          <button
            type="button"
            className="primary"
            disabled={!selectedInput || busy}
            onClick={() => void applyPatch()}
          >
            {t('Patch MIDI Device')}
          </button>
        </div>
      </div>
    </Sheet>
  )
}
