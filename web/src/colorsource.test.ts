import { describe, expect, it } from 'vitest'
import { matchColorSourceFixtures, normalizeDmxAddress, parseColorSourceFile } from './colorsource'

/** Builds an uncompressed (method 0) ZIP buffer with a single file entry for testing `.lsf` archives. */
function makeStoredZip(entryName: string, content: string): ArrayBuffer {
  const enc = new TextEncoder()
  const nameBytes = enc.encode(entryName)
  const dataBytes = enc.encode(content)
  const buf = new Uint8Array(30 + nameBytes.length + dataBytes.length)
  const view = new DataView(buf.buffer)

  view.setUint32(0, 0x04034b50, true) // PK\x03\x04
  view.setUint16(4, 20, true) // version
  view.setUint16(6, 0, true) // flags
  view.setUint16(8, 0, true) // stored
  view.setUint32(18, dataBytes.length, true) // compressed size
  view.setUint32(22, dataBytes.length, true) // uncompressed size
  view.setUint16(26, nameBytes.length, true)
  view.setUint16(28, 0, true)
  buf.set(nameBytes, 30)
  buf.set(dataBytes, 30 + nameBytes.length)
  return buf.buffer
}

describe('normalizeDmxAddress', () => {
  it('keeps universe 1..N when address is within 1..512', () => {
    expect(normalizeDmxAddress(1, 1)).toEqual({ universe: 1, address: 1 })
    expect(normalizeDmxAddress(256, 2)).toEqual({ universe: 2, address: 256 })
  })

  it('normalizes linear >512 ColorSource addresses into universe + 1..512 channel', () => {
    expect(normalizeDmxAddress(512)).toEqual({ universe: 1, address: 512 })
    expect(normalizeDmxAddress(513)).toEqual({ universe: 2, address: 1 })
    expect(normalizeDmxAddress(1025)).toEqual({ universe: 3, address: 1 })
  })
})

describe('parseColorSourceFile', () => {
  it('parses a JSON ColorSource show export with multiple fixtures', async () => {
    const payload = JSON.stringify({
      patch: [
        {
          channel: 1,
          name: 'Front Wash L',
          manufacturer: 'ETC',
          model: 'ColorSource PAR',
          mode: '5 Channel',
          channels: 5,
          address: 1,
        },
        {
          channel: 2,
          name: 'Floor Dimmer',
          manufacturer: 'Generic',
          model: 'Dimmer',
          channels: 1,
          address: 520,
        },
      ],
    })
    const res = await parseColorSourceFile(new TextEncoder().encode(payload).buffer, 'show.json')
    expect(res.format).toBe('json')
    expect(res.fixtures).toHaveLength(2)
    expect(res.fixtures[0]).toMatchObject({
      name: 'Front Wash L',
      manufacturer: 'ETC',
      model: 'ColorSource PAR',
      mode: '5 Channel',
      channels: 5,
      universe: 1,
      address: 1,
    })
    expect(res.fixtures[1]).toMatchObject({
      universe: 2,
      address: 8,
      channels: 1,
    })
  })

  it('extracts patch data from ZIP-wrapped .lsf files', async () => {
    const showJson = JSON.stringify({
      show: {
        fixtures: [
          {
            label: 'Spot 1',
            make: 'Martin',
            fixtureType: 'MAC Aura',
            dmxMode: 'Standard',
            footprint: 14,
            universe: 2,
            dmxAddress: 101,
          },
        ],
      },
    })
    const res = await parseColorSourceFile(makeStoredZip('show.json', showJson), 'venue.lsf')
    expect(res.format).toBe('lsf-zip')
    expect(res.fixtures).toHaveLength(1)
    expect(res.fixtures[0]).toMatchObject({
      name: 'Spot 1',
      manufacturer: 'Martin',
      model: 'MAC Aura',
      mode: 'Standard',
      channels: 14,
      universe: 2,
      address: 101,
    })
  })

  it('extracts JSON embedded inside a binary-wrapped .lsf buffer', async () => {
    const prefix = new TextEncoder().encode('ETC_LSF_V3\x00\x01\x02\x03')
    const json = new TextEncoder().encode(
      '{"patch":[{"name":"LED Back","manufacturer":"Chauvet","model":"SlimPAR 64","channels":7,"address":200}]}',
    )
    const combined = new Uint8Array(prefix.length + json.length + 4)
    combined.set(prefix, 0)
    combined.set(json, prefix.length)

    const res = await parseColorSourceFile(combined.buffer, 'binary.lsf')
    expect(res.format).toBe('lsf-binary-json')
    expect(res.fixtures).toHaveLength(1)
    expect(res.fixtures[0]?.name).toBe('LED Back')
  })

  it('parses real ETC ColorSource showfile.json (play.patch.devices + personalities) cleanly', async () => {
    const showfile = JSON.stringify({
      play: {
        consoleModel: 'ColorSource 20',
        patch: {
          personalities: [
            {
              dcid: 'B58B04B9-FEF8-3B4E-8332-9FC7B6AB4D26',
              manufacturerName: 'Generic',
              modelName: 'LED - RGBW',
              modeName: '8 bit',
              maxOffset: 3,
            },
          ],
          devices: [
            {
              channel: 0,
              deviceId: 1,
              dmx: 1,
              footprint: 1,
              manufacturer: '',
              mode: '',
              model: 'Dimmer',
              personalityDcid: '00000000-0000-0000-0000-000000000000',
              text: '',
            },
            {
              channel: 12,
              deviceId: 13,
              dmx: 21,
              footprint: 4,
              manufacturer: '',
              mode: '',
              model: '',
              personalityDcid: 'B58B04B9-FEF8-3B4E-8332-9FC7B6AB4D26',
              text: 'Wash Front',
            },
          ],
        },
      },
    })

    const res = await parseColorSourceFile(makeStoredZip('showfile.json', showfile), 'real.lsf')
    expect(res.format).toBe('lsf-zip')
    expect(res.warnings).toEqual([])
    expect(res.fixtures).toHaveLength(2)
    expect(res.fixtures[0]).toMatchObject({
      name: 'Dimmer (Ch 1)',
      manufacturer: 'Generic',
      model: 'Dimmer',
      channels: 1,
      universe: 1,
      address: 1,
      channelNumber: 1,
    })
    expect(res.fixtures[1]).toMatchObject({
      name: 'Wash Front',
      manufacturer: 'Generic',
      model: 'LED - RGBW',
      mode: '8 bit',
      channels: 4,
      universe: 1,
      address: 21,
      channelNumber: 13,
    })
  })
})

