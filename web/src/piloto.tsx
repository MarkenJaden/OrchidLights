/**
 * The autopilot, as the three people who meet it see it.
 *
 * The operator meets one button in the show bar: AUTO, lit when armed. Behind
 * it, a panel with what a hand reaches for mid-show -- which layers are the
 * autopilot's tonight, move on now, one is here -- and what the music is
 * doing, so "why did it not change?" has an answer on screen.
 *
 * The designer meets a rule on each function: which layer it belongs to, at
 * what energy it may play, and on what line of the music it comes in. And,
 * because nobody marks forty functions one by one, a table that shows them
 * all at once.
 *
 * Nothing here decides anything. The daemon does, on its own clock, with no
 * browser open; this draws what it says and sends it what somebody chose.
 */

import { useEffect, useRef, useState } from 'react'
import {
  type AutoEnter,
  type AutoLayerName,
  type AutoLevel,
  type AutoRole,
  type AutoRule,
  type Autopilot,
  type FunctionState,
  api,
} from './api'
import { t } from './i18n'
import { TareaIA, useIA } from './ia'
import { Icon } from './icons'
import { Segmented, Sheet, useDismiss } from './ui'

export const ROLE_LABEL: Record<AutoRole, string> = {
  look: 'Look',
  color: 'Color',
  position: 'Posición',
  accent: 'Acento',
}

const LAYER_LABEL: Record<AutoLayerName, string> = { ...ROLE_LABEL, tempo: 'Tempo' }
const LAYERS: AutoLayerName[] = ['look', 'color', 'position', 'accent', 'tempo']
const LEVELS: AutoLevel[] = ['low', 'mid', 'high']
const LEVEL_LABEL: Record<AutoLevel, string> = { low: 'Baja', mid: 'Media', high: 'Alta' }

const ENTERS: { value: AutoEnter; label: string }[] = [
  { value: 'bar', label: 'Cualquier compás' },
  { value: 'phrase', label: 'Principio de frase' },
  { value: 'section', label: 'Cambio de energía' },
  { value: 'drop', label: 'Solo en el drop' },
  { value: 'break', label: 'Solo en el bajón' },
]

/** What the autopilot never rotates through: a show is the whole evening on
 *  a timeline, and a script or a sound is not a look. */
const NOT_A_LOOK = new Set(['Show', 'Script', 'Audio', 'Video'])

const message = (error: unknown) => (error instanceof Error ? error.message : String(error))

/* -------------------------------------------------------------------------
   The show bar: AUTO, and the panel behind it
   ------------------------------------------------------------------------- */

