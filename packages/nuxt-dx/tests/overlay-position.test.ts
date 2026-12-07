import { describe, expect, it } from 'vitest'
import { avoidFloatingDocks, DOCK_CLEARANCE_GAP, overlayAnchor } from '../src/runtime/app/overlay-position'

describe('avoidFloatingDocks', () => {
  it('keeps the default anchor when a centered lab dock does not overlap bottom-right', () => {
    const viewport = { width: 1440, height: 800 }
    const trigger = { width: 40, height: 40 }
    const anchor = overlayAnchor({ _tag: 'bottom', offset: 100 }, viewport, trigger)
    const centeredLabDock = {
      left: 360,
      top: 734,
      right: 1080,
      bottom: 780,
    }

    const resolved = avoidFloatingDocks(anchor, trigger, viewport, [centeredLabDock], 'bottom')

    expect(resolved).toEqual(anchor)
  })

  it('lifts the overlay above an overlapping bottom dock on narrow viewports', () => {
    const viewport = { width: 390, height: 800 }
    const trigger = { width: 44, height: 44 }
    const anchor = overlayAnchor({ _tag: 'bottom', offset: 100 }, viewport, trigger)
    const mobileLabDock = {
      left: 16,
      top: 674,
      right: 374,
      bottom: 780,
    }

    const resolved = avoidFloatingDocks(anchor, trigger, viewport, [mobileLabDock], 'bottom')

    expect(resolved.x).toBe(anchor.x)
    expect(resolved.y + trigger.height / 2).toBeLessThanOrEqual(mobileLabDock.top - DOCK_CLEARANCE_GAP)
  })

  it('clears stacked obstacles such as Nuxt error badge and an expanded lab dock', () => {
    const viewport = { width: 1024, height: 800 }
    const trigger = { width: 120, height: 40 }
    const anchor = overlayAnchor({ _tag: 'bottom', offset: 100 }, viewport, trigger)
    const nuxtBadge = {
      left: 906,
      top: 752,
      right: 1008,
      bottom: 784,
    }
    const labDock = {
      left: 140,
      top: 700,
      right: 940,
      bottom: 746,
    }

    const resolved = avoidFloatingDocks(anchor, trigger, viewport, [nuxtBadge, labDock], 'bottom')

    expect(resolved.y + trigger.height / 2).toBeLessThanOrEqual(labDock.top - DOCK_CLEARANCE_GAP)
  })

  it('clears the hidden lab Show dock pill anchored at bottom-right', () => {
    const viewport = { width: 1280, height: 800 }
    const trigger = { width: 40, height: 40 }
    const anchor = overlayAnchor({ _tag: 'bottom', offset: 100 }, viewport, trigger)
    const hiddenLabPill = {
      left: 1152,
      top: 748,
      right: 1264,
      bottom: 784,
    }

    const resolved = avoidFloatingDocks(anchor, trigger, viewport, [hiddenLabPill], 'bottom')

    expect(resolved.y + trigger.height / 2).toBeLessThanOrEqual(hiddenLabPill.top - DOCK_CLEARANCE_GAP)
  })

  it('pushes downward when anchored to the top edge and colliding with a top dock', () => {
    const viewport = { width: 1280, height: 800 }
    const trigger = { width: 40, height: 40 }
    const anchor = overlayAnchor({ _tag: 'top', offset: 100 }, viewport, trigger)
    const topDock = {
      left: 1100,
      top: 12,
      right: 1268,
      bottom: 56,
    }

    const resolved = avoidFloatingDocks(anchor, trigger, viewport, [topDock], 'top')

    expect(resolved.y - trigger.height / 2).toBeGreaterThanOrEqual(topDock.bottom + DOCK_CLEARANCE_GAP)
  })

  it('ignores zero-sized obstacle rects', () => {
    const viewport = { width: 1280, height: 800 }
    const trigger = { width: 40, height: 40 }
    const anchor = overlayAnchor({ _tag: 'bottom', offset: 100 }, viewport, trigger)

    const resolved = avoidFloatingDocks(anchor, trigger, viewport, [
      { left: 0, top: 0, right: 0, bottom: 0 },
    ], 'bottom')

    expect(resolved).toEqual(anchor)
  })
})
