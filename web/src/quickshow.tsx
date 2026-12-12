import { useEffect, useState } from 'react'
import { type FixtureDetail, type FixtureState, api } from './api'
import { t } from './i18n'
import type { VcWidget } from './layout'
import { Sheet } from './ui'
import { placeBelow } from './widgets'

interface ClassifiedRig {
  dimmerChannels: { fixture: number; channel: number }[]
  colorFixtures: {
    fixture: number
    r: number
    g: number
    b: number
    w?: number
    a?: number
  }[]
  strobeChannels: { fixture: number; channel: number; value: number }[]
  movingHeadChannels: { fixture: number; pan: number; tilt: number }[]
  movingHeads: number
}

export const COLOR_PRESETS: { name: string; hex: string; rgb: [number, number, number] }[] = [
  { name: 'Red', hex: '#ef4444', rgb: [255, 0, 0] },
  { name: 'Orange', hex: '#f97316', rgb: [255, 96, 0] },
  { name: 'Amber', hex: '#f59e0b', rgb: [255, 165, 0] },
  { name: 'Yellow', hex: '#eab308', rgb: [255, 225, 0] },
  { name: 'Lime', hex: '#84cc16', rgb: [140, 255, 0] },
  { name: 'Green', hex: '#22c55e', rgb: [0, 255, 0] },
  { name: 'Cyan', hex: '#06b6d4', rgb: [0, 220, 255] },
  { name: 'Blue', hex: '#3b82f6', rgb: [0, 60, 255] },
  { name: 'Indigo', hex: '#6366f1', rgb: [75, 0, 255] },
  { name: 'Purple', hex: '#a855f7', rgb: [170, 0, 255] },
  { name: 'Magenta', hex: '#d946ef', rgb: [255, 0, 200] },
  { name: 'White', hex: '#f8fafc', rgb: [255, 255, 255] },
]

const DIMMER_PRESETS: { name: string; value: number; hex: string }[] = [
  { name: '25%', value: 64, hex: '#475569' },
  { name: '50%', value: 128, hex: '#64748b' },
  { name: '75%', value: 191, hex: '#d97706' },
  { name: '100%', value: 255, hex: '#f59e0b' },
]

const POSITION_PRESETS: {
  name: string
  pan: (index: number, count: number) => number
  tilt: number
  hex: string
}[] = [
  { name: 'Center', pan: () => 128, tilt: 128, hex: '#38bdf8' },
  {
    name: 'Fan Out',
    pan: (i, count) => (count <= 1 ? 128 : Math.round(90 + (i / (count - 1)) * 76)),
    tilt: 112,
    hex: '#818cf8',
  },
  { name: 'Crowd', pan: () => 128, tilt: 92, hex: '#c084fc' },
  { name: 'Stage Down', pan: () => 128, tilt: 175, hex: '#2dd4bf' },
]

export function classifyFixtures(details: FixtureDetail[]): ClassifiedRig {
  const dimmerChannels: { fixture: number; channel: number }[] = []
  const colorFixtures: ClassifiedRig['colorFixtures'] = []
  const strobeChannels: { fixture: number; channel: number; value: number }[] = []
  const movingHeadChannels: ClassifiedRig['movingHeadChannels'] = []

  for (const fx of details) {
    const chs = fx.channelList ?? []
    const r = chs.find((c) => /^red\b/i.test(c.name))
    const g = chs.find((c) => /^green\b/i.test(c.name))
    const b = chs.find((c) => /^blue\b/i.test(c.name))
    const w = chs.find((c) => /^white\b/i.test(c.name))
    const a = chs.find((c) => /^amber\b/i.test(c.name))
    if (r && g && b) {
      colorFixtures.push({
        fixture: fx.id,
        r: r.index,
        g: g.index,
        b: b.index,
        ...(w ? { w: w.index } : {}),
        ...(a ? { a: a.index } : {}),
      })
    }

    const dimmers = chs.filter(
      (c) =>
        (c.group === 'Intensity' && !/^(red|green|blue|white|amber|uv)/i.test(c.name)) ||
        /dimmer|master/i.test(c.name),
    )
    for (const d of dimmers) dimmerChannels.push({ fixture: fx.id, channel: d.index })

    const shutters = chs.filter((c) => c.group === 'Shutter' || /strobe|shutter/i.test(c.name))
    for (const s of shutters) strobeChannels.push({ fixture: fx.id, channel: s.index, value: 230 })
    if (shutters.length === 0) {
      for (const d of dimmers) strobeChannels.push({ fixture: fx.id, channel: d.index, value: 255 })
    }

    const pan = chs.find((c) => c.group === 'Pan' && !/fine/i.test(c.name))
    const tilt = chs.find((c) => c.group === 'Tilt' && !/fine/i.test(c.name))
    if (pan && tilt) {
      movingHeadChannels.push({ fixture: fx.id, pan: pan.index, tilt: tilt.index })
    }
  }

  return {
    dimmerChannels,
    colorFixtures,
    strobeChannels,
    movingHeadChannels,
    movingHeads: movingHeadChannels.length,
  }
}