export function PilotDock({
  pilot,
  beat,
  functions,
  onPilot,
  onError,
}: {
  /** Null until the daemon has spoken, and on a daemon that has no autopilot. */
  pilot: Autopilot | null
  /** The beat within the bar and the bar within the phrase, from the live
   *  feed: faster than the autopilot's own once-a-bar message. */
  beat: { beat: number; bar: number }
  functions: FunctionState[]
  /** What an action changed, to show at once rather than a bar later. */
  onPilot: (patch: Partial<Autopilot>) => void
  onError: (message: string) => void
}) {
  const [open, setOpen] = useState(false)
  const root = useRef<HTMLDivElement | null>(null)
  useDismiss(open, root, () => setOpen(false))

  if (pilot === null) return null

  const { state, clock, rules, settings } = pilot
  const nameOf = (id: number) => functions.find((f) => f.id === id)?.name ?? `#${id}`

  const act = <T,>(request: Promise<T>, then: (answer: T) => void) =>
    request.then(then).catch((error: unknown) => onError(message(error)))

  const setState = (body: Parameters<typeof api.setAutoState>[0]) =>
    act(api.setAutoState(body), (answer) => onPilot(answer))

  const beatNow = beat.beat > 0 ? beat.beat : clock.beat
  const barNow = beat.bar > 0 ? beat.bar : clock.bar

  return (
    <div className="pilot-dock" ref={root}>
      <button
        type="button"
        className="pilot-arm"
        aria-pressed={state.armed}
        data-parked={state.armed && state.parked}
        title={
          state.armed
            ? t('Piloto automático armado: cambia looks, colores y posiciones con la música')
            : t('Armar el piloto automático')
        }
        onClick={() => setState({ armed: !state.armed })}
      >
        AUTO
      </button>
      <button
        type="button"
        className="pilot-more"
        aria-label={t('Piloto automático: capas y música')}
        aria-expanded={open}
        onClick={() => setOpen((current) => !current)}
      >
        <Icon name="chevronDown" size={16} />
      </button>

      {open && (
        // biome-ignore lint/a11y/useSemanticElements: a popover under its button, not a modal; a <dialog> would take the page away
        <div className="pilot-panel" role="group" aria-label={t('Piloto automático')}>
          <div className="pilot-music">
            <div className="pilot-count">
              <strong className="num">{clock.bpm}</strong>
              <span className="hint">BPM</span>
              <span className="pilot-beats" aria-hidden="true">
                {Array.from({ length: clock.beatsPerBar }, (_, index) => (
                  // biome-ignore lint/suspicious/noArrayIndexKey: the dots are positions, not items
                  <span key={index} data-on={index + 1 === beatNow} />
                ))}
              </span>
              <span className="hint num">
                {t('compás')} {barNow}/{clock.barsPerPhrase}
              </span>
            </div>

            <div
              className="pilot-energy"
              role="meter"
              aria-label={t('Energía de la música')}
              aria-valuemin={0}
              aria-valuemax={100}
              aria-valuenow={Math.round(clock.energy * 100)}
              aria-valuetext={t(LEVEL_LABEL[clock.level])}
            >
              <span style={{ width: `${Math.round(clock.energy * 100)}%` }} />
            </div>

            <Segmented
              label={t('Energía')}
              size="s"
              value={clock.manualLevel ?? 'measured'}
              options={[
                {
                  value: 'measured',
                  label: clock.hearing
                    ? `${t('Medida')} · ${t(LEVEL_LABEL[clock.level])}`
                    : t('Medida'),
                  title: t('La energía la mide el audio'),
                },
                ...LEVELS.map((level) => ({
                  value: level,
                  label: t(LEVEL_LABEL[level]),
                  title: `${t('Fijar la energía en')} ${t(LEVEL_LABEL[level]).toLowerCase()}`,
                })),
              ]}
              onChange={(value) => setState({ energy: value === 'measured' ? null : value })}
            />

            <Segmented
              label={t('De dónde viene el pulso')}
              size="s"
              value={clock.source === 'audio' ? 'audio' : 'internal'}
              options={[
                { value: 'internal', label: t('Metrónomo') },
                { value: 'audio', label: 'Audio', title: t('El beat lo marca la música') },
              ]}
              onChange={(source) =>
                act(api.setBeat({ source }), (answer) =>
                  onPilot({ clock: { ...clock, source: answer.source as typeof clock.source } }),
                )
              }
            />

            {clock.unavailable && (
              <p className="hint" title={clock.unavailable}>
                {t('La mesa no tiene entrada de audio: la energía se fija a mano.')}
              </p>
            )}
            {state.armed && state.parked && (
              <p className="hint">{t('No suena música: el piloto espera a que vuelva.')}</p>
            )}
          </div>

          <ul className="list pilot-layers">
            {LAYERS.map((name) => {
              const layer = state.layers[name]
              const playing = typeof layer.current === 'number' ? nameOf(layer.current) : null
              const ruled =
                name === 'tempo' ? null : rules.filter((rule) => rule.role === name).length
              return (
                <li key={name} className="pilot-layer">
                  <button
                    type="button"
                    className="pilot-layer-toggle"
                    aria-pressed={layer.enabled}
                    title={
                      layer.enabled
                        ? `${t(LAYER_LABEL[name])}: ${t('la lleva el piloto. Pulsa para llevarla tú.')}`
                        : `${t(LAYER_LABEL[name])}: ${t('la llevas tú. Pulsa para dársela al piloto.')}`
                    }
                    onClick={() => setState({ layers: { [name]: !layer.enabled } })}
                  >
                    {t(LAYER_LABEL[name])}
                  </button>
                  <span className="pilot-layer-now">
                    {layer.held > 0 ? (
                      <span className="chip">
                        {t('tuya')} {layer.held} {t('compases')}
                      </span>
                    ) : playing !== null ? (
                      <>
                        <span className="pilot-playing">{playing}</span>
                        <span className="hint num">{layer.bars ?? 0} c.</span>
                      </>
                    ) : ruled === 0 ? (
                      <span className="hint">{t('sin funciones marcadas')}</span>
                    ) : null}
                  </span>
                  {(name === 'look' || name === 'color' || name === 'position') && (
                    <button
                      type="button"
                      className="icon-button"
                      disabled={!state.armed || !layer.enabled}
                      aria-label={`${t('Siguiente')} ${t(LAYER_LABEL[name]).toLowerCase()}`}
                      title={t('Que cambie en el siguiente compás')}
                      onClick={() => act(api.autoNext(name), (answer) => onPilot(answer))}
                    >
                      <Icon name="next" size={18} />
                    </button>
                  )}
                </li>
              )
            })}
          </ul>

          <div className="pilot-actions">
            <button
              type="button"
              disabled={!state.armed}
              title={t('Que cambien las tres capas en el siguiente compás')}
              onClick={() => act(api.autoNext(), (answer) => onPilot(answer))}
            >
              {t('Siguiente')}
            </button>
            <button
              type="button"
              title={t('El detector encuentra el pulso, no dónde empieza el compás: díselo tú')}
              onClick={() => act(api.autoDownbeat(), (answer) => onPilot(answer))}
            >
              {t('Uno aquí')}
            </button>
          </div>

          {rules.length === 0 && (
            <p className="hint">
              {t(
                'Ninguna función tiene regla todavía, así que el piloto no tiene entre qué elegir. Se marcan en Funciones → Piloto.',
              )}
            </p>
          )}
          {rules.length > 0 && settings.manualHold > 0 && (
            <p className="hint">
              {t('Si pulsas algo a mano, el piloto te deja esa capa')} {settings.manualHold}{' '}
              {t('compases. STOP lo desarma.')}
            </p>
          )}
        </div>
      )}
    </div>
  )
}

