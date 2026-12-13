import { Fragment, useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { Suspense, lazy } from 'react'
import {
  type Autopilot,
  type FixtureState,
  type FunctionState,
  type ProjectState,
  type WidgetPatch,
  api,
} from './api'
import type { GrandMasterState } from './api'
import { Unauthorized } from './api'
import { type LayoutRows, moveWidget, resolveRows, rowsToLayout } from './arrange'
import { AssistantSettings } from './asistente'
import { AudioTriggers } from './audiotriggers'
import { CueList } from './cuelist'
import { type Insertion, insertionAt, isNoop, sameInsertion } from './drag'
import { WidgetEditor } from './editor'
import { Functions } from './functions'
import { type Lang, currentLang, setLang, t } from './i18n'
import { enterBrowserKiosk, kioskInLocation, leaveBrowserKiosk } from './kiosk'
import {
  type Row,
  type VcWidget,
  childrenOnPage,
  groupIntoRows,
  growFactor,
  isContainer,
  pagesOf,
} from './layout'
import { type Connection, Live } from './live'
import { BpmDock, GrandMasterDock, StopAll } from './maestro'
import { MatrixWidget } from './matrix'
import { Mesa } from './mesa'
import {
  MidiDeviceWizard,
  type MidiLearnTarget,
  MidiMappingBar,
  isMidiMappable,
  isMidiPlugin,
  midiBadgeText,
} from './midi'
import { Montaje } from './montaje'
import { Nav } from './nav'
import { PilotDock } from './piloto'
import { Plan } from './plan'
import { type MenuExtra, ProjectMenu } from './proyecto'
import { QuickShowModal } from './quickshow'
import { splitHeading, toSections } from './sections'
import { Setup } from './setup'
import {
  enterKiosk,
  isShell,
  leaveKiosk,
  resolveClose,
  takePendingOpen,
  toggleFullscreen,
} from './shell'

const Stage3D = lazy(() => import('./stage3d'))
const Conversacion = lazy(() => import('./conversacion'))
import { Icon } from './icons'
import { RemotePanel } from './remote'
import { Slider } from './slider'
import { keySequenceOf, typingSomewhere } from './teclas'
import { CHROME, type Theme, storeTheme, storedTheme, togglePass } from './tema'
import { getToken, setToken } from './token'
import { Segmented, Sheet, Toast, type ToastState, dialogo, useMedia } from './ui'
import type { View } from './views'
import { DumpButton } from './volcado'
import { CREATABLE, placeBelow } from './widgets'
import { XYPad } from './xypad'

/** The arrangement a project actually carries. A page without rows is what a
 *  reset leaves in the daemon's memory: for the screen it is the same as no
 *  arrangement at all, and must fall back to geometry the same way. */
function storedRows(l: { pages: { id: number; rows: number[][] }[] }): LayoutRows | null {
  const rows = l.pages[0]?.rows
  return rows !== undefined && rows.length > 0 ? rows : null
}

/**
 * What the console is for right now.
 *
 * 'run' fires functions. 'arrange' reorders. 'edit' changes what the widgets
 * are. They are exclusive on purpose: in arrange mode a tap must never also
 * press the button it is moving, and the same goes for editing it.
 */
type Mode = 'run' | 'arrange' | 'edit' | 'midi'

/**
 * Which half of the application is on screen.
 *
 * 'console' is the desk. 'setup' is the patch -- universes, their output, and
 * the fixtures in them -- which is what makes light come out and which, until
 * now, was reachable only with curl.
 */

/** Transport for a cue list: a chaser plus next and previous. */
type CueAction = 'play' | 'stop' | 'next' | 'previous' | 'step'

export function App() {
  const [connection, setConnection] = useState<Connection>('connecting')
  const [functions, setFunctions] = useState<FunctionState[]>([])
  const [vc, setVc] = useState<VcWidget | null>(null)
  const [page, setPage] = useState(0)
  // Persisted: an operator picks blackout mode once, at the start of the night,
  // and should not have to find the button again on every page load.
  const [theme, setTheme] = useState<Theme>(storedTheme)
  const [error, setError] = useState<string | null>(null)
  /* The daemon's word, not this client's memory of pressing the button:
     seeded from /status and kept fresh by the feed, so a blackout engaged
     from a phone shows up here too. */
  const [blackout, setBlackout] = useState(false)
  const [grandMaster, setGrandMaster] = useState<GrandMasterState | null>(null)
  /* What the Simple Desk holds, per universe. The authoritative copy is the
     daemon's; this mirrors it via the feed so two hands on two screens see
     each other's grips. */
  const [deskHeld, setDeskHeld] = useState<Record<number, Record<string, number>>>({})
  const [dump, setDump] = useState({ count: 0, bare: 0 })
  /* One transient line for things that went wrong out-of-band -- a rejected
     WS command, a lost connection. A press that does nothing and says nothing
     teaches the operator the desk is broken. */
  /* A bare string is an error -- most of the desk reports trouble that way --
     and an error stays until it is read. News comes as an object, with an
     optional way back: "Función borrada · Deshacer". */
  const [toast, setToast] = useState<string | ToastState | null>(null)
  const notify = (text: string, action?: ToastState['action']) =>
    setToast({ text, kind: 'info', ...(action ? { action } : {}) })
  /* The daemon wants a token this client does not hold. Not an error state: a
     phone arriving at a --listen-all desk by bare URL lands here by design,
     types the token once, and never sees this again. */
  const [needToken, setNeedToken] = useState(false)
  /* The desktop shell asked "close with unsaved edits?" and the page owns the
     question: three honest answers where a native two-button dialog offers
     two. Null while nobody is closing. */
  const [closeAsk, setCloseAsk] = useState(false)
  const [levels, setLevels] = useState<Record<number, number>>({})
  /* Channels groups, kept apart from the console's faders on purpose: a group
     and a widget can both be number 3 and have nothing to do with each other. */
  const [groupLevels, setGroupLevels] = useState<Record<number, number>>({})
  /* Where each running show has got to, by function id. The daemon sends it
     while one plays; a local timer would drift and would keep counting after
     the show had stopped. */
  const [shows, setShows] = useState<Record<number, { elapsed: number; paused: boolean }>>({})
  const [beatTick, setBeatTick] = useState(0)
  /* The autopilot: its rules and settings (a document, re-read when somebody
     edits it), and its state and the music clock (pushed by the feed). Null
     against a daemon that has none, and then nothing about it is drawn. */
  const [pilot, setPilot] = useState<Autopilot | null>(null)
  const [beatAt, setBeatAt] = useState({ beat: 0, bar: 0 })
  const reloadPilot = useCallback(() => {
    api
      .auto()
      .then(setPilot)
      .catch(() => setPilot(null))
  }, [])
  const [remoteRev, setRemoteRev] = useState(0)
  /* The latest frame of each universe, kept only while the plan is open.
     Sixty frames a second through React state would re-render the whole app;
     the plan is the one screen that needs them, so nothing else subscribes. */
  const [frames, setFrames] = useState<Record<number, Uint8Array>>({})
  const [planError, setPlanError] = useState<string | null>(null)
  /* The last external control the daemon saw. Kept so the widget editor can
     learn a binding by watching for the next thing the operator touches. */
  /* Multipage frames' CURRENT page: daemon-shared, so two phones and a MIDI
     wing agree on which page is up. */
  const [sharedPages, setSharedPages] = useState<Record<number, number>>({})
  const [lastInput, setLastInput] = useState<{
    universe: number
    channel: number
    value: number
  } | null>(null)
  const [mode, setMode] = useState<Mode>('run')
  const bridgeSeqRef = useRef(-1)
  useEffect(() => {
    if (mode !== 'midi' && mode !== 'edit') return
    let cancelled = false
    bridgeSeqRef.current = -1
    const learnFlag = mode === 'midi' ? '1' : '0'
    void fetch(`http://127.0.0.1:9997/learn?active=${learnFlag}`, { method: 'POST' }).catch(
      () => undefined,
    )
    const timer = window.setInterval(() => {
      fetch('http://127.0.0.1:9997/last-midi')
        .then((r) => (r.ok ? r.json() : null))
        .then(
          (d: { seq?: number; universe?: number; channel?: number; value?: number } | null) => {
            if (cancelled || !d || typeof d.seq !== 'number') return
            if (bridgeSeqRef.current < 0) {
              bridgeSeqRef.current = d.seq
              return
            }
            if (d.seq > bridgeSeqRef.current && d.universe !== undefined && d.channel !== undefined) {
              bridgeSeqRef.current = d.seq
              const next = { universe: d.universe, channel: d.channel, value: d.value ?? 127 }
              setLastInput(next)
              window.dispatchEvent(new CustomEvent('orchid-input', { detail: next }))
            }
          },
        )
        .catch(() => undefined)
    }, 120)
    return () => {
      cancelled = true
      window.clearInterval(timer)
      if (mode === 'midi') {
        void fetch('http://127.0.0.1:9997/learn?active=0', { method: 'POST' }).catch(
          () => undefined,
        )
      }
    }
  }, [mode])
  const [layout, setLayout] = useState<LayoutRows | null>(null)
  const [dragging, setDragging] = useState<number | null>(null)
  /* Where the widget being dragged would land if it were let go now, and where
     to draw the thing following the finger.
   *
     Both are live: the whole difference between a drag that feels solid and one
     that feels approximate is whether "where will this go?" is answered while
     the finger is still down, rather than after. */
  const [dropAt, setDropAt] = useState<Insertion | null>(null)
  const [ghost, setGhost] = useState<{ x: number; y: number; label: string } | null>(null)
  const [dirty, setDirty] = useState(false)
  const [selected, setSelected] = useState<number | null>(null)
  const [midiGmArmed, setMidiGmArmed] = useState(false)
  const [midiWizardOpen, setMidiWizardOpen] = useState(false)
  const [quickShowOpen, setQuickShowOpen] = useState(false)
  const [ioSummary, setIoSummary] = useState<{ dmx: number; midi: number } | null>(null)
  const [fixtures, setFixtures] = useState<FixtureState[]>([])
  /* What show is loaded and whether it has unsaved edits. A daemon can hold
     several over an evening, and "which one is up" is not a question anybody
     should have to leave the screen to answer. */
  const [project, setProject] = useState<ProjectState | null>(null)
  const [view, setView] = useState<View>('console')
  /* Operator mode: the console and nothing else.
   *
   * Sticky, because the phone this is for is taped to a truss and gets
   * reopened by somebody who did not put it there. It is a guard against a
   * sleeve on a screen, not a lock -- anybody who wants out gets out, and
   * saying otherwise would be the kind of claim this codebase does not make. */
  const [operator, setOperator] = useState(
    () => window.localStorage.getItem('orchid.operator') === 'yes',
  )
  /* Kiosk: the URL decides, not a setting -- a kiosk tablet must come back
     as a kiosk after a reboot with nobody touching it. State rather than a
     constant because operator mode has a button that closes the door, and
     both that button and the shell do it by rewriting the address. */
  const [kiosk, setKiosk] = useState(kioskInLocation)
  useEffect(() => {
    const onHash = () => setKiosk(kioskInLocation())
    window.addEventListener('hashchange', onHash)
    return () => window.removeEventListener('hashchange', onHash)
  }, [])
  /** What the daemon's access mask leaves on offer. */
  const [access, setAccess] = useState({
    fixtures: true,
    functions: true,
    vcControl: true,
    vcEditing: true,
    simpleDesk: true,
    show: true,
    io: true,
  })
  const [settingsOpen, setSettingsOpen] = useState(false)
  /* A phone's bar: what does not fit moves to the show's menu. */
  const compact = useMedia('(max-width: 899px)')
  /* The sidebar folded to its icons, by choice, and remembered. */
  const [sidebarFolded, setSidebarFolded] = useState(
    () => window.localStorage.getItem('orchid.sidebar') === 'rail',
  )
  useEffect(() => {
    window.localStorage.setItem('orchid.sidebar', sidebarFolded ? 'rail' : 'full')
  }, [sidebarFolded])
  /* On a phone the levels live in a sheet that rises over the console. */
  const [levelsOpen, setLevelsOpen] = useState(false)
  /* The pass's own dimmer: a black veil over everything, for when the
     screen's lowest brightness is still too much light in the wings. */
  const [dim, setDim] = useState(
    () => Number(window.localStorage.getItem('orchid.dim') ?? '0') || 0,
  )
  useEffect(() => {
    window.localStorage.setItem('orchid.dim', String(dim))
    document.documentElement.style.setProperty('--dim', String(dim))
  }, [dim])
  const [scale, setScale] = useState(
    () => Number(window.localStorage.getItem('orchid.scale') ?? '1') || 1,
  )
  useEffect(() => {
    document.documentElement.style.fontSize = scale === 1 ? '' : `${scale * 100}%`
    window.localStorage.setItem('orchid.scale', String(scale))
  }, [scale])
  useEffect(() => {
    if (kiosk) document.body.dataset.kiosk = '1'
    else delete document.body.dataset.kiosk
  }, [kiosk])
  const [pads, setPads] = useState<Record<number, { x: number; y: number }>>({})
  /** Bumped whenever the project changed under us, so the screens that keep
   *  their own state know to re-read it. */
  const [revision, setRevision] = useState(0)
  const [spectrum, setSpectrum] = useState<{ bands: number[]; volume: number }>({
    bands: [],
    volume: 0,
  })
  const [audio, setAudio] = useState<
    Record<number, { enabled: boolean; capturing: boolean; unavailable?: string }>
  >({})
  /** Which page of the frame on screen, for a frame that has pages. */
  const [framePage, setFramePage] = useState(0)

  /** Whether the global ring has anything behind and ahead. */
  const [ring, setRing] = useState<{ undo: boolean; redo: boolean }>({ undo: false, redo: false })

  const live = useRef<Live | null>(null)
  const editing = mode === 'arrange'

  /* The panic shortcut, the same combination QLC+ uses. In the desktop shell
     a global shortcut covers the app being unfocused; this one covers every
     browser. */
  useEffect(() => {
    const panic = (event: KeyboardEvent) => {
      if (event.key !== 'Escape' || !event.ctrlKey || !event.shiftKey) return
      event.preventDefault()
      api.stopAll(0).catch(() => undefined)
    }
    window.addEventListener('keydown', panic)
    return () => window.removeEventListener('keydown', panic)
  }, [])

  /* Stuck in 'auth' means the daemon asked and this client had no good
     answer. The successful handshake passes through the same state for
     milliseconds, so it only counts after it has settled. */
  useEffect(() => {
    if (connection !== 'auth') return
    const timer = setTimeout(() => setNeedToken(true), 1500)
    return () => clearTimeout(timer)
  }, [connection])

  /* The shell's hand-offs. Both arrive as window events so the SAME page code
     runs whether a path came from a native dialog, a file dropped on the
     window, or a second launch in a terminal -- and so a browser, which never
     receives them, needs no other code path removed or faked. */
  useEffect(() => {
    /* Pull, don't catch: the shell PARKS the path and pings, and this pulls
       it -- on the ping, and once on mount, which is what makes a request
       that arrived while the splash was still up (or before React mounted)
       impossible to lose. The pull consumes, so mount+ping never double-open. */
    const claim = () => {
      takePendingOpen()
        .then(async (path) => {
          if (path === null) return
          if (
            dirty &&
            !(await dialogo.confirmar({
              title: t('Hay cambios sin guardar'),
              message: t('Se perderán si abres el otro proyecto.'),
              confirm: t('Abrir igualmente'),
              destructive: true,
            }))
          )
            return
          return api.openProjectPath(path)
        })
        .catch((e: unknown) => setToast(e instanceof Error ? e.message : String(e)))
    }
    const onCloseRequest = () => setCloseAsk(true)

    claim()
    window.addEventListener('orchid-open-ping', claim)
    window.addEventListener('orchid-close-request', onCloseRequest)
    return () => {
      window.removeEventListener('orchid-open-ping', claim)
      window.removeEventListener('orchid-close-request', onCloseRequest)
    }
  }, [dirty])

  /* Closing a tab with unsaved edits gets the browser's own "are you sure".
     Only while dirty: registering it permanently would nag on every close. */
  useEffect(() => {
    if (!dirty) return
    const warn = (event: BeforeUnloadEvent) => {
      /* Without a user gesture the browser refuses the panel anyway and logs
         a warning about the attempt -- so asking is pure noise exactly when
         nobody is there to answer. The suite's zero-console-errors net is
         what caught this. */
      if (navigator.userActivation?.hasBeenActive !== true) return
      event.preventDefault()
    }
    window.addEventListener('beforeunload', warn)
    return () => window.removeEventListener('beforeunload', warn)
  }, [dirty])

  useEffect(() => {
    const feed = new Live({
      onFunctions: setFunctions,
      onConnection: setConnection,
      onSlider: (id, value) => setLevels((current) => ({ ...current, [id]: value })),
      onChannelGroup: (id, value) => setGroupLevels((current) => ({ ...current, [id]: value })),
      onInput: (universe, channel, value) => {
        setLastInput({ universe, channel, value })
        /* Re-broadcast for whoever is LEARNING a control -- the profile
           workshop listens for the next thing the operator touches. */
        window.dispatchEvent(
          new CustomEvent('orchid-input', { detail: { universe, channel, value } }),
        )
      },
      onFramePage: (id, page) => setSharedPages((current) => ({ ...current, [id]: page })),
      onUniverse: (universe, channels) =>
        setFrames((current) => ({ ...current, [universe]: channels })),
      onBeat: (_bpm, beat, bar) => {
        setBeatTick((tick) => tick + 1)
        setBeatAt({ beat, bar })
      },
      onAuto: (state, clock) =>
        setPilot((current) => (current === null ? current : { ...current, state, clock })),
      onAutoRules: reloadPilot,
      onAccess: () => {
        api
          .access()
          .then(setAccess)
          .catch(() => undefined)
      },
      onShow: (id, elapsed, running, paused) =>
        setShows((current) => {
          if (running) return { ...current, [id]: { elapsed, paused } }
          const { [id]: _gone, ...rest } = current
          return rest
        }),
      onPad: (id, x, y) => setPads((current) => ({ ...current, [id]: { x, y } })),
      onSpectrum: (bands, volume) => setSpectrum({ bands, volume }),
      onAudioTriggers: (id, state) => setAudio((current) => ({ ...current, [id]: state })),
      onBlackout: setBlackout,
      onGrandMaster: setGrandMaster,
      onDump: (count, bare) => setDump({ count, bare }),
      onSimpleDesk: (universe, held) =>
        setDeskHeld((current) => ({ ...current, [universe]: held })),
      onError: setToast,
      /* A connection came or went: whoever is looking at the remote screen
         re-reads the list. Deliberately not the dirty flag -- an arrival is
         not an edit. */
      onRemote: () => setRemoteRev((current) => current + 1),
      onProject: (isDirty) => {
        setDirty(isDirty)
        /* The identity (name, autosave) re-reads cheaply; the flag is what
           needs to be instant. */
        api
          .project()
          .then(setProject)
          .catch(() => undefined)
      },
      /* Somebody else edited the show. Re-read what they touched rather than
         patching a local copy from the message: the daemon decides what a
         change means, and two clients guessing at it is how they drift. */
      onChanged: (what) => {
        const all = what.includes('project')
        if (all || what.includes('vc'))
          api
            .vc()
            .then(setVc)
            .catch(() => undefined)
        if (all || what.includes('fixtures')) {
          api
            .fixtures()
            .then(setFixtures)
            .catch(() => undefined)
        }
        if (all) {
          api
            .layout()
            .then((l) => setLayout(storedRows(l)))
            .catch(() => undefined)
          /* Another project, another set of rules -- and the function ids
             they hang from now name other things. */
          reloadPilot()
        }
        /* The patch screen holds its own state; this is what tells it to look
           again.
         *
         * Deliberately not bumped for a plain "functions" change: the function
         * list already has a live channel of its own, and bumping here made the
         * open function editor re-read the body of a function that had just
         * been deleted -- a 404 for something the client should have known was
         * gone. */
        if (all || what.includes('vc') || what.includes('groups')) {
          setRevision((n) => n + 1)
        }

        /* Anything at all changed the document, so the unsaved marker in the
           header is stale. It is cheap and it is the only warning there is. */
        api
          .project()
          .then(setProject)
          .catch(() => undefined)
      },
    })
    live.current = feed
    feed.connect(getToken() ?? undefined)

    reloadPilot()

    api
      .project()
      .then((state) => {
        setProject(state)
        setDirty(state.modified)
      })
      .catch(() => setProject(null))

    api
      .vc()
      .then((console_) => {
        setVc(console_)
        // The one field of /status the console needs at boot; the feed keeps
        // it fresh afterwards.
        api
          .status()
          .then((status) => setBlackout(status.blackout === true))
          .catch(() => undefined)
        api
          .grandMaster()
          .then(setGrandMaster)
          .catch(() => setGrandMaster(null))
        api
          .dumpState()
          .then((state) => setDump({ count: state.count, bare: state.bare }))
          .catch(() => undefined)
        // Seed the faders from the values the project was saved with, so the
        // interface opens showing the desk as the show left it.
        const seeded: Record<number, number> = {}
        const seededPads: Record<number, { x: number; y: number }> = {}
        const visit = (w: VcWidget) => {
          if (w.id !== undefined) {
            if (w.sliderMode && w.value !== undefined) seeded[w.id] = w.value
            if (w.speedTargets && w.speedMs !== undefined) seeded[w.id] = w.speedMs
            if (w.padHeads) seededPads[w.id] = { x: w.padX ?? 0, y: w.padY ?? 0 }
          }
          for (const child of w.children ?? []) visit(child)
        }
        visit(console_)
        setLevels(seeded)
        setPads(seededPads)
      })
      // A project without a Virtual Console is normal, not a failure: plenty of
      // shows are driven straight from the function list.
      .catch(() => setVc(null))

    api
      .functions()
      .then(setFunctions)
      .catch((e: unknown) => {
        if (e instanceof Unauthorized) setNeedToken(true)
        else setErrorMessage(e)
      })
    api
      .fixtures()
      .then(setFixtures)
      .catch(() => setFixtures([]))
    api
      .layout()
      .then((l) => setLayout(storedRows(l)))
      .catch(() => setLayout(null))
    api
      .universes()
      .then((list) => {
        if (!Array.isArray(list)) return
        const dmx = list.filter((u) => u.outputs.length > 0).length
        const midi = list.filter((u) => u.input && isMidiPlugin(u.input.plugin)).length
        setIoSummary({ dmx, midi })
      })
      .catch(() => setIoSummary(null))

    return () => feed.close()

    function setErrorMessage(e: unknown) {
      setError(e instanceof Error ? e.message : String(e))
    }
  }, [reloadPilot])

  useEffect(() => {
    document.documentElement.dataset.theme = theme
    storeTheme(theme)
    /* In the pass the browser's own chrome must be as black as the page. */
    document.querySelector('meta[name="theme-color"]')?.setAttribute('content', CHROME[theme])
  }, [theme])

  const running = useMemo(
    /* Flashing counts as lit: the engine's flash overlay lights without
       owning the run state, and a lit button drawn dark is a lie. */
    () => new Set(functions.filter((f) => f.running || f.flashing === true).map((f) => f.id)),
    [functions],
  )

  const toggle = useCallback((id: number) => live.current?.toggle(id, running.has(id)), [running])

  /* The show transport: seek, pause, resume, stop -- straight onto the feed,
     because a timeline cursor is a transport only if pressing play starts the
     engine THERE. */
  const transport = useCallback((id: number, action: string, at?: number) => {
    live.current?.send({ type: 'function', id, action, ...(at !== undefined ? { at } : {}) })
  }, [])

  const flash = useCallback(
    (id: number, on: boolean, flags?: { override?: boolean; forceLTP?: boolean }) =>
      live.current?.flash(id, on, flags),
    [],
  )

  /* An Override button latches on one press and releases on the next. Lit
     means latched -- the daemon reports it as flashing, and `running` above
     counts flashing -- so the press is the opposite of what is on screen. */
  const override = useCallback(
    (id: number) => live.current?.override(id, !running.has(id)),
    [running],
  )

  /* The two button actions that have no function behind them. Stop-all walks
     the running set through the same stop path a tap uses -- the daemon's
     stop-everything call arrives with F6, and until then this is the honest
     version, not a dead control. */
  const buttonAction = useCallback(
    (action: 'Blackout' | 'StopAll') => {
      if (action === 'Blackout') {
        api.blackout(!blackout).then(
          (state) => setBlackout(state.blackout),
          (e: unknown) => setToast(e instanceof Error ? e.message : String(e)),
        )
        return
      }
      for (const id of running) live.current?.toggle(id, true)
    },
    [blackout, running],
  )

  /* Keyboard bindings, at runtime: a widget whose file names a key fires
     from that key exactly as it fires from a tap -- the same callbacks, so
     the same engine path. Quiet while editing (the keyboard belongs to the
     forms), while typing, and while any dialog holds the screen. */
  useEffect(() => {
    if (vc === null || mode !== 'run') return

    const buttonsFor = (sequence: string): VcWidget[] => {
      const found: VcWidget[] = []
      const visit = (w: VcWidget) => {
        if (w.type === 'button' && w.key === sequence) found.push(w)
        for (const child of w.children ?? []) visit(child)
      }
      visit(vc)
      return found
    }

    /* Flashes held down, keyed by the BASE key: the modifier may come back up
       first, and "Ctrl released before F" must not leave a light stuck on. */
    const held = new Map<string, number[]>()
    const baseOf = (event: KeyboardEvent) => event.key.toUpperCase()

    const down = (event: KeyboardEvent) => {
      if (event.repeat || typingSomewhere(event)) return
      if (document.querySelector('dialog[open]') !== null) return
      const sequence = keySequenceOf(event)
      if (sequence === null) return
      const targets = buttonsFor(sequence)
      if (targets.length === 0) return
      event.preventDefault()

      for (const widget of targets) {
        const action = widget.action ?? 'Toggle'
        if (action === 'Blackout' || action === 'StopAll') {
          buttonAction(action)
        } else if (widget.functionId !== undefined) {
          if (action === 'Flash') {
            flash(widget.functionId, true, {
              override: widget.flashOverride ?? false,
              forceLTP: widget.flashForceLTP ?? false,
            })
            const list = held.get(baseOf(event)) ?? []
            list.push(widget.functionId)
            held.set(baseOf(event), list)
          } else if (action === 'Override') {
            override(widget.functionId)
          } else {
            toggle(widget.functionId)
          }
        }
      }
    }

    const up = (event: KeyboardEvent) => {
      const list = held.get(baseOf(event))
      if (list === undefined) return
      held.delete(baseOf(event))
      for (const id of list) flash(id, false)
    }

    const letGo = () => {
      for (const list of held.values()) for (const id of list) flash(id, false)
      held.clear()
    }

    window.addEventListener('keydown', down)
    window.addEventListener('keyup', up)
    window.addEventListener('blur', letGo)
    return () => {
      window.removeEventListener('keydown', down)
      window.removeEventListener('keyup', up)
      window.removeEventListener('blur', letGo)
      letGo()
    }
  }, [vc, mode, toggle, flash, override, buttonAction])

  const turnFramePage = useCallback((id: number, page: number) => {
    live.current?.setFramePage(id, page)
  }, [])

  const cuelistFader = useCallback((chaser: number, mode: string, value: number) => {
    live.current?.cuelistSideFader(chaser, mode, value)
  }, [])

  const setSpeed = useCallback((id: number, milliseconds: number) => {
    setLevels((current) => ({ ...current, [id]: milliseconds }))
    live.current?.setSpeedDial(id, milliseconds)
  }, [])

  const cueList = useCallback((chaser: number, action: CueAction, index = -1) => {
    live.current?.cuelist(chaser, action, index)
  }, [])

  const toggleAudio = useCallback((id: number, enabled: boolean) => {
    live.current?.setAudioTriggers(id, enabled)
  }, [])

  const applyPreset = useCallback((id: number, preset: number) => {
    live.current?.setMatrixPreset(id, preset)
  }, [])

  const movePad = useCallback((id: number, x: number, y: number) => {
    // Optimistic, like a fader: the dot follows the finger and the engine
    // catches up on its next tick.
    setPads((current) => ({ ...current, [id]: { x, y } }))
    live.current?.setPad(id, x, y)
  }, [])

  /* A channels group's fader. Its own map because group ids and widget ids are
     different id spaces: both start at 0 and mean different things. */
  const setGroupLevel = useCallback((id: number, value: number) => {
    setGroupLevels((current) => ({ ...current, [id]: value }))
    live.current?.setChannelGroup(id, value)
  }, [])

  const setLevel = useCallback((id: number, value: number) => {
    // Optimistic: the fader follows the finger and the engine catches up on its
    // next tick. Waiting for a round trip would make a drag feel like mud.
    setLevels((current) => ({ ...current, [id]: value }))
    live.current?.setSlider(id, value)
  }, [])

  /* DMX frames only while the plan is open.
   *
   * They arrive at the flush rate, and pushing them through React state re-
   * renders whatever is mounted. The plan is the one screen that needs them, so
   * nothing else pays for them -- and the frames are dropped on the way out, so
   * coming back never shows a stale look as if it were current. */
  useEffect(() => {
    const ids = [...new Set(fixtures.map((f) => f.universe))]
    if (ids.length === 0) return

    if (view !== 'plan' && view !== 'desk' && view !== 'stage3d') {
      live.current?.unsubscribe(ids)
      setFrames({})
      return
    }

    live.current?.subscribe(ids)
    return () => {
      live.current?.unsubscribe(ids)
      setFrames({})
    }
  }, [view, fixtures])

  const pages = vc ? pagesOf(vc) : []
  const current = pages[page] ?? pages[0]

  /* Paging is the frame's own: QLC+ stores pages per frame, not per console,
     and each child names its page in @Page. Ignoring that draws every page on
     top of the others. */
  const framePages = current?.pages ?? 0
  const rows = current ? resolveRows(childrenOnPage(current, framePage), layout) : []

  const drop = useCallback(
    (rowIndex: number, beforeId: number | null) => {
      if (dragging === null) return

      const from = layout ?? rowsToLayout(rows)

      /* Dropping a widget back where it already was is not an edit. Marking the
         show modified for it would put a Guardar button on screen for a move
         that never happened. */
      if (isNoop(from, dragging, { rowIndex, beforeId })) {
        setDragging(null)
        setDropAt(null)
        setGhost(null)
        return
      }

      setLayout(moveWidget(from, dragging, rowIndex, beforeId))
      setDragging(null)
      setDropAt(null)
      setGhost(null)
      setDirty(true)
    },
    [dragging, layout, rows],
  )

  /**
   * Following the finger.
   *
   * The insertion point is read off whatever is under the pointer rather than
   * from rects measured when the drag began: the console reflows -- rows wrap
   * at every width, and a widget leaving one changes where the rest sit -- so
   * anything measured up front is wrong as soon as it matters. The ghost is
   * pointer-events: none precisely so this sees through it.
   */
  const dragOver = useCallback((x: number, y: number) => {
    const under = document.elementFromPoint(x, y)
    if (under === null) return

    const widget = under.closest<HTMLElement>('[data-widget-id]')

    if (widget !== null) {
      const rowIndex = Number(widget.dataset.row ?? 0)
      const id = widget.dataset.widgetId === '' ? null : Number(widget.dataset.widgetId)
      const box = widget.getBoundingClientRect()

      const after = widget.nextElementSibling?.closest<HTMLElement>('[data-widget-id]') ?? null
      const next =
        after === null
          ? null
          : {
              id: after.dataset.widgetId === '' ? null : Number(after.dataset.widgetId),
              rowIndex: Number(after.dataset.row ?? 0),
              left: 0,
              right: 0,
            }

      const where = insertionAt({ id, rowIndex, left: box.left, right: box.right }, x, next)
      setDropAt((current) => (sameInsertion(current, where) ? current : where))
      return
    }

    /* Past the end of a row but still inside it: append there. Below every row:
       a new one. Anywhere else, keep the last answer rather than flickering to
       nothing -- a caret that disappears while the finger is still moving reads
       as the drag having been dropped. */
    const row = under.closest<HTMLElement>('.row[data-row]')
    if (row !== null) {
      const where = { rowIndex: Number(row.dataset.row ?? 0), beforeId: null }
      setDropAt((current) => (sameInsertion(current, where) ? current : where))
      return
    }

    if (under.closest('.newrow') !== null) {
      setDropAt((current) =>
        sameInsertion(current, { rowIndex: rowsRef.current, beforeId: null })
          ? current
          : { rowIndex: rowsRef.current, beforeId: null },
      )
    }
  }, [])

  /* The row count, read during a pointer move without making the callback
     depend on it -- a drag handler rebuilt mid-gesture drops the gesture. */
  const rowsRef = useRef(0)
  rowsRef.current = rows.length

  const dragMove = useCallback(
    (x: number, y: number, label: string) => {
      setGhost({ x, y, label })
      dragOver(x, y)
    },
    [dragOver],
  )

  /* Reading the landing point out of state at the moment the finger lifts,
     rather than closing over it: the handler is attached once per render and
     the drop has to use where the caret actually is, not where it was when
     this callback was built. */
  const dropAtRef = useRef<Insertion | null>(null)
  dropAtRef.current = dropAt

  const dragEnd = useCallback(() => {
    const where = dropAtRef.current
    if (where === null) {
      /* Let go somewhere that is not a place: nothing moves, and the widget is
         put back down rather than left waiting. */
      setDragging(null)
      setGhost(null)
      return
    }
    drop(where.rowIndex, where.beforeId)
  }, [drop])

  /* Escape puts it back. A drag with no way out is a drag people are afraid to
     start. */
  useEffect(() => {
    if (dragging === null && selected === null && !midiGmArmed) return

    const onKey = (event: KeyboardEvent) => {
      if (event.key !== 'Escape') return
      setDragging(null)
      setDropAt(null)
      setGhost(null)
      setSelected(null)
      setMidiGmArmed(false)
    }

    window.addEventListener('keydown', onKey)
    return () => window.removeEventListener('keydown', onKey)
  }, [dragging, selected, midiGmArmed])

  const persist = useCallback(async () => {
    /* Only an arrangement someone actually made. Saving the derived grouping
       froze the algorithm-of-the-day into the file, and a project nobody ever
       rearranged came back with its console nailed to whatever the grouping
       got wrong -- immune to every later fix. No arrangement, no layout. */
    if (layout !== null) {
      const pageId = current?.id ?? 0
      await api.putLayout({ pages: [{ id: pageId, rows: layout }] })
    }
    await api.saveProject()
    setDirty(false)
  }, [current, layout])

  /* The way out of a saved arrangement -- including one an earlier bug saved
     without anyone asking. Sending the page with no rows makes the daemon
     forget it; the screen falls back to the designer's geometry on the spot,
     and the next save writes a file without the section. */
  const resetLayout = useCallback(async () => {
    const pageId = current?.id ?? 0
    await api.putLayout({ pages: [{ id: pageId, rows: [] }] })
    setLayout(null)
    setDirty(true)
  }, [current])

  /* Every edit re-reads the console rather than patching the local copy: the
     daemon is the one that decides what a change means, and two clients editing
     the same show must not drift apart over it. */
  const refresh = useCallback(async () => {
    const console_ = await api.vc()
    setVc(console_)
    setDirty(true)
    api
      .globalHistory()
      .then((h) => setRing({ undo: h.undo, redo: h.redo }))
      .catch(() => undefined)
  }, [])

  /* The GLOBAL ring (F19): console edits ride along as markers, so these two
     buttons are the only undo the operator needs -- the console's own history
     is reached THROUGH them, never beside them (two stacks popped from two
     buttons drift apart). */
  const undo = useCallback(async () => {
    await api.globalUndo().catch(() => undefined)
    await refresh()
  }, [refresh])

  const redo = useCallback(async () => {
    await api.globalRedo().catch(() => undefined)
    await refresh()
  }, [refresh])

  // biome-ignore lint/correctness/useExhaustiveDependencies: revision is the trigger
  useEffect(() => {
    api
      .globalHistory()
      .then((h) => setRing({ undo: h.undo, redo: h.redo }))
      .catch(() => undefined)
    api
      .access()
      .then(setAccess)
      .catch(() => undefined)
  }, [revision])

  /* Deep routes: #/mesa in the URL is a view, so a second window -- or a
     bookmark on a phone -- opens straight where it is needed. */
  useEffect(() => {
    const byHash: Record<string, View> = {
      vc: 'console',
      consola: 'console',
      functions: 'functions',
      funciones: 'functions',
      setup: 'setup',
      patch: 'setup',
      desk: 'desk',
      mesa: 'desk',
      plan: 'plan',
      escenario: 'stage3d',
      stage3d: 'stage3d',
      planta: 'plan',
      remoto: 'remote',
      remote: 'remote',
      asistente: 'assistant',
      assistant: 'assistant',
    }
    const segment = window.location.hash
      .replace(/^#/, '')
      .split('#')
      .find((s) => s.startsWith('/'))
    const name = segment?.replace(/^\//, '').split('?')[0] ?? ''
    const target = byHash[name]
    if (target !== undefined) setView(target)
  }, [])

  /* The browser's page zoom, declined: Ctrl+wheel (and a touchpad pinch,
     which WebKit reports the same way) scaled the WHOLE desk while the hand
     only meant to zoom the 3D stage or scroll. The desk's own size lives in
     Ajustes > Escala; accidental viewport zoom mid-show is a desk whose
     buttons moved. */
  useEffect(() => {
    const onWheel = (event: WheelEvent) => {
      if (event.ctrlKey) event.preventDefault()
    }
    window.addEventListener('wheel', onWheel, { passive: false, capture: true })
    return () => window.removeEventListener('wheel', onWheel, { capture: true })
  }, [])

  /* Ctrl+Alt+P: the pass, without looking for it. A hand already on the
     keyboard in the dark should not have to find a menu to protect its eyes;
     and out of it, back to the theme the room was in. */
  useEffect(() => {
    const onKey = (event: KeyboardEvent) => {
      if (!(event.ctrlKey && event.altKey) || event.key.toLowerCase() !== 'p') return
      event.preventDefault()
      setTheme(togglePass)
    }
    window.addEventListener('keydown', onKey)
    return () => window.removeEventListener('keydown', onKey)
  }, [])

  /* Ctrl+K (⌘K on a Mac): the assistant, from anywhere. It works on what
     is on screen, so the way to it should not depend on which screen that is. */
  const assistantAllowed = access.fixtures && access.functions
  useEffect(() => {
    const onKey = (event: KeyboardEvent) => {
      if (!(event.ctrlKey || event.metaKey) || event.key.toLowerCase() !== 'k') return
      if (!assistantAllowed || operator || kiosk || typingSomewhere(event)) return
      event.preventDefault()
      setView('assistant')
      setMode('run')
      setSelected(null)
    }
    window.addEventListener('keydown', onKey)
    return () => window.removeEventListener('keydown', onKey)
  }, [assistantAllowed, operator, kiosk])

  /* Ctrl+F11: the shell's own fullscreen. In a browser this quietly does
     nothing, which is honest -- F11 already exists there. */
  useEffect(() => {
    const onKey = (event: KeyboardEvent) => {
      if (event.key === 'F11' && event.ctrlKey) {
        event.preventDefault()
        void toggleFullscreen()
      }
    }
    window.addEventListener('keydown', onKey)
    return () => window.removeEventListener('keydown', onKey)
  }, [])

  /* Ctrl+Z / Ctrl+Shift+Z, anywhere somebody is not typing. */
  useEffect(() => {
    const onKey = (event: KeyboardEvent) => {
      if (!(event.ctrlKey || event.metaKey)) return
      const key = event.key.toLowerCase()
      if (key !== 'z' && key !== 'y') return
      const target = event.target as HTMLElement
      if (['INPUT', 'TEXTAREA', 'SELECT'].includes(target.tagName)) return
      event.preventDefault()
      /* Ctrl+Y is the other spelling of redo, and the one the 3D editor's
         users reach for. */
      if (key === 'y' || event.shiftKey) void redo()
      else void undo()
    }
    window.addEventListener('keydown', onKey)
    return () => window.removeEventListener('keydown', onKey)
  }, [undo, redo])

  const selectedWidget = useMemo(() => {
    if (selected === null || !vc) return null
    const find = (w: VcWidget): VcWidget | null => {
      if (w.id === selected) return w
      for (const child of w.children ?? []) {
        const found = find(child)
        if (found) return found
      }
      return null
    }
    return find(vc)
  }, [selected, vc])

  const editWidgetById = useCallback(
    async (id: number, patch: WidgetPatch) => {
      await api.editWidget(id, patch)
      await refresh()
      void fetch('http://127.0.0.1:9997/reload', { method: 'POST' }).catch(() => undefined)
    },
    [refresh],
  )

  const editWidget = useCallback(
    async (patch: WidgetPatch) => {
      if (selected === null) return
      await editWidgetById(selected, patch)
    },
    [selected, editWidgetById],
  )

  const deleteWidget = useCallback(async () => {
    if (selected === null) return
    await api.removeWidget(selected)
    setSelected(null)
    await refresh()
    void fetch('http://127.0.0.1:9997/reload', { method: 'POST' }).catch(() => undefined)
  }, [selected, refresh])

  const unidentified = useMemo(() => {
    if (!vc) return 0
    const count = (w: VcWidget): number =>
      (w.id === undefined && w !== vc ? 1 : 0) +
      (w.children ?? []).reduce((n, child) => n + count(child), 0)
    return count(vc)
  }, [vc])

  /* The patch decides what the console can point at, so a fixture added or
     removed there has to reach the widget editor's channel picker. Deleting one
     also edits the console itself, which is why the tree is re-read too. */
  const reloadFixtures = useCallback(() => {
    api
      .fixtures()
      .then(setFixtures)
      .catch(() => undefined)
    api
      .vc()
      .then(setVc)
      .catch(() => undefined)
  }, [])

  /* Functions change under the console: a widget can point at one that has
     just been renamed or deleted, so both lists are re-read together. */
  const reloadFunctions = useCallback(() => {
    api
      .functions()
      .then(setFunctions)
      .catch(() => undefined)
    setDirty(true)
  }, [])

  const assignIds = useCallback(async () => {
    await api.assignWidgetIds()
    await refresh()
  }, [refresh])

  const addWidget = useCallback(
    async (type: string) => {
      const spec = CREATABLE.find((c) => c.type === type)

      /* A knob is a slider wearing WidgetStyle="Knob" -- one widget in the
         file, two entries in the palette because operators ask for knobs. */
      const created = await api.addWidget({
        type: type === 'knob' ? 'slider' : type,
        ...(current ? { parent: current.id } : {}),
        caption: spec ? t(spec.label) : type,
        geometry: placeBelow(current?.children ?? [], type),
        ...(type === 'knob' ? { sliderStyle: 'Knob' } : {}),
      })

      await refresh()
      setSelected(Number(created.id))
    },
    [current, refresh],
  )

  const enterOperator = useCallback(() => {
    setOperator(true)
    setView('console')
    setMode('run')
    setSelected(null)
    window.localStorage.setItem('orchid.operator', 'yes')
  }, [])

  const leaveOperator = useCallback(() => {
    setOperator(false)
    window.localStorage.removeItem('orchid.operator')
  }, [])

  /* The kiosk, one step further in than operator mode and offered only from
     there: fullscreen, the console and nothing else, and a PIN to get out.
     The PIN is asked on the way in because the person closing the door is
     the one who should be able to open it. */
  const enterKioskMode = useCallback(async () => {
    const pin = await dialogo.preguntar({
      title: t('Modo kiosko'),
      message: t(
        'Pantalla completa y solo la consola. Para salir hará falta este PIN; vacío, sale cualquiera.',
      ),
      label: t('PIN para salir'),
      confirm: t('Entrar'),
      secret: true,
    })
    if (pin === null) return

    if (isShell()) {
      /* The shell swaps the window's key for an operator's and navigates;
         the page comes back as the kiosk by itself. */
      const entered = await enterKiosk(pin).catch(() => false)
      if (!entered) setToast({ kind: 'error', text: t('No se pudo entrar en el kiosko') })
      return
    }
    enterBrowserKiosk(pin)
    setKiosk(true)
  }, [])

  const leaveKioskMode = useCallback(async () => {
    const pin = await dialogo.preguntar({
      title: t('Salir del kiosko'),
      label: 'PIN',
      confirm: t('Salir'),
      secret: true,
    })
    if (pin === null) return

    /* Whoever closed the door opens it: the shell when there is one, this
       page when its own button did, and nobody when the kiosk came by URL. */
    const left = isShell() ? await leaveKiosk(pin).catch(() => false) : leaveBrowserKiosk(pin)
    if (!left) {
      setToast({ kind: 'error', text: t('Ese PIN no abre este kiosko') })
      return
    }
    if (!isShell()) setKiosk(false)
  }, [])

  const connectionLabel =
    connection === 'open'
      ? t('en vivo')
      : connection === 'closed'
        ? t('sin conexión')
        : connection === 'auth'
          ? t('esperando la llave')
          : t('conectando')
  const offline = connection === 'closed'

  /* What the access mask leaves on offer, in one list the sidebar, the tabs
     and the Montaje screen all read. */
  const visibleViews: View[] = [
    'console',
    ...(access.functions ? (['functions'] as View[]) : []),
    ...(access.io || access.fixtures ? (['setup'] as View[]) : []),
    ...(access.simpleDesk ? (['desk'] as View[]) : []),
    ...(access.fixtures ? (['plan'] as View[]) : []),
    ...(access.fixtures ? (['stage3d'] as View[]) : []),
    ...(access.io ? (['remote'] as View[]) : []),
    /* Building a show takes both: the patch and the functions. */
    ...(access.fixtures && access.functions ? (['assistant'] as View[]) : []),
  ]

  const goTo = (target: View) => {
    setView(target)
    setMode('run')
    setSelected(null)
    setMidiGmArmed(false)
  }

  /* The console's one mode control: shown where the daemon would honour it. */
  const modes =
    !operator && view === 'console' && vc !== null && (access.vcEditing || mode !== 'run')

  /* What a phone's bar cannot hold goes into the show's menu. */
  const extras: MenuExtra[] = compact
    ? [
        ...(modes
          ? (
              [
                ['run', t('Consola: tocar')],
                ['arrange', t('Consola: ordenar')],
                ['edit', t('Consola: editar')],
              ] as const
            ).map(([value, label]) => ({
              label,
              checked: mode === value,
              disabled: value !== 'run' && !access.vcEditing,
              run: () => {
                setMode(value)
                if (value === 'run') setSelected(null)
              },
            }))
          : []),
        ...(!operator && !kiosk ? [{ label: t('Modo operador'), run: enterOperator }] : []),
        ...(!kiosk ? [{ label: t('Ajustes'), run: () => setSettingsOpen(true) }] : []),
      ]
    : []

  return (
    <div
      className="app"
      data-operator={operator}
      data-kiosk={kiosk}
      data-sidebar={sidebarFolded ? 'rail' : 'full'}
      data-levels-open={levelsOpen}
    >
      {/* Where you are: a sidebar with room, five tabs under the thumb without.
          Gone in operator mode, along with everything else that is not the
          console. */}
      {!operator && !kiosk && (
        <Nav
          view={view}
          visible={visibleViews}
          onView={goTo}
          collapsed={sidebarFolded}
          onCollapse={() => setSidebarFolded((folded) => !folded)}
        />
      )}

      {settingsOpen && (
        <Settings
          theme={theme}
          scale={scale}
          dim={dim}
          devices={access.io}
          onTheme={setTheme}
          onScale={setScale}
          onDim={setDim}
          onDevices={() => {
            setSettingsOpen(false)
            goTo('remote')
          }}
          onClose={() => setSettingsOpen(false)}
        />
      )}

      {/* Everything that is not the navigation. */}
      <div className="screen">
        {/* Three groups, always in the same order and the same place: what show
            this is, what this screen lets you do, and the live controls. The
            last group never moves -- the hand that reaches for BLACKOUT in the
            dark reaches for a place, not a label. */}
        <header className="showbar">
          <div className="tb-group tb-identity">
            <ProjectMenu
              name={project?.name.replace(/\.qxw$/i, '') || 'OrchidLights'}
              dirty={dirty}
              pass={theme === 'blackout'}
              onPass={() => setTheme(togglePass)}
              extras={extras}
              onError={setToast}
            />
            {/* Unsaved is a dot beside the name, the way a document says so on
                a Mac. The words are there for whoever cannot see the dot. */}
            {dirty && (
              <span className="dirty-dot" title={t('Sin guardar')}>
                <span className="visually-hidden">{t('sin guardar')}</span>
              </span>
            )}
            {/* Connected is the normal state, and the normal state takes no
                room: a dot. Losing the desk is not normal, and gets the banner
                under the bar. */}
            <span className="status" data-state={connection} title={connectionLabel}>
              <span className="dot" aria-hidden="true" />
              <span className="visually-hidden">{connectionLabel}</span>
            </span>
            {!kiosk && !compact && (
              <button
                type="button"
                className="icon-button tb-settings"
                aria-label={t('Ajustes')}
                title={t('Ajustes')}
                onClick={() => setSettingsOpen(true)}
              >
                <Icon name="gear" />
              </button>
            )}
          </div>

          <div className="tb-accessory">
            <div className="tb-group tb-context">
              {modes && !compact && (
                <Segmented
                  label={t('Modo de la consola')}
                  value={mode}
                  options={[
                    {
                      value: 'run',
                      label: t('Tocar'),
                      title: t('Los botones disparan sus funciones'),
                    },
                    {
                      value: 'arrange',
                      label: t('Ordenar'),
                      title: t('Mover widgets sin dispararlos'),
                      disabled: !access.vcEditing,
                    },
                    {
                      value: 'edit',
                      label: t('Editar'),
                      title: t('Cambiar lo que hace cada widget'),
                      disabled: !access.vcEditing,
                    },
                    {
                      value: 'midi',
                      label: 'MIDI',
                      title: t('Daslight-style MIDI Learn mode for buttons, sliders & speed dials'),
                      disabled: !access.vcEditing,
                    },
                  ]}
                  onChange={(next) => {
                    setMode(next)
                    if (next === 'run') {
                      setSelected(null)
                      setMidiGmArmed(false)
                    }
                  }}
                />
              )}
              {modes && mode === 'arrange' && layout !== null && (
                <button
                  type="button"
                  onClick={resetLayout}
                  title={t('Olvida el orden guardado y vuelve al del proyecto')}
                >
                  {t('Orden original')}
                </button>
              )}
              {!kiosk && (
                <>
                  <button
                    type="button"
                    disabled={!ring.undo}
                    onClick={undo}
                    title={t('Deshacer (Ctrl+Z) — todo edit, consola incluida')}
                    aria-label={t('Deshacer')}
                    className="icon-button"
                  >
                    <Icon name="undo" />
                  </button>
                  <button
                    type="button"
                    className="icon-button"
                    disabled={!ring.redo}
                    onClick={redo}
                    title={t('Rehacer (Ctrl+Mayús+Z)')}
                    aria-label={t('Rehacer')}
                  >
                    <Icon name="redo" />
                  </button>
                </>
              )}
              {/* Reachable whenever there is something to save, on every screen,
                  and the one prominent action in the bar when it is. */}
              {dirty && (
                <button type="button" className="primary" onClick={persist}>
                  {t('Guardar')}
                </button>
              )}
              <DumpButton
                count={dump.count}
                bare={dump.bare}
                functions={functions}
                onError={setToast}
                onDone={(text) => notify(text)}
              />
              {/* One door at a time, each a step further in: the desk offers
                  operator mode, operator mode offers the kiosk and its own way
                  out, and the kiosk offers only its way out. */}
              {kiosk ? (
                <button type="button" title={t('Salir del kiosko')} onClick={leaveKioskMode}>
                  {t('Salir del kiosko')}
                </button>
              ) : operator ? (
                <>
                  <button
                    type="button"
                    className="tb-operator tb-kiosk"
                    onClick={enterKioskMode}
                    title={t('Pantalla completa, solo la consola y un PIN para salir')}
                    aria-label={t('Modo kiosko')}
                  >
                    <Icon name="fullscreen" size={18} />
                    <span>{t('Kiosko')}</span>
                  </button>
                  <Unlock onUnlock={leaveOperator} />
                </>
              ) : (
                !compact && (
                  <button
                    type="button"
                    className="tb-operator"
                    onClick={enterOperator}
                    title={t('Solo la consola, sin edición')}
                  >
                    <Icon name="lock" size={18} />
                    <span>{t('Operador')}</span>
                  </button>
                )
              )}
            </div>

            <div className="tb-group tb-transport">
              <BpmDock beatTick={beatTick} />
              <PilotDock
                pilot={pilot}
                beat={beatAt}
                functions={functions}
                onPilot={(patch) =>
                  setPilot((current) => (current === null ? current : { ...current, ...patch }))
                }
                onError={setToast}
              />
              <StopAll running={running.size} onError={setToast} />
            </div>
          </div>

          <div className="tb-group tb-live">
            {!operator && !kiosk && access.io && ioSummary !== null && (
              <button
                type="button"
                className="io-pill num"
                data-empty={ioSummary.dmx === 0 && ioSummary.midi === 0}
                title={t('DMX & MIDI status — click to configure MIDI controllers')}
                onClick={() => setMidiWizardOpen(true)}
              >
                DMX {ioSummary.dmx} · MIDI {ioSummary.midi}
              </button>
            )}
            {!operator && !kiosk && access.vcEditing && (
              <button
                type="button"
                className="tb-midi"
                data-active={view === 'console' && mode === 'midi'}
                aria-pressed={view === 'console' && mode === 'midi'}
                title={t('Toggle MIDI Learn mode (map buttons, faders & Launchpad LEDs)')}
                onClick={() => {
                  if (view === 'console' && mode === 'midi') {
                    setMode('run')
                    setSelected(null)
                    setMidiGmArmed(false)
                  } else {
                    setView('console')
                    setMode('midi')
                    setSelected(null)
                    setMidiGmArmed(false)
                  }
                }}
              >
                MIDI
              </button>
            )}
            <GrandMasterDock
              state={grandMaster}
              learning={lastInput}
              onState={setGrandMaster}
              onError={setToast}
              midiMode={view === 'console' && mode === 'midi'}
              midiArmed={midiGmArmed}
              onMidiArm={() => {
                setSelected(null)
                setMidiGmArmed((current) => !current)
              }}
            />
            <button
              type="button"
              className="danger tb-blackout"
              data-active={blackout}
              aria-pressed={blackout}
              onClick={() =>
                api.blackout(!blackout).then(
                  (state) => setBlackout(state.blackout),
                  (e: unknown) => setToast(e instanceof Error ? e.message : String(e)),
                )
              }
            >
              {blackout ? t('SALIR DE BLACKOUT') : 'BLACKOUT'}
            </button>
          </div>
        </header>

        {/* Losing the desk is the one state that must not be missed: the whole
            width, in the danger colour, saying what is being done about it. */}
        {offline && (
          <div className="offline" role="alert">
            <Icon name="warning" size={18} />
            <span>{t('Sin conexión con la mesa · reintentando')}</span>
          </div>
        )}

        {toast !== null && (
          <Toast
            toast={typeof toast === 'string' ? { text: toast, kind: 'error' } : toast}
            onClose={() => setToast(null)}
          />
        )}

        {/* A crash left edits newer than the file. Offered, never auto-loaded:
            whether the last thirty seconds beat the file is the operator's
            call, and "Seguir con el archivo" leaves the shadow alone (the
            next real save clears it). */}
        {project?.autosave && (
          <div className="notice">
            <span>
              {t('Hay una copia de recuperación más nueva que el proyecto (guardada')}{' '}
              {new Date(project.autosave.savedAt).toLocaleTimeString()}).
            </span>
            <button
              type="button"
              onClick={() =>
                api.recoverAutosave().then(
                  () => api.project().then(setProject, () => undefined),
                  (e: unknown) => setToast(e instanceof Error ? e.message : String(e)),
                )
              }
            >
              {t('Recuperar')}
            </button>
            <button
              type="button"
              onClick={() =>
                setProject((current) => {
                  if (current === null) return current
                  // exactOptionalPropertyTypes: absent, not undefined.
                  const { autosave: _dismissed, ...rest } = current
                  return rest
                })
              }
            >
              {t('Seguir con el archivo')}
            </button>
          </div>
        )}

        {/* Closing the desktop window over unsaved edits. Guardar y salir is
            the default because it is almost always the answer; Cancelar leaves
            everything exactly as it was. */}
        {closeAsk && (
          <Sheet
            label={t('Cerrar con cambios sin guardar')}
            size="s"
            onClose={() => setCloseAsk(false)}
          >
            <h2>{t('Hay cambios sin guardar')}</h2>
            <p>{t('¿Guardar el proyecto antes de salir?')}</p>
            <div className="sheet-actions" data-stack="true">
              <button
                type="button"
                className="primary"
                onClick={() =>
                  api.saveProject().then(
                    () => resolveClose(),
                    (e: unknown) => {
                      setCloseAsk(false)
                      setToast(e instanceof Error ? e.message : String(e))
                    },
                  )
                }
              >
                {t('Guardar y salir')}
              </button>
              <button type="button" className="destructive" onClick={() => resolveClose()}>
                {t('Salir sin guardar')}
              </button>
              <button type="button" onClick={() => setCloseAsk(false)}>
                {t('Cancelar')}
              </button>
            </div>
          </Sheet>
        )}

        {/* Nothing behind it works without the token, and a console that
            half-renders and half-refuses reads as broken rather than as
            locked -- so this one cannot be waved away. */}
        {needToken && (
          <Sheet
            label={t('Conectar con la mesa')}
            size="s"
            className="gate"
            dismissable={false}
            onClose={() => undefined}
          >
            <form
              className="sheet-form"
              onSubmit={(event) => {
                event.preventDefault()
                const field = event.currentTarget.elements.namedItem('token') as HTMLInputElement
                if (field.value.trim() === '') return
                setToken(field.value)
                /* A full reload rather than surgical refetches: every request
                   and the feed must retry with the new token, and boot already
                   knows how to bring everything up in order. */
                window.location.reload()
              }}
            >
              <h2>{t('Conectar con la mesa')}</h2>
              <p>
                {t('Este daemon pide un token. Está en el archivo')}{' '}
                <code>~/.orchidlights/api-token</code> {t('de la máquina que lo ejecuta.')}
              </p>
              <input
                name="token"
                type="password"
                autoComplete="off"
                placeholder="Token"
                aria-label={t('Token de acceso')}
              />
              <div className="sheet-actions">
                <button type="submit" className="primary">
                  {t('Conectar')}
                </button>
              </div>
            </form>
          </Sheet>
        )}

        {view === 'console' && (pages.length > 1 || framePages > 1) && (
          <nav className="pages">
            {pages.length > 1 &&
              pages.map((p, i) => (
                <button
                  key={p.id}
                  type="button"
                  onClick={() => {
                    setPage(i)
                    setFramePage(0)
                  }}
                  aria-pressed={i === page}
                >
                  {p.caption || `${t('Página')} ${i + 1}`}
                </button>
              ))}
            {framePages > 1 &&
              Array.from({ length: framePages }, (_, i) => (
                <button
                  // biome-ignore lint/suspicious/noArrayIndexKey: the index is the page
                  key={`page-${i}`}
                  type="button"
                  onClick={() => setFramePage(i)}
                  aria-pressed={i === framePage}
                >
                  {i + 1}
                </button>
              ))}
          </nav>
        )}

        {/* What the mode expects of you, in one line.
       *
         Both non-run modes change what a tap does, and a screen that changes
         under your finger without saying so is a screen you learn by making
         mistakes on. One sentence costs nothing and removes the whole class. */}
        {view === 'console' && mode !== 'run' && mode !== 'midi' && (
          <p className="modehint">
            {mode === 'arrange'
              ? t(
                  'Arrastra un widget para moverlo, o tócalo y luego toca un hueco. Escape lo devuelve.',
                )
              : t('Toca un widget para editarlo. Escape cierra el panel.')}
          </p>
        )}

        {view === 'console' && mode === 'edit' && (
          <nav className="palette" aria-label={t('Añadir widget')}>
            <span className="hint">{t('Añadir:')}</span>
            {CREATABLE.map((c) => (
              <button key={c.type} type="button" onClick={() => addWidget(c.type)}>
                + {t(c.label)}
              </button>
            ))}
            {fixtures.length > 0 && (
              <button type="button" className="tb-quickshow" onClick={() => setQuickShowOpen(true)}>
                {t('Quick Show')}
              </button>
            )}
          </nav>
        )}

        {/* A console written by QLC+ 4 carries no widget ids, and every edit
          addresses a widget by id -- so it is not partly editable, it is not
          editable at all until this has run. Saying so beats a screen full of
          widgets that quietly refuse to be tapped. */}
        {view === 'console' && mode === 'edit' && unidentified > 0 && (
          <div className="notice">
            <span>
              {unidentified}{' '}
              {t(
                'widgets vienen sin identificador, de una versión antigua de QLC+, y no se pueden editar hasta que lo tengan.',
              )}
            </span>
            <button type="button" onClick={assignIds}>
              {t('Asignar identificadores')}
            </button>
          </div>
        )}

        {/* The thing that follows the finger.
       *
         Fixed to the viewport and outside every scrolling box, because a ghost
         clipped by the container it started in stops being a ghost. It never
         takes a pointer event: the drop target is read with elementFromPoint,
         and a ghost that answered would be the only thing ever found. */}
        {ghost !== null && (
          <div
            className="ghost"
            style={{ left: `${ghost.x}px`, top: `${ghost.y}px` }}
            aria-hidden="true"
          >
            {ghost.label}
          </div>
        )}

        {view === 'build' ? (
          <main className="console">
            <Montaje
              visible={visibleViews}
              counts={{ functions: functions.length, fixtures: fixtures.length }}
              onView={goTo}
            />
          </main>
        ) : view === 'desk' ? (
          <main className="console">
            <Mesa
              fixtures={fixtures}
              frames={frames}
              held={deskHeld}
              onHeld={(universe, channels) =>
                setDeskHeld((current) => ({ ...current, [universe]: channels }))
              }
              onError={setToast}
            />
          </main>
        ) : view === 'stage3d' ? (
          <main className="console">
            <Suspense fallback={<p className="hint">{t('Cargando el escenario…')}</p>}>
              <Stage3D universes={frames} revision={revision} onError={setToast} />
            </Suspense>
          </main>
        ) : view === 'remote' ? (
          <main className="console">
            <RemotePanel revision={remoteRev} />
          </main>
        ) : view === 'assistant' ? (
          <main className="console">
            <Suspense fallback={<p className="hint">{t('Cargando el asistente…')}</p>}>
              <Conversacion />
            </Suspense>
          </main>
        ) : view === 'plan' ? (
          <main className="console">
            {planError && <p className="editor-error">{planError}</p>}
            <Plan
              revision={revision}
              universes={frames}
              functions={functions}
              running={running}
              blackout={blackout}
              onBlackout={() => buttonAction('Blackout')}
              onToggle={toggle}
              onError={setPlanError}
            />
          </main>
        ) : view === 'setup' ? (
          <main className="console">
            {/* The patch changes what the console is pointing at, so a fixture
              added or removed here has to reach the widget editor too. */}
            <Setup
              revision={revision}
              levels={groupLevels}
              onLevel={setGroupLevel}
              onChanged={reloadFixtures}
              onDeleted={(what) => notify(what, { label: t('Deshacer'), run: () => void undo() })}
            />
          </main>
        ) : view === 'functions' ? (
          <main className="console">
            <Functions
              functions={functions}
              fixtures={fixtures}
              shows={shows}
              running={running}
              revision={revision}
              pilot={pilot}
              onPilotChanged={reloadPilot}
              onToggle={toggle}
              onTransport={transport}
              onChanged={reloadFunctions}
              onDeleted={(what) => notify(what, { label: t('Deshacer'), run: () => void undo() })}
            />
          </main>
        ) : (
          <div className="workspace">
            <main
              className="console"
              /* Tapping the space around the widgets puts the panel away. Every
               interface with a selection has this, and its absence is only
               noticed as a nagging sense that something is stuck open. */
              onPointerDown={(event) => {
                if (mode !== 'edit' && mode !== 'midi') return
                if ((event.target as HTMLElement).closest('.widget') !== null) return
                setSelected(null)
                setMidiGmArmed(false)
              }}
            >
              {error && <p className="empty">{error}</p>}

              {current ? (
                <Surface
                  rows={rows}
                  running={running}
                  allFunctions={functions}
                  onToggle={toggle}
                  desk={{
                    blackout,
                    onFlash: flash,
                    onOverride: override,
                    onAction: buttonAction,
                    framePages: sharedPages,
                    onFramePage: turnFramePage,
                    onSideFader: cuelistFader,
                  }}
                  onCueList={cueList}
                  pads={pads}
                  onPad={movePad}
                  onPreset={applyPreset}
                  audio={audio}
                  spectrum={spectrum}
                  onAudio={toggleAudio}
                  levels={levels}
                  onLevel={setLevel}
                  onSpeed={setSpeed}
                  editing={editing}
                  dragging={dragging}
                  dropAt={dropAt}
                  ghost={ghost}
                  onDragStart={setDragging}
                  onDragMove={dragMove}
                  onDragEnd={dragEnd}
                  onDrop={drop}
                  selecting={mode === 'edit' || mode === 'midi'}
                  midiMode={mode === 'midi'}
                  selected={selected}
                  onSelect={(id) => {
                    setMidiGmArmed(false)
                    setSelected(id)
                  }}
                  levelsOpen={levelsOpen}
                  onLevelsOpen={setLevelsOpen}
                />
              ) : functions.length === 0 && fixtures.length === 0 && !error ? (
                <EmptyDesk visible={visibleViews} onView={goTo} />
              ) : (
                <FunctionList functions={functions} onToggle={toggle} />
              )}
            </main>

            {mode === 'edit' && selectedWidget && (
              <WidgetEditor
                widget={selectedWidget}
                functions={functions}
                fixtures={fixtures}
                learning={lastInput}
                onApply={editWidget}
                onDelete={deleteWidget}
                onClose={() => setSelected(null)}
              />
            )}

            {mode === 'midi' && (
              <MidiMappingBar
                target={
                  (midiGmArmed && grandMaster
                    ? { kind: 'grandmaster', state: grandMaster }
                    : selectedWidget && isMidiMappable(selectedWidget)
                      ? { kind: 'widget', widget: selectedWidget }
                      : null) satisfies MidiLearnTarget
                }
                learning={lastInput}
                onEditWidget={editWidgetById}
                onEditGrandMaster={async (patch) => {
                  const next = await api.setGrandMaster(patch)
                  setGrandMaster(next)
                }}
                onClearSelection={() => {
                  setSelected(null)
                  setMidiGmArmed(false)
                }}
                onOpenWizard={() => setMidiWizardOpen(true)}
                onExit={() => {
                  setMode('run')
                  setSelected(null)
                  setMidiGmArmed(false)
                }}
              />
            )}

            {midiWizardOpen && (
              <MidiDeviceWizard
                onPatched={() => {
                  void refresh()
                  api
                    .universes()
                    .then((list) => {
                      if (!Array.isArray(list)) return
                      const dmx = list.filter((u) => u.outputs.length > 0).length
                      const midi = list.filter(
                        (u) => u.input && isMidiPlugin(u.input.plugin),
                      ).length
                      setIoSummary({ dmx, midi })
                    })
                    .catch(() => undefined)
                }}
                onClose={() => setMidiWizardOpen(false)}
              />
            )}

            {quickShowOpen && (
              <QuickShowModal
                fixtures={fixtures}
                vcRoot={vc}
                onGenerated={() => void Promise.all([refresh(), reloadFunctions()])}
                onClose={() => setQuickShowOpen(false)}
              />
            )}
          </div>
        )}
      </div>
    </div>
  )
}

/** What a button needs beyond its own function: the desk-wide actions.
 *  Bundled so the plumbing through Surface and NestedFrame stays one prop. */
interface DeskActions {
  blackout: boolean
  onFlash: (id: number, on: boolean, flags?: { override?: boolean; forceLTP?: boolean }) => void
  /** Override buttons: latch the scene over the rig, or release it. */
  onOverride: (id: number) => void
  framePages: Record<number, number>
  onFramePage: (id: number, page: number) => void
  onSideFader: (chaser: number, mode: string, value: number) => void
  onAction: (action: 'Blackout' | 'StopAll') => void
}

function Surface({
  rows,
  running,
  allFunctions,
  onToggle,
  onCueList,
  pads,
  onPad,
  onPreset,
  audio,
  spectrum,
  onAudio,
  levels,
  onLevel,
  onSpeed,
  editing,
  dragging,
  dropAt,
  ghost,
  onDragStart,
  onDragMove,
  onDragEnd,
  onDrop,
  selecting,
  midiMode = false,
  selected,
  onSelect,
  desk,
  levelsOpen,
  onLevelsOpen,
}: {
  /** On a phone the levels are a sheet over the console: open or folded. */
  levelsOpen: boolean
  onLevelsOpen: (open: boolean) => void
  rows: Row[]
  running: Set<number>
  allFunctions: FunctionState[]
  onToggle: (id: number) => void
  desk: DeskActions
  onCueList: (chaser: number, action: CueAction, index?: number) => void
  pads: Record<number, { x: number; y: number }>
  onPad: (id: number, x: number, y: number) => void
  onPreset: (id: number, preset: number) => void
  audio: Record<number, { enabled: boolean; capturing: boolean; unavailable?: string }>
  spectrum: { bands: number[]; volume: number }
  onAudio: (id: number, enabled: boolean) => void
  levels: Record<number, number>
  onLevel: (id: number, value: number) => void
  onSpeed: (id: number, milliseconds: number) => void
  editing: boolean
  dragging: number | null
  dropAt: Insertion | null
  ghost: { x: number; y: number; label: string } | null
  onDragStart: (id: number | null) => void
  onDragMove: (x: number, y: number, label: string) => void
  onDragEnd: () => void
  onDrop: (rowIndex: number, beforeId: number | null) => void
  selecting: boolean
  midiMode?: boolean
  selected: number | null
  onSelect: (id: number) => void
}) {
  if (rows.length === 0) {
    return <p className="empty">{t('Esta página está vacía.')}</p>
  }

  /* Two ways to draw the same console.
   *
     Running it, the console is a screen: sections with headings, a grid of
     equal controls, faders in a column of their own. Arranging or editing it,
     it is the operator's own rows again -- because that is what is being
     arranged, and a drag that reorders something drawn somewhere else is a drag
     nobody can aim.
   *
     Neither changes the project. The grid flows in document order, so the order
     arranged in the other mode is still the order that comes out here. */
  if (!editing && !selecting) {
    const sections = toSections(rows)

    const draw = (widget: VcWidget, index: number) => (
      <Widget
        key={widget.id ?? `w-${index}`}
        widget={widget}
        rowIndex={0}
        dropBefore={false}
        grow={1}
        running={running}
        allFunctions={allFunctions}
        onToggle={onToggle}
        desk={desk}
        onCueList={onCueList}
        pads={pads}
        onPad={onPad}
        onPreset={onPreset}
        audio={audio}
        spectrum={spectrum}
        onAudio={onAudio}
        levels={levels}
        onLevel={onLevel}
        onSpeed={onSpeed}
        editing={false}
        dragged={false}
        onDragStart={onDragStart}
        onDragMove={onDragMove}
        onDragEnd={onDragEnd}
        selecting={false}
        midiMode={false}
        selected={false}
        onSelect={onSelect}
      />
    )

    /* Every fader in one column, for the whole console rather than per section.
     *
       A fader is a thing you hold while you press other things, so it wants to
       be in the same place all the time and always reachable -- which is what a
       desk does with them, and what a per-section strip cannot do: it puts the
       levels wherever their heading happens to fall, and leaves a hole beside
       whichever section is short.
     *
       The section each group came from stays written above it, so nothing is
       lost by moving them. */
    const levelGroups = sections
      .filter((section) => section.levels.length > 0)
      .map((section) => ({ title: section.title, widgets: section.levels }))

    return (
      <div className="board" data-levels={levelGroups.length > 0}>
        <div className="blocks">
          {sections.map((section, index) => (
            <section className="block" key={section.title ?? `block-${index}`}>
              {section.title !== null && (
                /* A label with nothing under it is the designer talking, not
                   organizing: drawn quieter than the headings that head. */
                <Heading
                  text={section.title}
                  quiet={section.controls.length === 0 && section.levels.length === 0}
                />
              )}
              {section.controls.length > 0 && (
                <div className="grid">{section.controls.map(draw)}</div>
              )}
            </section>
          ))}
        </div>

        {levelGroups.length > 0 && (
          <aside className="levels" aria-label={t('Niveles')} data-open={levelsOpen}>
            {/* With room this is a heading over a column. On a phone it is the
                handle of a sheet: a tap raises the faders over the console and
                another puts them away, so a fader is never more than one touch
                from the hand holding the phone. */}
            <button
              type="button"
              className="levels-handle"
              aria-expanded={levelsOpen}
              onClick={() => onLevelsOpen(!levelsOpen)}
            >
              <h2 className="section">{t('Niveles')}</h2>
              <Icon name={levelsOpen ? 'chevronDown' : 'chevronUp'} size={18} />
            </button>
            {levelGroups.map((group, index) => (
              <div className="levels-group" key={group.title ?? `levels-${index}`}>
                {/* Only worth a caption when there is more than one group to
                    tell apart. */}
                {levelGroups.length > 1 && group.title !== null && (
                  <span className="levels-title">{group.title}</span>
                )}
                {group.widgets.map(draw)}
              </div>
            ))}
          </aside>
        )}
      </div>
    )
  }

  return (
    <>
      {rows.map((row, rowIndex) => (
        <div
          className="row"
          key={`${rowIndex}-${row.widgets[0]?.id}`}
          data-editing={editing}
          data-row={rowIndex}
        >
          {row.widgets.map((child, childIndex) => (
            // Position in the key, because an id is not guaranteed: a console
            // from QLC+ 4 has none until the operator asks for them.
            <Fragment key={child.id ?? `${rowIndex}-${childIndex}`}>
              {/* The sticky path: tapped rather than dragged, the widget waits
                  and every gap becomes a target. Kept because it is the precise
                  way to place something on a phone, and the only way without a
                  pointer at all. */}
              {editing && dragging !== null && dragging !== child.id && ghost === null && (
                <DropSlot onDrop={() => onDrop(rowIndex, child.id ?? null)} />
              )}
              <Widget
                widget={child}
                rowIndex={rowIndex}
                dropBefore={
                  dropAt !== null &&
                  dropAt.rowIndex === rowIndex &&
                  dropAt.beforeId === (child.id ?? null)
                }
                grow={growFactor(child, row)}
                running={running}
                allFunctions={allFunctions}
                onToggle={onToggle}
                desk={desk}
                onCueList={onCueList}
                pads={pads}
                onPad={onPad}
                onPreset={onPreset}
                audio={audio}
                spectrum={spectrum}
                onAudio={onAudio}
                levels={levels}
                onLevel={onLevel}
                onSpeed={onSpeed}
                editing={editing}
                dragged={dragging === child.id}
                onDragStart={onDragStart}
                onDragMove={onDragMove}
                onDragEnd={onDragEnd}
                selecting={selecting}
                midiMode={midiMode}
                selected={selected === child.id}
                onSelect={onSelect}
              />
            </Fragment>
          ))}
          {editing && dragging !== null && ghost === null && (
            <DropSlot onDrop={() => onDrop(rowIndex, null)} />
          )}
          {/* The caret for "at the end of this row", which has no widget to sit
              in front of. */}
          {editing &&
            dropAt !== null &&
            dropAt.rowIndex === rowIndex &&
            dropAt.beforeId === null && <span className="caret" aria-hidden="true" />}
        </div>
      ))}

      {editing && dragging !== null && (
        <div className="row newrow" data-active={dropAt !== null && dropAt.rowIndex >= rows.length}>
          <DropSlot wide onDrop={() => onDrop(rows.length, null)} label={t('Nueva fila')} />
        </div>
      )}
    </>
  )
}

/**
 * A place a dragged widget can land.
 *
 * pointerup rather than a drag event: HTML5 drag and drop does not fire on
 * touch at all, and this is meant to be used on a phone.
 */
function DropSlot({
  onDrop,
  wide,
  label,
}: {
  onDrop: () => void
  wide?: boolean
  label?: string
}) {
  return (
    <button
      type="button"
      className="dropslot"
      data-wide={wide === true}
      onPointerUp={onDrop}
      onClick={onDrop}
      aria-label={label ?? t('Soltar aquí')}
    >
      {label}
    </button>
  )
}

function Widget({
  widget,
  grow,
  running,
  allFunctions,
  onToggle,
  desk,
  onCueList,
  pads,
  onPad,
  onPreset,
  audio,
  spectrum,
  onAudio,
  levels,
  onLevel,
  onSpeed,
  editing,
  dragged,
  rowIndex,
  dropBefore,
  onDragStart,
  onDragMove,
  onDragEnd,
  selecting,
  midiMode = false,
  selected,
  onSelect,
}: {
  widget: VcWidget
  grow: number
  running: Set<number>
  allFunctions: FunctionState[]
  onToggle: (id: number) => void
  desk: DeskActions
  onCueList: (chaser: number, action: CueAction, index?: number) => void
  pads: Record<number, { x: number; y: number }>
  onPad: (id: number, x: number, y: number) => void
  onPreset: (id: number, preset: number) => void
  audio: Record<number, { enabled: boolean; capturing: boolean; unavailable?: string }>
  spectrum: { bands: number[]; volume: number }
  onAudio: (id: number, enabled: boolean) => void
  levels: Record<number, number>
  onLevel: (id: number, value: number) => void
  onSpeed: (id: number, milliseconds: number) => void
  editing: boolean
  dragged: boolean
  rowIndex: number
  /** The drop caret belongs immediately before this widget. */
  dropBefore: boolean
  onDragStart: (id: number | null) => void
  onDragMove: (x: number, y: number, label: string) => void
  onDragEnd: () => void
  selecting: boolean
  midiMode?: boolean
  selected: boolean
  onSelect: (id: number) => void
}) {
  /* The colour the designer gave the widget, shown as a stripe down its edge
     rather than poured over the whole card.
   *
     Flooding it was how the old desk did it and it costs twice: the caption
     goes unreadable whenever the pair was picked for a lamp instead of a
     screen, and a wall of saturated slabs leaves nothing to tell the operator
     what is running -- every card already shouts. On the edge the colour still
     identifies the button across a dark room, and the card is free to say
     something with its own surface. Foreground stands in when that is the only
     colour there is, so nothing the designer chose is dropped. */
  const tint = widget.background ?? widget.foreground
  const style = {
    '--grow': grow,
    ...(tint ? { '--tint': tint } : {}),
  } as React.CSSProperties
  /* A running card fills with its own colour, so the screen shows what the
     rig is doing. Whether the words on that fill are dark or light depends on
     the colour, and only arithmetic can say which. */
  const lit = litOnLight(tint)

  /* Pressed and not yet answered: the card says so the instant the finger
     lands, and stops saying it when the daemon's word arrives -- or after a
     second and a half, when it plainly is not coming. */
  const fid = widget.functionId
  const isOn = fid !== undefined && running.has(fid)
  const [pendingFrom, setPendingFrom] = useState<boolean | null>(null)
  useEffect(() => {
    if (pendingFrom === null) return
    const timer = setTimeout(() => setPendingFrom(null), 1500)
    return () => clearTimeout(timer)
  }, [pendingFrom])
  const pending = pendingFrom !== null && pendingFrom === isOn

  /* Where the finger went down, and whether it has gone anywhere since. In a
     ref because a drag that re-rendered on every pixel would drop frames on the
     one screen where dropped frames read as the desk being slow. */
  const origin = useRef<{ x: number; y: number; moved: boolean } | null>(null)

  // While arranging, every widget is a handle and nothing fires its function:
  // moving a button must never also press it.
  if (editing) {
    const label = widget.caption || widget.type

    return (
      <>
        {dropBefore && <span className="caret" aria-hidden="true" />}
        <button
          type="button"
          className={`widget ${widget.type} arranging`}
          style={style}
          data-tint={tint !== undefined}
          /* A frame arranged as a chip hides its children; the count (drawn by
             CSS, so the drag ghost's text stays the caption alone) says the
             box is full, and five near-empty cards stop reading as broken. */
          data-inside={
            isContainer(widget) && (widget.children?.length ?? 0) > 0
              ? widget.children?.length
              : undefined
          }
          data-dragged={dragged}
          data-widget-id={widget.id ?? ''}
          data-row={rowIndex}
          /* Both gestures, decided by whether the finger moved.
           *
             A drag is what a hand reaches for and it shows where the widget is
             going. A tap is what works when there is no pointer to drag with,
             and it is the precise way to place something on a phone: the widget
             waits, every gap becomes a target, and one more tap puts it there.
             Neither has to be chosen or explained. */
          onPointerDown={(event) => {
            event.currentTarget.setPointerCapture(event.pointerId)
            origin.current = { x: event.clientX, y: event.clientY, moved: false }
            onDragStart(widget.id ?? null)
          }}
          onPointerMove={(event) => {
            const from = origin.current
            if (from === null) return

            /* A threshold, so a tap that trembles is still a tap. Below it
               nothing has begun and the sticky path is still on the table. */
            if (!from.moved) {
              const far =
                Math.abs(event.clientX - from.x) > 8 || Math.abs(event.clientY - from.y) > 8
              if (!far) return
              origin.current = { ...from, moved: true }
            }

            onDragMove(event.clientX, event.clientY, label)
          }}
          onPointerUp={() => {
            const moved = origin.current?.moved === true
            origin.current = null
            if (moved) onDragEnd()
            else if (dragged) onDragStart(null) // tapped again: put it down
          }}
          onPointerCancel={() => {
            origin.current = null
            onDragStart(null)
          }}
        >
          {label}
        </button>
      </>
    )
  }

  /* A label is a section heading, and QLC+ has no other way to write one.
   *
     Operators spell them "— MAESTRO —" because a label is all the format
     offers, so the dashes are a workaround for a missing feature, not part of
     the name. Read as a heading and drawn as one, the console gets the
     structure its author was reaching for. In arrange and edit mode it stays a
     widget: there it is a thing to move and rename, not a title. */
  if (widget.type === 'label' && !editing && !selecting) {
    const heading = (widget.caption ?? '').replace(/^[\s\u2014\u2013-]+|[\s\u2014\u2013-]+$/g, '')
    if (heading === '') return null

    return <h2 className="section">{heading}</h2>
  }

  // And while editing or MIDI mapping, a tap picks the widget rather than operating it. Same
  // rule, same reason: choosing what a button does must not also press it.
  if (selecting) {
    const canMidi = !midiMode || isMidiMappable(widget)
    const mapped = midiMode && (Boolean(widget.input) || (widget.speedInputs?.length ?? 0) > 0)
    return (
      <button
        type="button"
        className={`widget ${widget.type} arranging`}
        style={style}
        data-selected={selected}
        data-midi-mode={midiMode === true ? 'true' : undefined}
        data-midi-armed={midiMode && selected ? 'true' : undefined}
        data-midi-mapped={midiMode && mapped ? 'true' : undefined}
        data-unidentified={widget.id === undefined}
        aria-pressed={selected}
        disabled={widget.id === undefined || !canMidi}
        onClick={() => widget.id !== undefined && canMidi && onSelect(widget.id)}
      >
        {/* One child, so the line break works: .widget is a flex container and
            a bare <br> between two text nodes never breaks anything. */}
        <span>
          {widget.caption || widget.type}
          <br />
          {midiMode ? (
            <small className="midi-badge">{canMidi ? midiBadgeText(widget) : widget.type}</small>
          ) : (
            <small>{widget.id === undefined ? t('sin identificador') : widget.type}</small>
          )}
        </span>
      </button>
    )
  }

  if (widget.type === 'label') {
    return <div className="widget label">{widget.caption}</div>
  }

  if (widget.type === 'button') {
    const action = widget.action ?? 'Toggle'

    /* Blackout and stop-all carry no function of their own: QLC+ writes the
       invalid-id sentinel there. Before this branch they fell through to the
       toggle path and started a function that does not exist -- the daemon
       said so, and the error was dropped on the floor. */
    if (action === 'Blackout' || action === 'StopAll') {
      const active = action === 'Blackout' && desk.blackout
      return (
        <button
          type="button"
          className="widget button"
          style={style}
          data-tint={tint !== undefined}
          data-on-light={lit}
          data-running={active}
          aria-pressed={active}
          onClick={() => desk.onAction(action)}
        >
          {widget.caption || (action === 'Blackout' ? 'Blackout' : t('Parar todo'))}
        </button>
      )
    }

    if (widget.functionId !== undefined) {
      const id = widget.functionId

      if (action === 'Flash') {
        /* Held, not latched: light while the finger is down. Releasing
           anywhere -- including off the button -- lets go, because a flash
           that sticks because the pointer slipped is a stuck light on stage. */
        return (
          <button
            type="button"
            className="widget button"
            style={style}
            data-tint={tint !== undefined}
            data-on-light={lit}
            data-running={running.has(id)}
            aria-pressed={running.has(id)}
            onPointerDown={(e) => {
              /* Capture is the enhancement -- releasing off the button still
                 lets go -- and it must never gate the action: a synthetic
                 pointer (tests, some assistive tech) has no capturable id and
                 throws. */
              try {
                e.currentTarget.setPointerCapture(e.pointerId)
              } catch {
                // The pointerup listener still covers the common case.
              }
              desk.onFlash(id, true, {
                override: widget.flashOverride ?? false,
                forceLTP: widget.flashForceLTP ?? false,
              })
            }}
            onPointerUp={() => desk.onFlash(id, false)}
            onPointerCancel={() => desk.onFlash(id, false)}
          >
            {widget.caption || `#${id}`}
          </button>
        )
      }

      if (action === 'Override') {
        /* Latched, not held: the daemon keeps the scene over the rig until
           the next press and reports it as flashing, which `running` counts.
           Drawn like a toggle because to the operator it is one; what differs
           is what the engine does with the channels underneath. */
        return (
          <button
            type="button"
            className="widget button"
            style={style}
            data-tint={tint !== undefined}
            data-on-light={lit}
            data-pending={pending}
            data-running={running.has(id)}
            aria-pressed={running.has(id)}
            onClick={() => {
              setPendingFrom(isOn)
              desk.onOverride(id)
            }}
          >
            {widget.caption || `#${id}`}
          </button>
        )
      }

      return (
        <button
          type="button"
          className="widget button"
          style={style}
          data-tint={tint !== undefined}
          data-on-light={lit}
          data-pending={pending}
          data-running={running.has(id)}
          aria-pressed={running.has(id)}
          onClick={() => {
            setPendingFrom(isOn)
            onToggle(id)
          }}
        >
          {widget.caption || `#${id}`}
        </button>
      )
    }
  }

  if (widget.type === 'clock') {
    return <ClockFace widget={widget} style={style} />
  }

  if (widget.type === 'audiotriggers') {
    const state = audio[widget.id ?? -1]
    return (
      <AudioTriggers
        widget={widget}
        style={style}
        spectrum={spectrum.bands}
        volume={spectrum.volume}
        enabled={state?.enabled === true}
        capturing={state?.capturing === true}
        {...(state?.unavailable ? { unavailable: state.unavailable } : {})}
        onToggle={onAudio}
      />
    )
  }

  if (widget.type === 'matrix') {
    return (
      <MatrixWidget
        widget={widget}
        style={style}
        value={levels[widget.id ?? -1] ?? widget.value ?? 0}
        onLevel={onLevel}
        onPreset={onPreset}
      />
    )
  }

  if (widget.type === 'xypad') {
    return (
      <XYPad
        widget={widget}
        style={style}
        position={pads[widget.id ?? -1] ?? { x: widget.padX ?? 0, y: widget.padY ?? 0 }}
        onMove={onPad}
        onToggle={onToggle}
      />
    )
  }

  if (widget.type === 'cuelist') {
    return (
      <CueList
        widget={widget}
        style={style}
        functions={allFunctions}
        onCommand={onCueList}
        onSideFader={desk.onSideFader}
      />
    )
  }

  if (widget.speedTargets) {
    return (
      <SpeedDial
        widget={widget}
        style={style}
        value={levels[widget.id ?? -1] ?? widget.speedMs ?? 0}
        onChange={onSpeed}
      />
    )
  }

  if (widget.sliderMode) {
    return (
      <Fader
        widget={widget}
        style={style}
        value={levels[widget.id ?? -1] ?? widget.value ?? 0}
        onChange={onLevel}
      />
    )
  }

  if (isContainer(widget)) {
    return (
      <NestedFrame
        widget={widget}
        style={style}
        running={running}
        allFunctions={allFunctions}
        onToggle={onToggle}
        desk={desk}
        onCueList={onCueList}
        pads={pads}
        onPad={onPad}
        onPreset={onPreset}
        audio={audio}
        spectrum={spectrum}
        onAudio={onAudio}
        levels={levels}
        onLevel={onLevel}
        onSpeed={onSpeed}
      />
    )
  }

  // Sliders, XY pads, cue lists and the rest still need their own controls.
  // Showing them greyed out is honest; hiding them would make the console look
  // complete when it is not.
  return (
    <div className="widget unsupported" style={style}>
      <span>
        {widget.caption || widget.type}
        <br />
        <small>({widget.type})</small>
      </span>
    </div>
  )
}

/**
 * A frame inside a page, with what is in it.
 *
 * Drawn as a grey box until now, which on a console built out of frames meant
 * most of the show was invisible: the QLC+ sample has 125 widgets and four of
 * them were on screen.
 *
 * Its children reflow by the same rule as the page, so a frame on a phone
 * wraps rather than shrinking. Paging is the frame's own -- QLC+ stores pages
 * per frame, not per console.
 */
function NestedFrame({
  widget,
  style,
  running,
  allFunctions,
  desk,
  onToggle,
  onCueList,
  pads,
  onPad,
  onPreset,
  audio,
  spectrum,
  onAudio,
  levels,
  onLevel,
  onSpeed,
}: {
  widget: VcWidget
  style: React.CSSProperties
  running: Set<number>
  allFunctions: FunctionState[]
  desk: DeskActions
  onToggle: (id: number) => void
  onCueList: (chaser: number, action: CueAction, index?: number) => void
  pads: Record<number, { x: number; y: number }>
  onPad: (id: number, x: number, y: number) => void
  onPreset: (id: number, preset: number) => void
  audio: Record<number, { enabled: boolean; capturing: boolean; unavailable?: string }>
  spectrum: { bands: number[]; volume: number }
  onAudio: (id: number, enabled: boolean) => void
  levels: Record<number, number>
  onLevel: (id: number, value: number) => void
  onSpeed: (id: number, milliseconds: number) => void
}) {
  /* The page is daemon-shared state (external input turns it, every client
     follows); the local fallback covers frames with no id. */
  const [localPage, setLocalPage] = useState(widget.currentPage ?? 0)
  const page =
    widget.id !== undefined ? (desk.framePages[widget.id] ?? widget.currentPage ?? 0) : localPage
  const setPage = (next: number) => {
    if (widget.id !== undefined) desk.onFramePage(widget.id, next)
    else setLocalPage(next)
  }

  const children = childrenOnPage(widget, page)
  const rows = groupIntoRows(children)
  const pages = widget.pages ?? 0

  return (
    <section
      className="widget frame"
      style={{ ...style, '--basis': '100%' } as React.CSSProperties}
      data-solo={widget.type === 'soloframe'}
    >
      {/* A header-less frame is a grouping the designer wanted invisible, so
          giving it a title would be adding furniture nobody asked for. */}
      {widget.showHeader !== false && (widget.caption || pages > 1) && (
        <header className="frame-head">
          <span>{widget.caption}</span>
          {pages > 1 && (
            <nav className="frame-pages">
              {Array.from({ length: pages }, (_, index) => (
                <button
                  // The page number is the identity: a fixed list, in order.
                  // biome-ignore lint/suspicious/noArrayIndexKey: the index is the page
                  key={index}
                  type="button"
                  aria-pressed={index === page}
                  onClick={() => setPage(index)}
                >
                  {widget.pageShortcuts?.find((s) => s.page === index)?.name || index + 1}
                </button>
              ))}
            </nav>
          )}
        </header>
      )}

      <div className="frame-body">
        {rows.map((row, rowIndex) => (
          <div className="row" key={`${rowIndex}-${row.widgets[0]?.id}`}>
            {row.widgets.map((child, childIndex) => (
              <Widget
                key={child.id ?? `${rowIndex}-${childIndex}`}
                widget={child}
                grow={growFactor(child, row)}
                running={running}
                allFunctions={allFunctions}
                onToggle={onToggle}
                desk={desk}
                onCueList={onCueList}
                pads={pads}
                onPad={onPad}
                onPreset={onPreset}
                audio={audio}
                spectrum={spectrum}
                onAudio={onAudio}
                levels={levels}
                onLevel={onLevel}
                onSpeed={onSpeed}
                editing={false}
                dragged={false}
                rowIndex={rowIndex}
                dropBefore={false}
                onDragStart={() => undefined}
                onDragMove={() => undefined}
                onDragEnd={() => undefined}
                selecting={false}
                selected={false}
                onSelect={() => undefined}
              />
            ))}
          </div>
        ))}
        {rows.length === 0 && <p className="hint">Vacío.</p>}
      </div>
    </section>
  )
}

function SpeedDial({
  widget,
  style,
  value,
  onChange,
}: {
  widget: VcWidget
  style: React.CSSProperties
  value: number
  onChange: (id: number, milliseconds: number) => void
}) {
  const min = widget.speedMin ?? 0
  const max = widget.speedMax ?? 10000
  const count = widget.speedTargets?.length ?? 0

  // Same as a level fader: the engine addresses a dial by widget id.
  const usable = widget.id !== undefined

  return (
    <label className="widget fader speeddial" style={style} data-usable={usable}>
      <span className="fader-caption">{widget.caption || t('Velocidad')}</span>
      <span className="fader-value num">
        {value < 1000 ? `${value} ms` : `${(value / 1000).toFixed(2)} s`}
        {count > 0 && <> · {count} fn</>}
      </span>
      <Slider
        min={min}
        max={max}
        step={10}
        value={value}
        disabled={!usable}
        aria-label={widget.caption}
        onChange={(e) => widget.id !== undefined && onChange(widget.id, Number(e.target.value))}
      />
    </label>
  )
}

/** A section heading, and the aside the operator bracketed after it. */
function Heading({ text, quiet = false }: { text: string; quiet?: boolean }) {
  const { title, note } = splitHeading(text)
  return (
    <h2 className="section" data-note={quiet}>
      {title}
      {note !== null && <span className="section-note">{note}</span>}
    </h2>
  )
}

/**
 * The clock, actually drawn: ticking time for the plain one, the configured
 * span for countdown and stopwatch, and a chip when the agenda carries
 * schedules -- which run in the DAEMON, browser open or not.
 */
function ClockFace({ widget, style }: { widget: VcWidget; style: React.CSSProperties }) {
  const [now, setNow] = useState(() => new Date())

  useEffect(() => {
    const timer = setInterval(() => setNow(new Date()), 1000)
    return () => clearInterval(timer)
  }, [])

  const kind = widget.clockType ?? 'clock'
  const two = (n: number) => String(n).padStart(2, '0')
  const face =
    kind === 'clock'
      ? `${two(now.getHours())}:${two(now.getMinutes())}:${two(now.getSeconds())}`
      : (() => {
          const total = widget.clockTime ?? 0
          return `${two(Math.floor(total / 3600))}:${two(Math.floor((total % 3600) / 60))}:${two(total % 60)}`
        })()

  return (
    <div className="widget clock" style={style}>
      {widget.caption !== '' && <span className="clock-caption">{widget.caption}</span>}
      <span className="clock-face num">{face}</span>
      {(widget.schedules?.length ?? 0) > 0 && (
        <span className="chip num" title={t('Programaciones de la agenda (corren en el daemon)')}>
          <Icon name="clock" size={14} /> {widget.schedules?.length}
        </span>
      )}
    </div>
  )
}

function Fader({
  widget,
  style,
  value,
  onChange,
}: {
  widget: VcWidget
  style: React.CSSProperties
  value: number
  onChange: (id: number, value: number) => void
}) {
  const low = widget.low ?? 0
  const high = widget.high ?? 255
  const percent = high > low ? Math.round(((value - low) / (high - low)) * 100) : 0

  /* Movable when the daemon says there is something behind it: channels for a
     level fader, a function for a playback, something worth scaling for a
     submaster. And never without an id -- the engine keys its sliders by widget
     id, so a fader without one has nothing to address.
   *
   * Disabled is honest. Showing it live would be a lie the operator only
   * discovers when the light does not move. */
  const usable = widget.controllable === true && widget.id !== undefined

  return (
    <label
      className="widget fader"
      style={style}
      data-usable={usable}
      data-knob={widget.sliderStyle === 'Knob'}
    >
      <span className="fader-caption">{widget.caption || `#${widget.id ?? '?'}`}</span>
      <span className="fader-value num">{usable ? `${percent}%` : widget.sliderMode}</span>
      <Slider
        min={low}
        max={high}
        value={value}
        disabled={!usable}
        aria-label={widget.caption}
        onChange={(e) => widget.id !== undefined && onChange(widget.id, Number(e.target.value))}
      />
    </label>
  )
}

/**
 * A desk with nothing on it yet. Not a blank console with an apology, but the
 * three steps that make one, each a button that goes to where it is done.
 */
function EmptyDesk({ visible, onView }: { visible: View[]; onView: (view: View) => void }) {
  const steps: { view: View; title: string; detail: string }[] = [
    {
      view: 'setup',
      title: t('Patchea tus focos'),
      detail: t('Elige los modelos y dales una dirección DMX.'),
    },
    {
      view: 'functions',
      title: t('Crea una escena'),
      detail: t('Un look: qué canales, a qué valor.'),
    },
    {
      view: 'console',
      title: t('Ponla en un botón'),
      detail: t('Ordenar y Editar, aquí en la consola.'),
    },
  ]
  return (
    <section className="empty-desk" aria-label={t('Mesa vacía')}>
      <h1 className="screen-title">{t('Una mesa vacía')}</h1>
      <p className="hint">{t('Tres pasos y el show tiene algo que tocar.')}</p>
      <ol className="list" data-inset="true">
        {steps
          .filter((step) => visible.includes(step.view))
          .map((step, index) => (
            <li key={step.view}>
              <button type="button" className="list-row" onClick={() => onView(step.view)}>
                <span className="step-number num" aria-hidden="true">
                  {index + 1}
                </span>
                <span className="list-text">
                  <strong>{step.title}</strong>
                  <span>{step.detail}</span>
                </span>
                <Icon name="chevronRight" size={18} />
              </button>
            </li>
          ))}
      </ol>
      {visible.includes('assistant') && (
        <p className="hint">
          {t(
            'O cuéntaselo al Asistente (Ctrl+K) y que lo monte él: «seis PAR LED en el universo 1 y una escena azul».',
          )}
        </p>
      )}
    </section>
  )
}

function FunctionList({
  functions,
  onToggle,
}: {
  functions: FunctionState[]
  onToggle: (id: number) => void
}) {
  if (functions.length === 0) {
    return <p className="empty">{t('No hay ningún proyecto cargado.')}</p>
  }

  return (
    <div className="row">
      {functions.map((f) => (
        <button
          key={f.id}
          type="button"
          className="widget button"
          data-running={f.running}
          aria-pressed={f.running}
          onClick={() => onToggle(f.id)}
        >
          {f.name}
        </button>
      ))}
    </div>
  )
}

/**
 * Leaving operator mode: press and hold.
 *
 * A tap is what a sleeve does. A second of deliberate pressure is not, and it
 * needs no dialog to interrupt a show. This is a guard against accidents and
 * says so; it is not a lock, and calling it one would be a claim this codebase
 * has no business making.
 */
function Unlock({ onUnlock }: { onUnlock: () => void }) {
  const [held, setHeld] = useState(0)
  const timer = useRef<number | null>(null)

  const start = () => {
    if (timer.current !== null) return
    const began = performance.now()
    timer.current = window.setInterval(() => {
      const held = Math.min(1, (performance.now() - began) / 1000)
      setHeld(held)
      if (held >= 1) {
        stop()
        onUnlock()
      }
    }, 50)
  }

  const stop = () => {
    if (timer.current !== null) window.clearInterval(timer.current)
    timer.current = null
    setHeld(0)
  }

  /* Clearing the interval directly rather than through stop(): the cleanup
     must not depend on a function that is rebuilt on every render, and there is
     no state to reset on the way out of a component that is going away. */
  useEffect(
    () => () => {
      if (timer.current !== null) window.clearInterval(timer.current)
    },
    [],
  )

  return (
    <button
      type="button"
      className="unlock"
      style={{ '--held': held } as React.CSSProperties}
      title={t('Mantén pulsado para salir del modo operador')}
      onPointerDown={start}
      onPointerUp={stop}
      onPointerLeave={stop}
      onPointerCancel={stop}
    >
      {held > 0 ? (
        t('Suelta para cancelar…')
      ) : (
        <>
          <Icon name="lock" size={18} /> {t('Operador')}
        </>
      )}
    </button>
  )
}

/**
 * The settings the reference keeps in its UI dialog: theme, scale, language
 * -- and About, because a bug report without a version is a riddle. All
 * local to this device: two phones on one desk can disagree about language.
 *
 * Grouped the way a settings screen is read: how this screen looks, which
 * devices reach the desk, the assistant, and what this is.
 */
function Settings({
  theme,
  scale,
  dim,
  devices,
  onTheme,
  onScale,
  onDim,
  onDevices,
  onClose,
}: {
  theme: Theme
  scale: number
  dim: number
  /** Whether this device may see the paired devices at all. */
  devices: boolean
  onTheme: (theme: Theme) => void
  onScale: (scale: number) => void
  onDim: (dim: number) => void
  onDevices: () => void
  onClose: () => void
}) {
  const [about, setAbout] = useState<{ version?: string; name?: string } | null>(null)

  useEffect(() => {
    api
      .status()
      .then((s) => setAbout({ version: s.version, name: s.name }))
      .catch(() => setAbout(null))
  }, [])

  return (
    <Sheet label={t('Ajustes')} size="m" onClose={onClose}>
      <header className="sheet-head">
        <h2>{t('Ajustes')}</h2>
        <button type="button" className="primary" onClick={onClose}>
          {t('Listo')}
        </button>
      </header>

      <section className="settings-group" aria-label={t('Apariencia')}>
        <h3>{t('Apariencia')}</h3>
        <div className="field">
          <span>{t('Tema')}</span>
          <Segmented
            label={t('Tema')}
            value={theme}
            options={[
              {
                value: 'light',
                label: t('Claro'),
                title: t('Para montar con luz: una oficina, de día'),
              },
              {
                value: 'grey',
                label: t('Gris'),
                title: t('Para la media luz: con la luz de trabajo encendida'),
              },
              { value: 'stage', label: t('Oscuro'), title: t('Para la función, a oscuras') },
              {
                value: 'blackout',
                label: t('Pase'),
                title: t('Solo rojo, para no perder la vista en la oscuridad (Ctrl+Alt+P)'),
              },
            ]}
            onChange={onTheme}
          />
        </div>

        {/* Below the screen's own minimum: a black veil over everything. It
            only matters in the pass, so that is where it is offered. */}
        {theme === 'blackout' && (
          <label className="field">
            <span className="field-head">
              {t('Atenuar')}
              <span className="num">{Math.round(dim * 100)}%</span>
            </span>
            <Slider
              min={0}
              max={60}
              step={5}
              value={Math.round(dim * 100)}
              aria-label={t('Atenuar la pantalla')}
              onChange={(e) => onDim(Number(e.target.value) / 100)}
            />
          </label>
        )}

        <div className="field">
          <span>{t('Escala')}</span>
          <Segmented
            label={t('Escala')}
            value={String(scale)}
            options={['0.85', '1', '1.15', '1.3'].map((value) => ({
              value,
              label: `${Math.round(Number(value) * 100)}%`,
            }))}
            onChange={(value) => onScale(Number(value))}
          />
        </div>

        <label className="field">
          <span>{t('Idioma')}</span>
          <select
            defaultValue={currentLang()}
            onChange={(e) => {
              setLang(e.target.value as Lang)
              /* The dictionary is read at render time; the cheap honest way
                 to repaint everything is to reload. */
              window.location.reload()
            }}
          >
            <option value="es">Español</option>
            <option value="en">English</option>
          </select>
        </label>
      </section>

      {devices && (
        <section className="settings-group" aria-label={t('Dispositivos')}>
          <ul className="list" data-inset="true">
            <li>
              <button type="button" className="list-row" onClick={onDevices}>
                <Icon name="devices" />
                <span className="list-text">
                  <strong>{t('Dispositivos')}</strong>
                  <span>{t('Móviles y tabletas que llegan a la mesa, y cómo emparejar uno')}</span>
                </span>
                <Icon name="chevronRight" size={18} />
              </button>
            </li>
          </ul>
        </section>
      )}

      <AssistantSettings />

      <p className="hint about">
        {/* The daemon's name IS OrchidLights; repeating it read as a stutter. */}
        OrchidLights{about?.version ? ` · ${about.version}` : ''} · Apache-2.0 ·{' '}
        {t('motor QLC+ (fork)')}
      </p>
    </Sheet>
  )
}

/**
 * Whether a running card's fill is light enough to need dark words on it.
 *
 * The fill is the card's colour mixed three to one with the screen's own
 * text colour -- what `.widget.button[data-running="true"]` paints -- so the
 * same mix is done here, in the same space (sRGB, the space CSS color-mix
 * uses by default), and its luminance decides. Above 0.18, white text falls
 * under 4.5:1. A card with no colour of its own fills with the live green.
 */
export function litOnLight(tint: string | undefined): boolean {
  const base = /^#[0-9a-f]{6}$/i.test(tint ?? '') ? (tint as string) : '#38d9a9'
  const text = [0xeb, 0xed, 0xf1]
  const channel = (i: number) => {
    const c = Number.parseInt(base.slice(1 + i * 2, 3 + i * 2), 16)
    const mixed = (0.75 * c + 0.25 * (text[i] as number)) / 255
    return mixed <= 0.03928 ? mixed / 12.92 : ((mixed + 0.055) / 1.055) ** 2.4
  }
  const luminance = 0.2126 * channel(0) + 0.7152 * channel(1) + 0.0722 * channel(2)
  return luminance > 0.18
}