/**
 * Generates ready-to-play scenes, Override color buttons, a speed-controllable
 * Color Chase, Speed Dial, and Master fader from whatever fixtures are patched.
 */
export function QuickShowModal({
  fixtures,
  vcRoot,
  onGenerated,
  onClose,
}: {
  fixtures: FixtureState[]
  vcRoot: VcWidget | null
  onGenerated: () => void
  onClose: () => void
}) {
  const [rig, setRig] = useState<ClassifiedRig | null>(null)
  const [loading, setLoading] = useState(true)
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<string | null>(null)

  const [makeColors, setMakeColors] = useState(true)
  const [makeChase, setMakeChase] = useState(true)
  const [makeDimmer, setMakeDimmer] = useState(true)
  const [makePositions, setMakePositions] = useState(true)
  const [makeStrobe, setMakeStrobe] = useState(true)

  useEffect(() => {
    let live = true
    setLoading(true)
    Promise.all(fixtures.map((f) => api.fixture(f.id)))
      .then((details) => {
        if (live) setRig(classifyFixtures(details))
      })
      .catch((e: unknown) => {
        if (live) setError(e instanceof Error ? e.message : String(e))
      })
      .finally(() => {
        if (live) setLoading(false)
      })
    return () => {
      live = false
    }
  }, [fixtures])

  const generate = async () => {
    if (!rig) return
    setBusy(true)
    setError(null)
    try {
      const baseChildren = [...(vcRoot?.children ?? [])]
      const nextY = () => placeBelow(baseChildren, 'button').y

      await api.undoBatch('Quick Show')
      try {
        const createdColorSceneIds: number[] = []

        if (makeDimmer && rig.dimmerChannels.length > 0) {
          const masterScene = await api.createFunction('Scene', 'Quick / Master Dimmer')
          for (const ch of rig.dimmerChannels) {
            await api.setSceneValue(masterScene.id, ch.fixture, ch.channel, 255)
          }
          const dimFrameY = nextY()
          const dimFrame = await api.addWidget({
            type: 'soloframe',
            caption: 'Quick Dimmer',
            geometry: { x: 20, y: dimFrameY, width: 640, height: 90 },
          })
          const dimFrameId = Number(dimFrame.id)
          baseChildren.push({
            type: 'soloframe',
            id: dimFrameId,
            geometry: { x: 20, y: dimFrameY, width: 640, height: 90 },
          })
          for (let i = 0; i < DIMMER_PRESETS.length; i++) {
            const dp = DIMMER_PRESETS[i]
            if (!dp) continue
            const scene = await api.createFunction('Scene', `Quick Dimmer / ${dp.name}`)
            for (const ch of rig.dimmerChannels) {
              await api.setSceneValue(scene.id, ch.fixture, ch.channel, dp.value)
            }
            await api.addWidget({
              type: 'button',
              parent: dimFrameId,
              caption: dp.name,
              geometry: { x: 10 + i * 150, y: 28, width: 140, height: 50 },
              functionId: scene.id,
              action: 'Toggle',
              background: dp.hex,
            })
          }

          const faderY = nextY()
          const slider = await api.addWidget({
            type: 'slider',
            caption: 'Master Level',
            geometry: { x: 20, y: faderY, width: 70, height: 220 },
            sliderMode: 'Level',
            levelChannels: rig.dimmerChannels,
          })
          baseChildren.push({
            type: 'slider',
            id: Number(slider.id),
            geometry: { x: 20, y: faderY, width: 70, height: 220 },
          })
        }

        if (makeColors && rig.colorFixtures.length > 0) {
          const frameY = nextY()
          const frame = await api.addWidget({
            type: 'soloframe',
            caption: 'Quick Colors',
            geometry: { x: 20, y: frameY, width: 640, height: 210 },
          })
          const frameId = Number(frame.id)
          baseChildren.push({
            type: 'soloframe',
            id: frameId,
            geometry: { x: 20, y: frameY, width: 640, height: 210 },
          })

          for (let i = 0; i < COLOR_PRESETS.length; i++) {
            const preset = COLOR_PRESETS[i]
            if (!preset) continue
            const scene = await api.createFunction('Scene', `Quick Color / ${preset.name}`)
            createdColorSceneIds.push(scene.id)
            for (const cf of rig.colorFixtures) {
              await api.setSceneValue(scene.id, cf.fixture, cf.r, preset.rgb[0])
              await api.setSceneValue(scene.id, cf.fixture, cf.g, preset.rgb[1])
              await api.setSceneValue(scene.id, cf.fixture, cf.b, preset.rgb[2])
              if (cf.w !== undefined && preset.name === 'White') {
                await api.setSceneValue(scene.id, cf.fixture, cf.w, 255)
              }
            }
            const col = i % 4
            const row = Math.floor(i / 4)
            await api.addWidget({
              type: 'button',
              parent: frameId,
              caption: preset.name,
              geometry: { x: 10 + col * 150, y: 30 + row * 58, width: 140, height: 50 },
              functionId: scene.id,
              action: 'Override',
              background: preset.hex,
            })
          }
        }

        if (makePositions && rig.movingHeadChannels.length > 0) {
          const posY = nextY()
          const posFrame = await api.addWidget({
            type: 'soloframe',
            caption: 'Quick Positions',
            geometry: { x: 20, y: posY, width: 640, height: 90 },
          })
          const posFrameId = Number(posFrame.id)
          baseChildren.push({
            type: 'soloframe',
            id: posFrameId,
            geometry: { x: 20, y: posY, width: 640, height: 90 },
          })

          for (let i = 0; i < POSITION_PRESETS.length; i++) {
            const pos = POSITION_PRESETS[i]
            if (!pos) continue
            const scene = await api.createFunction('Scene', `Quick Position / ${pos.name}`)
            for (let m = 0; m < rig.movingHeadChannels.length; m++) {
              const mh = rig.movingHeadChannels[m]
              if (!mh) continue
              await api.setSceneValue(
                scene.id,
                mh.fixture,
                mh.pan,
                pos.pan(m, rig.movingHeadChannels.length),
              )
              await api.setSceneValue(scene.id, mh.fixture, mh.tilt, pos.tilt)
            }
            await api.addWidget({
              type: 'button',
              parent: posFrameId,
              caption: pos.name,
              geometry: { x: 10 + i * 150, y: 28, width: 140, height: 50 },
              functionId: scene.id,
              action: 'Toggle',
              background: pos.hex,
            })
          }
        }

        if (makeChase && createdColorSceneIds.length >= 2) {
          const chase = await api.createFunction('Chaser', 'Quick / Color Chase')
          await api.patchFunction(chase.id, {
            fadeInMode: 'common',
            fadeOutMode: 'common',
            durationMode: 'common',
            fadeIn: 200,
            duration: 1000,
          })
          for (const id of createdColorSceneIds) {
            await api.addChaserStep(chase.id, { function: id })
          }

          const rowY = nextY()
          const chaseBtn = await api.addWidget({
            type: 'button',
            caption: 'Color Chase',
            geometry: { x: 20, y: rowY, width: 150, height: 60 },
            functionId: chase.id,
            action: 'Toggle',
            background: '#22d3ee',
          })
          baseChildren.push({
            type: 'button',
            id: Number(chaseBtn.id),
            geometry: { x: 20, y: rowY, width: 150, height: 60 },
          })

          const dial = await api.addWidget({
            type: 'speeddial',
            caption: 'Chase Speed',
            geometry: { x: 185, y: rowY, width: 180, height: 120 },
            speedMs: 1000,
            speedMin: 100,
            speedMax: 8000,
            speedTargets: [{ functionId: chase.id, fadeIn: 0, fadeOut: 0, duration: 6 }],
          })
          baseChildren.push({
            type: 'speeddial',
            id: Number(dial.id),
            geometry: { x: 185, y: rowY, width: 180, height: 120 },
          })
        }

        if (makeStrobe && rig.strobeChannels.length > 0) {
          const strobe = await api.createFunction('Scene', 'Quick / Strobe')
          for (const ch of rig.strobeChannels) {
            await api.setSceneValue(strobe.id, ch.fixture, ch.channel, ch.value)
          }
          const y = nextY()
          await api.addWidget({
            type: 'button',
            caption: 'Strobe / Flash',
            geometry: { x: 20, y, width: 150, height: 60 },
            functionId: strobe.id,
            action: 'Flash',
            flashOverride: true,
            flashForceLTP: true,
            background: '#f8fafc',
          })
        }

        onGenerated()
        onClose()
      } finally {
        await api.undoBatchEnd()
      }
    } catch (e: unknown) {
      setError(e instanceof Error ? e.message : String(e))
    } finally {
      setBusy(false)
    }
  }

  return (
    <Sheet label={t('Quick Show Generator')} size="m" onClose={onClose}>
      <header className="sheet-head">
        <h2>{t('Quick Show Generator')}</h2>
        <button type="button" onClick={onClose}>
          {t('Cerrar')}
        </button>
      </header>

      <p className="hint">
        {t(
          'Automatically generates ready-to-play scenes, Override color buttons, a speed-controllable Color Chase, Speed Dial, and Master dimmer fader from your patched fixtures. Everything creates in one undoable batch.',
        )}
      </p>

      {error && (
        <p className="editor-error" role="alert">
          {error}
        </p>
      )}

      {loading ? (
        <p className="hint">{t('Scanning patched fixtures…')}</p>
      ) : fixtures.length === 0 || !rig ? (
        <p className="hint">
          {t(
            'No fixtures patched yet. Patch fixtures first under Build → Patch (or import a ColorSource .lsf).',
          )}
        </p>
      ) : (
        <div className="sheet-form">
          <div className="notice">
            <span>
              {fixtures.length} {t('fixtures')} · {rig.colorFixtures.length} RGB ·{' '}
              {rig.dimmerChannels.length} {t('dimmers')} · {rig.movingHeads} {t('moving heads')}
            </span>
          </div>

          <label className="field row-field">
            <input
              type="checkbox"
              checked={makeDimmer && rig.dimmerChannels.length > 0}
              disabled={rig.dimmerChannels.length === 0}
              onChange={(e) => setMakeDimmer(e.target.checked)}
            />
            <span>{t('Dimmer Presets (25% / 50% / 75% / 100%) + Master Level fader')}</span>
          </label>

          <label className="field row-field">
            <input
              type="checkbox"
              checked={makeColors && rig.colorFixtures.length > 0}
              disabled={rig.colorFixtures.length === 0}
              onChange={(e) => setMakeColors(e.target.checked)}
            />
            <span>{t('12 Color Presets (Solo Frame of Override buttons)')}</span>
          </label>

          <label className="field row-field">
            <input
              type="checkbox"
              checked={makePositions && rig.movingHeadChannels.length > 0}
              disabled={rig.movingHeadChannels.length === 0}
              onChange={(e) => setMakePositions(e.target.checked)}
            />
            <span>{t('4 Moving Head Positions (Center / Fan Out / Crowd / Stage)')}</span>
          </label>

          <label className="field row-field">
            <input
              type="checkbox"
              checked={makeChase && makeColors && rig.colorFixtures.length > 0}
              disabled={!makeColors || rig.colorFixtures.length === 0}
              onChange={(e) => setMakeChase(e.target.checked)}
            />
            <span>{t('Color Chase + Speed Dial')}</span>
          </label>

          <label className="field row-field">
            <input
              type="checkbox"
              checked={makeStrobe && rig.strobeChannels.length > 0}
              disabled={rig.strobeChannels.length === 0}
              onChange={(e) => setMakeStrobe(e.target.checked)}
            />
            <span>{t('Strobe / Blinder Flash button')}</span>
          </label>

          <div className="sheet-actions">
            <button type="button" onClick={onClose}>
              {t('Cancelar')}
            </button>
            <button
              type="button"
              className="primary"
              disabled={busy}
              onClick={() => void generate()}
            >
              {busy ? t('Generating…') : t('Generate Quick Show')}
            </button>
          </div>
        </div>
      )}
    </Sheet>
  )
}