/* -------------------------------------------------------------------------
   One function's rule, in its editor
   ------------------------------------------------------------------------- */

type RulePatch = Partial<Omit<AutoRule, 'function'>>

function rulePatch(rule: AutoRule, patch: RulePatch) {
  const { function: _id, ...whole } = rule
  return { ...whole, ...patch }
}

export function PilotRule({
  fn,
  rule,
  onRun,
}: {
  fn: FunctionState
  rule: AutoRule | undefined
  onRun: (action: () => Promise<unknown>) => unknown
}) {
  /* Numbers are typed in full before they are sent: a hold of 16 passes
     through 1 on the way, and 1 is a real value somebody would regret. */
  const [hold, setHold] = useState({ min: '', max: '' })
  useEffect(() => {
    setHold({ min: String(rule?.hold.min ?? ''), max: String(rule?.hold.max ?? '') })
  }, [rule?.hold.min, rule?.hold.max])

  const write = (patch: RulePatch) => {
    if (rule === undefined) return
    onRun(() => api.setAutoRule(fn.id, rulePatch(rule, patch)))
  }

  const commitHold = () => {
    if (rule === undefined) return
    const min = Math.max(1, Math.round(Number(hold.min) || rule.hold.min))
    const typed = Math.max(0, Math.round(Number(hold.max) || 0))
    /* 0 is "no limit"; anything else cannot be shorter than the minimum. */
    const max = typed === 0 ? 0 : Math.max(typed, min)
    if (min !== rule.hold.min || max !== rule.hold.max) write({ hold: { min, max } })
    else setHold({ min: String(rule.hold.min), max: String(rule.hold.max) })
  }

  return (
    <section className="pilot-rule" aria-label={t('Piloto automático')}>
      <h3 className="group-title">{t('Piloto automático')}</h3>
      <Segmented
        label={t('Qué es para el piloto')}
        size="s"
        value={rule?.role ?? 'none'}
        options={[
          { value: 'none', label: t('Fuera'), title: t('El piloto no la toca') },
          { value: 'look', label: 'Look', title: t('Se arranca: una a la vez') },
          {
            value: 'color',
            label: 'Color',
            title: t('Se deja encima del look, pisando su color'),
          },
          { value: 'position', label: t('Posición'), title: t('Se arranca en su propia capa') },
          {
            value: 'accent',
            label: t('Acento'),
            title: t('Un golpe que dura lo que diga su mínimo'),
          },
        ]}
        onChange={(role) =>
          onRun(() =>
            role === 'none'
              ? api.removeAutoRule(fn.id)
              : /* A new role starts from that role's defaults: an accent that
                   inherited a look's eight bars would be a strobe for a verse. */
                api.setAutoRule(fn.id, { role }),
          )
        }
      />

      {rule === undefined ? (
        <p className="hint">{t('Sin regla, esta función no existe para el piloto.')}</p>
      ) : (
        <div className="fields">
          <fieldset className="pilot-energy-pick">
            <legend>{t('Cuándo: energía')}</legend>
            {LEVELS.map((level) => {
              const on = rule.energy.includes(level)
              return (
                <button
                  key={level}
                  type="button"
                  aria-pressed={on}
                  /* The last one stays: a rule for no energy is a rule that
                     never plays, and nobody means to write that. */
                  disabled={on && rule.energy.length === 1}
                  onClick={() =>
                    write({
                      energy: LEVELS.filter((one) =>
                        one === level ? !on : rule.energy.includes(one),
                      ),
                    })
                  }
                >
                  {t(LEVEL_LABEL[level])}
                </button>
              )
            })}
          </fieldset>

          <label className="field">
            <span>{t('Entra en')}</span>
            <select
              value={rule.enter}
              onChange={(event) => write({ enter: event.target.value as AutoEnter })}
            >
              {ENTERS.map((enter) => (
                <option key={enter.value} value={enter.value}>
                  {t(enter.label)}
                </option>
              ))}
            </select>
          </label>

          <label className="field">
            <span>{rule.role === 'accent' ? t('Dura (compases)') : t('Mínimo (compases)')}</span>
            <input
              type="number"
              min={1}
              inputMode="numeric"
              value={hold.min}
              onChange={(event) => setHold((now) => ({ ...now, min: event.target.value }))}
              onBlur={commitHold}
            />
          </label>

          {rule.role !== 'accent' && (
            <label className="field">
              <span>{t('Máximo (0: sin límite)')}</span>
              <input
                type="number"
                min={0}
                inputMode="numeric"
                value={hold.max}
                onChange={(event) => setHold((now) => ({ ...now, max: event.target.value }))}
                onBlur={commitHold}
              />
            </label>
          )}

          <label className="field">
            <span>{t('Peso en el sorteo')}</span>
            <select
              value={rule.weight}
              onChange={(event) => write({ weight: Number(event.target.value) })}
            >
              {Array.from({ length: 10 }, (_, index) => index + 1).map((weight) => (
                <option key={weight} value={weight}>
                  {weight}
                </option>
              ))}
            </select>
          </label>

          {rule.role === 'look' && (
            <label className="field">
              <span>{t('Tempo mientras suena')}</span>
              <select
                value={rule.speed}
                onChange={(event) => write({ speed: Number(event.target.value) })}
              >
                <option value={0.25}>÷4</option>
                <option value={0.5}>÷2</option>
                <option value={1}>{t('Al beat')}</option>
                <option value={2}>×2</option>
                <option value={4}>×4</option>
              </select>
            </label>
          )}
        </div>
      )}
    </section>
  )
}

