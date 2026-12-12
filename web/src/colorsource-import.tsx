import { useState } from 'react'
import { type FixtureState, api } from './api'
import {
  type MatchedColorSourceFixture,
  matchColorSourceFixtures,
  parseColorSourceFile,
} from './colorsource'
import { t } from './i18n'
import { Sheet } from './ui'

export function ColorSourceImportModal({
  onImported,
  onClose,
}: {
  onImported: () => void
  onClose: () => void
}) {
  const [fileName, setFileName] = useState('')
  const [rows, setRows] = useState<MatchedColorSourceFixture[]>([])
  const [selected, setSelected] = useState<Set<number>>(new Set())
  const [existing, setExisting] = useState<FixtureState[]>([])
  const [replaceExisting, setReplaceExisting] = useState(false)
  const [warnings, setWarnings] = useState<string[]>([])
  const [loading, setLoading] = useState(false)
  const [importing, setImporting] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const [summary, setSummary] = useState<string | null>(null)

  const handleFile = async (file: File | undefined) => {
    if (!file) return
    setLoading(true)
    setError(null)
    setSummary(null)
    setFileName(file.name)
    try {
      const [buffer, currentFixtures] = await Promise.all([
        file.arrayBuffer(),
        api.fixtures().catch(() => [] as FixtureState[]),
      ])
      setExisting(currentFixtures)
      const parsed = await parseColorSourceFile(buffer, file.name)
      setWarnings(parsed.warnings)
      if (parsed.fixtures.length === 0) {
        setRows([])
        setSelected(new Set())
        return
      }
      const matched = await matchColorSourceFixtures(parsed.fixtures, api)
      setRows(matched)
      setSelected(new Set(matched.map((_, index) => index)))
    } catch (e: unknown) {
      setError(e instanceof Error ? e.message : String(e))
    } finally {
      setLoading(false)
    }
  }

  const updateRow = (index: number, patch: Partial<MatchedColorSourceFixture>) => {
    setRows((current) => current.map((row, i) => (i === index ? { ...row, ...patch } : row)))
  }

  const hasConflict = (row: MatchedColorSourceFixture, index: number): boolean => {
    const start = row.address
    const end = row.address + row.matchedChannels - 1
    if (start < 1 || end > 512) return true
    if (
      !replaceExisting &&
      existing.some(
        (fx) =>
          fx.universe === row.universe &&
          !(end < fx.address || start > fx.address + fx.channels - 1),
      )
    ) {
      return true
    }
    for (let i = 0; i < rows.length; i++) {
      if (i === index || !selected.has(i)) continue
      const other = rows[i]
      if (!other || other.universe !== row.universe) continue
      const oStart = other.address
      const oEnd = other.address + other.matchedChannels - 1
      if (!(end < oStart || start > oEnd)) return true
    }
    return false
  }

  const doImport = async () => {
    const chosen = rows.filter((_, i) => selected.has(i))
    if (chosen.length === 0) return

    setImporting(true)
    setError(null)
    try {
      const currentUniverses = await api.universes()
      let maxUniverseId = currentUniverses.reduce((max, u) => Math.max(max, u.id), 0)
      const neededMaxUniverse = chosen.reduce((max, row) => Math.max(max, row.universe), 1)

      await api.undoBatch('Import ColorSource patch')
      try {
        if (replaceExisting && existing.length > 0) {
          for (const fx of existing) {
            await api.removeFixture(fx.id)
          }
        }
        while (maxUniverseId < neededMaxUniverse) {
          const added = await api.addUniverse(`Universe ${maxUniverseId + 1}`)
          maxUniverseId = Math.max(maxUniverseId + 1, added.id)
        }

        let createdCount = 0
        for (const row of chosen) {
          await api.addFixtures({
            name: row.name,
            manufacturer: row.matchedManufacturer,
            model: row.matchedModel,
            mode: row.matchedMode,
            universe: row.universe,
            address: row.address,
            quantity: 1,
          })
          createdCount++
        }
        setSummary(
          `${t('Imported')} ${createdCount} ${createdCount === 1 ? t('fixture') : t('fixtures')} ${t('from')} ${fileName}.`,
        )
        onImported()
      } finally {
        await api.undoBatchEnd()
      }
    } catch (e: unknown) {
      setError(e instanceof Error ? e.message : String(e))
    } finally {
      setExisting(await api.fixtures().catch(() => existing))
      setImporting(false)
    }
  }

  return (
    <Sheet label={t('Import ColorSource (.lsf)')} size="l" onClose={onClose}>
      <header className="sheet-head">
        <h2>{t('Import ColorSource (.lsf / .json)')}</h2>
        <button type="button" onClick={onClose}>
          {t('Cerrar')}
        </button>
      </header>

      <p className="hint">
        {t(
          'Reads fixtures and DMX patch addresses from an ETC ColorSource .lsf show file, JSON export, or CSV patch sheet. Unmatched personalities fall back to Generic fixtures of the same channel footprint.',
        )}
      </p>

      <label className="field">
        <span>{t('ColorSource file')}</span>
        <input
          type="file"
          accept=".lsf,.json,.csv,.tsv"
          onChange={(e) => void handleFile(e.target.files?.[0])}
        />
      </label>

      {loading && <p className="hint">{t('Parsing ColorSource patch and matching library…')}</p>}
      {error && (
        <p className="editor-error" role="alert">
          {error}
        </p>
      )}
      {warnings.map((w) => (
        <p className="hint" key={w}>
          {w}
        </p>
      ))}
      {summary && <output className="notice">{summary}</output>}

      {rows.length > 0 && existing.length > 0 && (
        <label className="dump-check">
          <input
            type="checkbox"
            checked={replaceExisting}
            onChange={(e) => setReplaceExisting(e.target.checked)}
          />
          <span>{`${t('Replace existing fixtures in project')} (${existing.length})`}</span>
        </label>
      )}

      {rows.length > 0 && (
        <div className="colorsource-table-wrap">
          <table className="summary-table">
            <thead>
              <tr>
                <th>
                  <input
                    type="checkbox"
                    aria-label={t('Select all')}
                    checked={selected.size === rows.length}
                    onChange={(e) =>
                      setSelected(e.target.checked ? new Set(rows.map((_, i) => i)) : new Set())
                    }
                  />
                </th>
                <th>{t('Nombre')}</th>
                <th>{t('Universo')}</th>
                <th>{t('Dirección')}</th>
                <th>{t('Profile Match')}</th>
                <th>{t('Canales')}</th>
              </tr>
            </thead>
            <tbody>
              {rows.map((row, index) => {
                const conflict = selected.has(index) && hasConflict(row, index)
                return (
                  <tr key={`${row.rawAddress}-${row.name}-${index}`} data-conflict={conflict}>
                    <td>
                      <input
                        type="checkbox"
                        aria-label={`Import ${row.name}`}
                        checked={selected.has(index)}
                        onChange={(e) =>
                          setSelected((cur) => {
                            const next = new Set(cur)
                            if (e.target.checked) next.add(index)
                            else next.delete(index)
                            return next
                          })
                        }
                      />
                    </td>
                    <td>
                      <input
                        value={row.name}
                        aria-label={`Name ${index + 1}`}
                        onChange={(e) => updateRow(index, { name: e.target.value })}
                      />
                    </td>
                    <td>
                      <input
                        type="number"
                        min={1}
                        max={64}
                        value={row.universe}
                        aria-label={`Universe ${index + 1}`}
                        onChange={(e) =>
                          updateRow(index, { universe: Math.max(1, Number(e.target.value) || 1) })
                        }
                      />
                    </td>
                    <td>
                      <input
                        type="number"
                        min={1}
                        max={512}
                        value={row.address}
                        aria-label={`Address ${index + 1}`}
                        onChange={(e) =>
                          updateRow(index, {
                            address: Math.min(512, Math.max(1, Number(e.target.value) || 1)),
                          })
                        }
                      />
                    </td>
                    <td>
                      <span>
                        {row.matchedManufacturer} · {row.matchedModel} ({row.matchedMode})
                      </span>
                      {row.fallback && <small className="hint"> · {t('Generic fallback')}</small>}
                      {conflict && <small className="editor-error"> · {t('Overlap!')}</small>}
                    </td>
                    <td className="num">{row.matchedChannels} ch</td>
                  </tr>
                )
              })}
            </tbody>
          </table>
        </div>
      )}

      <div className="sheet-actions">
        <button type="button" onClick={onClose}>
          {t('Cancelar')}
        </button>
        <button
          type="button"
          className="primary"
          disabled={selected.size === 0 || importing || loading}
          onClick={() => void doImport()}
        >
          {importing ? t('Importing…') : `${t('Import Patch')} (${selected.size})`}
        </button>
      </div>
    </Sheet>
  )
}
