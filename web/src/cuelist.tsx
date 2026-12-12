/**
 * A cue list: the control a show is actually run from.
 *
 * A cue list is a chaser plus transport. The steps come from the chaser, the
 * cue that is up comes from the live feed, and the buttons go back over the
 * same socket -- so two people running the same show from two phones see the
 * same cue, because neither of them is the source of truth.
 */

import { useEffect, useState } from 'react'
import { type FunctionState, api } from './api'
import { t } from './i18n'
import { Icon } from './icons'
import type { VcWidget } from './layout'
import { Slider } from './slider'

export interface Step {
  index: number
  function: number
  name: string
  /** The operator's own name for the step, absent when it just wears its
   *  function's. */
  note?: string
  fadeIn: number
  hold: number
  fadeOut: number
  duration: number
  /** Sequence steps: the DMX this step holds. */
  values?: { fixture: number; channel: number; value: number }[]
}

export function CueList({
  widget,
  style,
  functions,
  onCommand,
  onSideFader,
}: {
  widget: VcWidget
  style: React.CSSProperties
  functions: FunctionState[]
  onCommand: (
    chaser: number,
    action: 'play' | 'stop' | 'next' | 'previous' | 'step',
    index?: number,
  ) => void
  /** The side fader, when the widget declares one. */
  onSideFader?: (chaser: number, mode: string, value: number) => void
}) {
  const chaser = widget.chaserId
  const [steps, setSteps] = useState<Step[] | null>(null)
  const [error, setError] = useState<string | null>(null)

  useEffect(() => {
    /* The same guard the render uses: the unset sentinel draws "sin chaser",
       and a widget drawn as having no chaser must not ask the daemon for the
       body of function 4294967295. */
    if (chaser === undefined || chaser >= 0xffffffff) return
    let live = true
    api
      .functionBody(chaser)
      .then((body) => live && setSteps(body.steps ?? []))
      .catch((e) => live && setError(e instanceof Error ? e.message : String(e)))
    return () => {
      live = false
    }
  }, [chaser])

  if (chaser === undefined || chaser >= 0xffffffff) {
    return (
      <div className="widget unsupported" style={style}>
        <span>
          {widget.caption || t('Cue list')}
          <br />
          <small>{t('sin chaser')}</small>
        </span>
      </div>
    )
  }

  // The live one, not the one fetched with the steps: this is what makes the
  // list follow the show rather than describe it.
  const state = functions.find((f) => f.id === chaser)
  const current = state?.running ? (state.step ?? -1) : -1

  return (
    <div
      className="widget cuelist"
      style={style}
      data-running={state?.running === true}
      data-sidefader={widget.sideFaderMode !== undefined}
    >
      <div className="cuelist-head">
        <strong>{widget.caption || state?.name || t('Cue list')}</strong>
        <span className="spacer" />
        <button
          type="button"
          className="cuelist-transport"
          aria-label={t('Anterior')}
          onClick={() => onCommand(chaser, 'previous')}
        >
          <Icon name="previous" />
        </button>
        <button
          type="button"
          className="cuelist-transport"
          aria-label={state?.running ? t('Parar') : t('Reproducir')}
          aria-pressed={state?.running === true}
          onClick={() => onCommand(chaser, state?.running ? 'stop' : 'play')}
        >
          <Icon name={state?.running ? 'stop' : 'play'} />
        </button>
        <button
          type="button"
          className="cuelist-transport"
          aria-label={t('Siguiente')}
          onClick={() => onCommand(chaser, 'next')}
        >
          <Icon name="next" />
        </button>
      </div>

      {widget.sideFaderMode !== undefined && onSideFader !== undefined && (
        <label className="cuelist-sidefader">
          <span className="hint">
            {widget.sideFaderMode === 'Crossfade' ? t('Crossfade') : t('Pasos')}
          </span>
          <Slider
            min={0}
            max={255}
            defaultValue={255}
            aria-label={
              widget.sideFaderMode === 'Crossfade'
                ? t('Crossfade al siguiente cue')
                : t('Fader de pasos')
            }
            onChange={(e) =>
              onSideFader(chaser, widget.sideFaderMode as string, Number(e.target.value))
            }
          />
        </label>
      )}

      {error && <p className="hint">{error}</p>}

      <ol className="cuelist-steps">
        {(steps ?? []).map((step) => (
          <li key={step.index} data-current={step.index === current}>
            {/* Jumping straight to a cue: on a desk this is what the operator
                does when the show skips a number. */}
            <button type="button" onClick={() => onCommand(chaser, 'step', step.index)}>
              <span className="cue-number">{step.index + 1}</span>
              <span className="cue-name">{step.name}</span>
              <span className="cue-time">{formatTime(step)}</span>
            </button>
          </li>
        ))}
      </ol>

      {steps !== null && steps.length === 0 && (
        <p className="hint">{t('Este chaser no tiene pasos.')}</p>
      )}
    </div>
  )
}

/** Fade in / hold, the two an operator reads off a cue sheet. */
function formatTime(step: Step) {
  const seconds = (ms: number) => (ms >= 1000 ? `${(ms / 1000).toFixed(1)}s` : `${ms}ms`)
  return `${seconds(step.fadeIn)} / ${seconds(step.hold)}`
}