/* -------------------------------------------------------------------------
   Every rule at once, and the settings of the whole
   ------------------------------------------------------------------------- */

export function PilotTable({
  pilot,
  functions,
  onChanged,
  onClose,
}: {
  pilot: Autopilot
  functions: FunctionState[]
  /** A rule or a setting was written: whoever holds the data re-reads it. */
  onChanged: () => void
  onClose: () => void
}) {
  const [error, setError] = useState<string | null>(null)
  const [busy, setBusy] = useState(false)
  /* The assistant, when this desk has one set up. */
  const ia = useIA()
  const [asking, setAsking] = useState(false)

  const candidates = functions.filter((fn) => !NOT_A_LOOK.has(fn.type))
  const ruleOf = new Map(pilot.rules.map((rule) => [rule.function, rule]))
  const pending = candidates.filter((fn) => !ruleOf.has(fn.id))
  const unmarked = pending.length

  const run = (action: () => Promise<unknown>) => {
    setError(null)
    return action()
      .then(onChanged)
      .catch((cause: unknown) => setError(message(cause)))
  }

  const settings = (patch: Parameters<typeof api.setAutoSettings>[0]) =>
    run(() => api.setAutoSettings(patch))

  /** Mark everything that has no rule with what it looks like it is. One
   *  gesture, so one undo: the daemon folds the batch into a single entry. */
  const propose = async () => {
    setBusy(true)
    setError(null)
    try {
      const { suggestions } = await api.autoSuggest()
      await api.undoBatch('proponer reglas del piloto')
      try {
        for (const one of suggestions) await api.setAutoRule(one.function, { role: one.role })
      } finally {
        await api.undoBatchEnd()
      }
      onChanged()
    } catch (cause) {
      setError(message(cause))
    } finally {
      setBusy(false)
    }
  }

  const { layers } = pilot.settings

  return (
    <Sheet label={t('Piloto automático')} size="l" onClose={onClose} className="pilot-sheet">
      <h2>{t('Piloto automático')}</h2>
      <p className="hint">
        {t(
          'El piloto elige, en cada compás, entre las funciones que marques aquí. Lo que no tiene regla no lo toca. Se arma con AUTO, en la barra del show.',
        )}
      </p>
      {error && <p className="editor-error">{error}</p>}

      <section className="settings-group" aria-label={t('Reglas')}>
        <div className="pilot-table-head">
          <h3 className="group-title">
            {t('Reglas')} ({pilot.rules.length})
          </h3>
          <div className="pilot-table-actions">
            <button
              type="button"
              disabled={busy || unmarked === 0}
              title={t(
                'Solo color es un color, solo pan y tilt una posición, solo shutter un acento; lo demás, un look. Se deshace de una vez.',
              )}
              onClick={() => void propose()}
            >
              {unmarked > 0 ? `${t('Proponer las')} ${unmarked} ${t('sin marcar')}` : t('Proponer')}
            </button>
            {ia && (
              <button
                type="button"
                disabled={busy || unmarked === 0}
                title={t(
                  'La IA mira qué es cada función sin marcar y le da capa, energía y cuándo entra. Se deshace de una vez.',
                )}
                onClick={() => setAsking(true)}
              >
                {t('Proponer con IA')}
              </button>
            )}
          </div>
        </div>

        {asking && ia && (
          <TareaIA
            titulo={t('Proponer con IA')}
            explicacion={`La IA mira las ${unmarked} funciones sin marcar —su nombre, su carpeta y lo que escriben— y da a cada una su capa, con qué energía suena y cuándo entra. Las que no son del show las deja sin regla y dice por qué. Las reglas que ya hay no las toca.`}
            etiqueta="Qué debe tener en cuenta"
            ejemplo="Es una boda: nada de estrobos, y los looks de «Baile» solo con energía alta"
            hacer={async (instruccion, control) => {
              const { reglasConIA } = await import('./encargos')
              const resumen = await reglasConIA(
                { ajustes: ia, pendientes: pending, funciones: functions, pilot, instruccion },
                control,
              )
              onChanged()
              return resumen
            }}
            onClose={() => setAsking(false)}
          />
        )}

        {candidates.length === 0 ? (
          <p className="hint">{t('Este proyecto no tiene funciones que marcar.')}</p>
        ) : (
          <table className="pilot-table">
            <thead>
              <tr>
                <th scope="col">{t('Función')}</th>
                <th scope="col">{t('Capa')}</th>
                {LEVELS.map((level) => (
                  <th scope="col" key={level}>
                    {t(LEVEL_LABEL[level])}
                  </th>
                ))}
                <th scope="col">{t('Entra en')}</th>
              </tr>
            </thead>
            <tbody>
              {candidates.map((fn) => {
                const rule = ruleOf.get(fn.id)
                return (
                  <tr key={fn.id} data-ruled={rule !== undefined}>
                    <th scope="row">
                      {fn.name} <span className="hint">{fn.type}</span>
                    </th>
                    <td>
                      <select
                        aria-label={`${t('Capa de')} ${fn.name}`}
                        value={rule?.role ?? ''}
                        onChange={(event) =>
                          run(() =>
                            event.target.value === ''
                              ? api.removeAutoRule(fn.id)
                              : api.setAutoRule(fn.id, { role: event.target.value as AutoRole }),
                          )
                        }
                      >
                        <option value="">—</option>
                        {(Object.keys(ROLE_LABEL) as AutoRole[]).map((role) => (
                          <option key={role} value={role}>
                            {t(ROLE_LABEL[role])}
                          </option>
                        ))}
                      </select>
                    </td>
                    {LEVELS.map((level) => {
                      const on = rule?.energy.includes(level) === true
                      return (
                        <td key={level}>
                          <input
                            type="checkbox"
                            aria-label={`${fn.name} ${t('con energía')} ${t(LEVEL_LABEL[level]).toLowerCase()}`}
                            checked={on}
                            disabled={rule === undefined || (on && rule.energy.length === 1)}
                            onChange={() =>
                              rule &&
                              run(() =>
                                api.setAutoRule(
                                  fn.id,
                                  rulePatch(rule, {
                                    energy: LEVELS.filter((one) =>
                                      one === level ? !on : rule.energy.includes(one),
                                    ),
                                  }),
                                ),
                              )
                            }
                          />
                        </td>
                      )
                    })}
                    <td>
                      <select
                        aria-label={`${t('Cuándo entra')} ${fn.name}`}
                        value={rule?.enter ?? ''}
                        disabled={rule === undefined}
                        onChange={(event) =>
                          rule &&
                          run(() =>
                            api.setAutoRule(
                              fn.id,
                              rulePatch(rule, { enter: event.target.value as AutoEnter }),
                            ),
                          )
                        }
                      >
                        {rule === undefined && <option value="">—</option>}
                        {ENTERS.map((enter) => (
                          <option key={enter.value} value={enter.value}>
                            {t(enter.label)}
                          </option>
                        ))}
                      </select>
                    </td>
                  </tr>
                )
              })}
            </tbody>
          </table>
        )}
        <p className="hint">
          {t(
            'El mínimo y el máximo de compases, el peso y el tempo de cada una están en su editor.',
          )}
        </p>
      </section>

      <section className="settings-group" aria-label={t('Capas')}>
        <h3 className="group-title">{t('Capas')}</h3>
        <div className="pilot-layer-settings">
          {LAYERS.map((name) => (
            <div key={name} className="pilot-layer-setting">
              <button
                type="button"
                aria-pressed={layers[name].enabled}
                title={t('Si el piloto decide en esta capa cuando se arma')}
                onClick={() => settings({ layers: { [name]: { enabled: !layers[name].enabled } } })}
              >
                {t(LAYER_LABEL[name])}
              </button>
              {layers[name].order !== undefined && (
                <Segmented
                  label={`${t('Orden de')} ${t(LAYER_LABEL[name]).toLowerCase()}`}
                  size="s"
                  value={layers[name].order ?? 'random'}
                  options={[
                    {
                      value: 'random',
                      label: t('Sorteo'),
                      title: t('Por peso, sin repetir la anterior'),
                    },
                    {
                      value: 'sequence',
                      label: t('En orden'),
                      title: t('La siguiente de la lista'),
                    },
                  ]}
                  onChange={(order) =>
                    settings({ layers: { [name]: { enabled: layers[name].enabled, order } } })
                  }
                />
              )}
            </div>
          ))}
        </div>
      </section>

      <section className="settings-group" aria-label={t('La cuenta')}>
        <h3 className="group-title">{t('La cuenta')}</h3>
        <div className="fields">
          <NumberField
            label={t('Beats por compás')}
            value={pilot.settings.beatsPerBar}
            min={1}
            max={16}
            onCommit={(beatsPerBar) => settings({ beatsPerBar })}
          />
          <NumberField
            label={t('Compases por frase')}
            value={pilot.settings.barsPerPhrase}
            min={1}
            max={64}
            onCommit={(barsPerPhrase) => settings({ barsPerPhrase })}
          />
          <NumberField
            label={t('Compases que respeta tu pulsación')}
            value={pilot.settings.manualHold}
            min={0}
            max={1024}
            onCommit={(manualHold) => settings({ manualHold })}
          />
          <NumberField
            label={t('Silencio para aparcar (s; 0: nunca)')}
            value={pilot.settings.silence.after}
            min={0}
            max={600}
            onCommit={(after) => settings({ silence: { after } })}
          />
          <label className="field">
            <span>{t('En silencio, dejar')}</span>
            <select
              value={pilot.settings.silence.function ?? ''}
              onChange={(event) =>
                settings({
                  silence: {
                    function: event.target.value === '' ? null : Number(event.target.value),
                  },
                })
              }
            >
              <option value="">{t('Nada')}</option>
              {functions.map((fn) => (
                <option key={fn.id} value={fn.id}>
                  {fn.name}
                </option>
              ))}
            </select>
          </label>
        </div>
      </section>

      <div className="sheet-actions">
        <button type="button" className="primary" onClick={onClose}>
          {t('Listo')}
        </button>
      </div>
    </Sheet>
  )
}

/** A number that is sent when the field is left, not while it is typed. */
function NumberField({
  label,
  value,
  min,
  max,
  onCommit,
}: {
  label: string
  value: number
  min: number
  max: number
  onCommit: (value: number) => void
}) {
  const [text, setText] = useState(String(value))
  useEffect(() => setText(String(value)), [value])

  return (
    <label className="field">
      <span>{label}</span>
      <input
        type="number"
        inputMode="numeric"
        min={min}
        max={max}
        value={text}
        onChange={(event) => setText(event.target.value)}
        onBlur={() => {
          const typed = Math.round(Number(text))
          const bounded = Number.isFinite(typed) ? Math.min(max, Math.max(min, typed)) : value
          if (bounded !== value) onCommit(bounded)
          else setText(String(value))
        }}
      />
    </label>
  )
}
