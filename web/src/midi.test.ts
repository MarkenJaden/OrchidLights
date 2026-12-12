import { describe, expect, it } from 'vitest'
import {
  LAUNCHPAD_MK1_COLORS,
  LAUNCHPAD_RGB_COLORS,
  isMidiMappable,
  midiBadgeText,
  nearestLaunchpadColor,
  suggestProfileForLine,
} from './midi'

describe('Launchpad LED color matching', () => {
  it('picks red/green/blue RGB velocities for primary colors', () => {
    expect(nearestLaunchpadColor('#ff0000', 'rgb')).toBe(5)
    expect(nearestLaunchpadColor('#00ff00', 'rgb')).toBe(21)
    expect(nearestLaunchpadColor('#0000ff', 'rgb')).toBe(45)
    expect(nearestLaunchpadColor('#ffffff', 'rgb')).toBe(3)
    expect(nearestLaunchpadColor('#ff00ff', 'rgb')).toBe(53)
  })

  it('picks MK1 velocities when targeting classic Launchpad Mini MK1', () => {
    expect(nearestLaunchpadColor('#ff0000', 'mk1')).toBe(15)
    expect(nearestLaunchpadColor('#00ff00', 'mk1')).toBe(60)
    expect(nearestLaunchpadColor('#ff8800', 'mk1')).toBe(63)
  })

  it('exposes valid MIDI velocities 0..127 in both palettes', () => {
    for (const c of [...LAUNCHPAD_RGB_COLORS, ...LAUNCHPAD_MK1_COLORS]) {
      expect(c.velocity).toBeGreaterThanOrEqual(0)
      expect(c.velocity).toBeLessThanOrEqual(127)
    }
  })
})

describe('MIDI device and badge helpers', () => {
  it('detects Behringer BCF2000 and Novation Launchpad Mini MK3 profiles', () => {
    const profiles = ['Behringer BCF2000', 'Novation Launchpad Mini MK3', 'Novation Launchpad MK2']
    expect(suggestProfileForLine('BCF2000 Port 1', profiles)).toBe('Behringer BCF2000')
    expect(suggestProfileForLine('LPMiniMK3 MIDI', profiles)).toBe('Novation Launchpad Mini MK3')
    expect(suggestProfileForLine('Unknown Controller', profiles)).toBe('')
    expect(suggestProfileForLine('Launchpad Mini MK3 MIDI', profiles)).toBe(
      'Novation Launchpad Mini MK3',
    )
  })

  it('formats widget MIDI overlay badges accurately', () => {
    const geo = { x: 0, y: 0, width: 100, height: 60 }
    expect(
      midiBadgeText({
        type: 'button',
        id: 1,
        geometry: geo,
        input: { universe: 2, channel: 64 },
      }),
    ).toBe('U2:Ch64')
    expect(
      midiBadgeText({
        type: 'speeddial',
        id: 2,
        geometry: geo,
        speedInputs: [{ control: 'tap', universe: 1, channel: 19 }],
      }),
    ).toBe('Tap U1:Ch19')
    expect(isMidiMappable({ type: 'label', id: 3, geometry: geo })).toBe(false)
    expect(isMidiMappable({ type: 'slider', id: 4, geometry: geo })).toBe(true)
  })
})
