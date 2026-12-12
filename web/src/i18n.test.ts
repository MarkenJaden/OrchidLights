import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { currentLang, setLang, t } from './i18n'

/** The node environment has no localStorage; a Map wearing the Storage
 *  interface stands in for it, one fresh instance per test. */
function memoryStorage(): Storage {
  const store = new Map<string, string>()
  return {
    get length() {
      return store.size
    },
    clear: () => store.clear(),
    getItem: (key) => store.get(key) ?? null,
    key: (index) => [...store.keys()][index] ?? null,
    removeItem: (key) => {
      store.delete(key)
    },
    setItem: (key, value) => {
      store.set(key, value)
    },
  }
}

beforeEach(() => {
  vi.stubGlobal('localStorage', memoryStorage())
})

afterEach(() => {
  vi.unstubAllGlobals()
})

describe('currentLang', () => {
  it('speaks English out of the box', () => {
    expect(currentLang()).toBe('en')
  })

  it('reads anything unexpected in storage as English', () => {
    localStorage.setItem('orchid.lang', 'de')
    expect(currentLang()).toBe('en')
    localStorage.setItem('orchid.lang', '')
    expect(currentLang()).toBe('en')
  })
})

describe('setLang', () => {
  it('persists the choice in storage, not in module state', () => {
    const thisBrowser = localStorage
    setLang('es')
    expect(currentLang()).toBe('es')

    vi.stubGlobal('localStorage', memoryStorage())
    expect(currentLang()).toBe('en')

    vi.stubGlobal('localStorage', thisBrowser)
    expect(currentLang()).toBe('es')
  })
})

describe('t', () => {
  it('translates the UI into English by default', () => {
    expect(t('Consola')).toBe('Console')
    expect(t('Deshacer')).toBe('Undo')
    expect(t('Guardar')).toBe('Save')
    expect(t('Parar todo')).toBe('Stop All')
    expect(t('Control externo')).toBe('MIDI / External Control')
  })

  it('leaves the Spanish text alone when Spanish is chosen', () => {
    setLang('es')
    expect(t('Consola')).toBe('Consola')
    expect(t('Deshacer')).toBe('Deshacer')
  })

  it('falls back to the source string for an untranslated string, never a key', () => {
    expect(t('Cortina de humo trasera')).toBe('Cortina de humo trasera')
  })

  it('returns to English when switched back from Spanish', () => {
    setLang('es')
    setLang('en')
    expect(t('Consola')).toBe('Console')
  })
})