describe('matchColorSourceFixtures', () => {
  it('matches known manufacturers/models and falls back to Generic with matching channel count', async () => {
    const fakeLib = {
      manufacturers: async () => ({ manufacturers: ['ETC', 'Generic'] }),
      models: async (mfg: string) => ({
        models: mfg === 'ETC' ? ['ColorSource PAR'] : ['Generic', 'Generic RGB'],
      }),
      modes: async (_mfg: string, model: string) => ({
        modes:
          model === 'ColorSource PAR'
            ? [{ name: '5-Channel', channels: 5 }]
            : [
                { name: '1 Channel', channels: 1 },
                { name: '4 Channel', channels: 4 },
              ],
      }),
    }

    const matched = await matchColorSourceFixtures(
      [
        {
          name: 'CS Par 1',
          manufacturer: 'ETC',
          model: 'ColorSource PAR',
          mode: '5 Channel',
          channels: 5,
          universe: 1,
          address: 1,
          rawAddress: 1,
        },
        {
          name: 'Unknown Bar',
          manufacturer: 'NoSuchBrand',
          model: 'Bar400',
          mode: '4ch',
          channels: 4,
          universe: 1,
          address: 10,
          rawAddress: 10,
        },
      ],
      fakeLib,
    )

    expect(matched[0]).toMatchObject({
      matchedManufacturer: 'ETC',
      matchedModel: 'ColorSource PAR',
      matchedMode: '5-Channel',
      matchedChannels: 5,
      fallback: false,
    })
    expect(matched[1]).toMatchObject({
      matchedManufacturer: 'Generic',
      matchedModel: 'Generic',
      matchedMode: '4 Channel',
      matchedChannels: 4,
      fallback: true,
    })
  })

  it('uses synthetic Generic N Channel dimmers when daemon library omits Generic model (real daemon behavior)', async () => {
    const realDaemonLib = {
      manufacturers: async () => ({ manufacturers: ['Generic', 'ETC'] }),
      models: async (mfg: string) => ({
        models: mfg === 'Generic' ? ['Generic RGBW', 'Generic RGB', 'Generic Smoke'] : [],
      }),
      modes: async (_mfg: string, model: string) => {
        if (model === 'Generic RGBW') return { modes: [{ name: 'RGBW', channels: 4 }] }
        if (model === 'Generic RGB') return { modes: [{ name: 'RGB', channels: 3 }] }
        throw new Error('404 Not Found')
      },
    }

    const matched = await matchColorSourceFixtures(
      [
        {
          name: 'Dimmer (Ch 1)',
          manufacturer: 'Generic',
          model: 'Dimmer',
          mode: '1 Channel',
          channels: 1,
          universe: 1,
          address: 1,
          rawAddress: 1,
        },
        {
          name: 'Dimmer (Ch 2)',
          manufacturer: 'Generic',
          model: 'Dimmer',
          mode: '1 Channel',
          channels: 1,
          universe: 1,
          address: 2,
          rawAddress: 2,
        },
        {
          name: 'Wash 1',
          manufacturer: 'Generic',
          model: 'LED - RGBW',
          mode: '8 bit',
          channels: 4,
          universe: 1,
          address: 21,
          rawAddress: 21,
        },
        {
          name: 'Unknown 2ch',
          manufacturer: 'Prolight',
          model: '150W COB CW/WW Par',
          mode: 'Ch02',
          channels: 2,
          universe: 1,
          address: 501,
          rawAddress: 501,
        },
        {
          name: 'Unknown 10ch',
          manufacturer: 'Expolite',
          model: 'TourLED 42cm',
          mode: 'Tour',
          channels: 10,
          universe: 1,
          address: 102,
          rawAddress: 102,
        },
      ],
      realDaemonLib,
    )

    expect(matched[0]).toMatchObject({
      matchedManufacturer: 'Generic',
      matchedModel: 'Generic',
      matchedMode: '1 Channel',
      matchedChannels: 1,
      fallback: false,
    })
    expect(matched[1]).toMatchObject({
      matchedManufacturer: 'Generic',
      matchedModel: 'Generic',
      matchedMode: '1 Channel',
      matchedChannels: 1,
      fallback: false,
    })
    expect(matched[2]).toMatchObject({
      matchedManufacturer: 'Generic',
      matchedModel: 'Generic RGBW',
      matchedMode: 'RGBW',
      matchedChannels: 4,
      fallback: false,
    })
    expect(matched[3]).toMatchObject({
      matchedManufacturer: 'Generic',
      matchedModel: 'Generic',
      matchedMode: '2 Channel',
      matchedChannels: 2,
      fallback: true,
    })
    expect(matched[4]).toMatchObject({
      matchedManufacturer: 'Generic',
      matchedModel: 'Generic',
      matchedMode: '10 Channel',
      matchedChannels: 10,
      fallback: true,
    })
  })
})
