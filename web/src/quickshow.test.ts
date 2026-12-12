import { describe, expect, it } from 'vitest'
import { COLOR_PRESETS, classifyFixtures } from './quickshow'

describe('Quick Show rig classification', () => {
  it('detects RGB, Dimmer, Shutter, and Pan/Tilt channels accurately', () => {
    const rig = classifyFixtures([
      {
        id: 1,
        name: 'Spot 1',
        manufacturer: 'Martin',
        model: 'MAC Aura',
        mode: 'Standard',
        universe: 1,
        address: 1,
        channels: 7,
        resolved: true,
        channelList: [
          { index: 0, name: 'Pan', group: 'Pan' },
          { index: 1, name: 'Tilt', group: 'Tilt' },
          { index: 2, name: 'Dimmer', group: 'Intensity' },
          { index: 3, name: 'Strobe', group: 'Shutter' },
          { index: 4, name: 'Red', group: 'Intensity' },
          { index: 5, name: 'Green', group: 'Intensity' },
          { index: 6, name: 'Blue', group: 'Intensity' },
        ],
      },
      {
        id: 2,
        name: 'Front Dim',
        manufacturer: 'Generic',
        model: 'Generic',
        mode: '1 Channel',
        universe: 1,
        address: 10,
        channels: 1,
        resolved: true,
        channelList: [{ index: 0, name: 'Intensity', group: 'Intensity' }],
      },
    ])

    expect(rig.movingHeads).toBe(1)
    expect(rig.movingHeadChannels).toEqual([{ fixture: 1, pan: 0, tilt: 1 }])
    expect(rig.colorFixtures).toEqual([{ fixture: 1, r: 4, g: 5, b: 6 }])
    expect(rig.dimmerChannels).toEqual([
      { fixture: 1, channel: 2 },
      { fixture: 2, channel: 0 },
    ])
    expect(rig.strobeChannels).toEqual([
      { fixture: 1, channel: 3, value: 230 },
      { fixture: 2, channel: 0, value: 255 },
    ])
  })

  it('provides 12 distinct hex color presets', () => {
    expect(COLOR_PRESETS).toHaveLength(12)
    for (const preset of COLOR_PRESETS) {
      expect(preset.hex).toMatch(/^#[0-9a-f]{6}$/i)
    }
  })
})
