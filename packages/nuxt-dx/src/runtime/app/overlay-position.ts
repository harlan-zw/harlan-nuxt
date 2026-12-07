export type OverlayEdge = 'top' | 'right' | 'bottom' | 'left'

export interface OverlayPosition {
  _tag: OverlayEdge
  offset: number
}

export interface Point {
  x: number
  y: number
}

export interface Size {
  width: number
  height: number
}

export interface Rect {
  left: number
  top: number
  right: number
  bottom: number
}

export const OVERLAY_MARGIN = 12
export const DOCK_CLEARANCE_GAP = 12
const SNAP_THRESHOLD = 2

export function clamp(value: number, minimum: number, maximum: number): number {
  return Math.min(Math.max(value, minimum), maximum)
}

function snapOffset(value: number): number {
  if (value < 5)
    return 0
  if (value > 95)
    return 100
  if (Math.abs(value - 50) < SNAP_THRESHOLD)
    return 50
  return value
}

export function overlayPositionFromPoint(point: Point, viewport: Size): OverlayPosition {
  const centerX = viewport.width / 2
  const centerY = viewport.height / 2
  const angle = Math.atan2(point.y - centerY, point.x - centerX)
  const horizontalMargin = 70
  const topLeft = Math.atan2(-centerY + horizontalMargin, -centerX)
  const topRight = Math.atan2(-centerY + horizontalMargin, viewport.width - centerX)
  const bottomLeft = Math.atan2(viewport.height - horizontalMargin - centerY, -centerX)
  const bottomRight = Math.atan2(viewport.height - horizontalMargin - centerY, viewport.width - centerX)
  const edge: OverlayEdge = angle >= topLeft && angle <= topRight
    ? 'top'
    : angle >= topRight && angle <= bottomRight
      ? 'right'
      : angle >= bottomRight && angle <= bottomLeft
        ? 'bottom'
        : 'left'
  const axisValue = edge === 'top' || edge === 'bottom'
    ? point.x / viewport.width
    : point.y / viewport.height

  return {
    _tag: edge,
    offset: snapOffset(clamp(axisValue * 100, 0, 100)),
  }
}

export function defaultOverlayPosition(position: 'bottom-left' | 'bottom-right'): OverlayPosition {
  return {
    _tag: 'bottom',
    offset: position === 'bottom-left'
      ? 0
      : 100,
  }
}

export function parseOverlayPosition(raw: string): OverlayPosition {
  const value: unknown = JSON.parse(raw)
  if (
    typeof value === 'object'
    && value !== null
    && '_tag' in value
    && ['top', 'right', 'bottom', 'left'].includes(String(value._tag))
    && 'offset' in value
    && typeof value.offset === 'number'
    && Number.isFinite(value.offset)
  ) {
    return {
      _tag: value._tag as OverlayEdge,
      offset: clamp(value.offset, 0, 100),
    }
  }
  throw new Error('Saved Nuxt DX overlay position is invalid.')
}

export function overlayAnchor(position: OverlayPosition, viewport: Size, trigger: Size): Point {
  const halfWidth = trigger.width / 2
  const halfHeight = trigger.height / 2
  const horizontal = clamp(position.offset / 100 * viewport.width, OVERLAY_MARGIN + halfWidth, viewport.width - OVERLAY_MARGIN - halfWidth)
  const vertical = clamp(position.offset / 100 * viewport.height, OVERLAY_MARGIN + halfHeight, viewport.height - OVERLAY_MARGIN - halfHeight)

  switch (position._tag) {
    case 'top':
      return { x: horizontal, y: OVERLAY_MARGIN + halfHeight }
    case 'right':
      return { x: viewport.width - OVERLAY_MARGIN - halfWidth, y: vertical }
    case 'bottom':
      return { x: horizontal, y: viewport.height - OVERLAY_MARGIN - halfHeight }
    case 'left':
      return { x: OVERLAY_MARGIN + halfWidth, y: vertical }
  }
}

function rectsOverlap(a: Rect, b: Rect, gap: number): boolean {
  return a.left < b.right + gap
    && a.right > b.left - gap
    && a.top < b.bottom + gap
    && a.bottom > b.top - gap
}

/**
 * Adjusts an overlay trigger anchor so it never covers another floating dev
 * dock (such as `@harlan-zw/nuxt-lab` or Nuxt's built-in error badge).
 */
export function avoidFloatingDocks(
  anchor: Point,
  trigger: Size,
  viewport: Size,
  obstacles: readonly Rect[],
  edge: OverlayEdge,
  gap: number = DOCK_CLEARANCE_GAP,
): Point {
  const validObstacles = obstacles.filter(rect => rect.right > rect.left && rect.bottom > rect.top)
  if (validObstacles.length === 0 || trigger.width <= 0 || trigger.height <= 0)
    return anchor

  const halfWidth = trigger.width / 2
  const halfHeight = trigger.height / 2
  const minY = OVERLAY_MARGIN + halfHeight
  const maxY = Math.max(minY, viewport.height - OVERLAY_MARGIN - halfHeight)
  let y = anchor.y

  // Prefer lifting upward when anchored at the bottom (or lower half of side edges)
  // and pushing downward when anchored at the top (or upper half of side edges).
  const pushDown = edge === 'top' || ((edge === 'left' || edge === 'right') && anchor.y < viewport.height / 2)

  for (let pass = 0; pass <= validObstacles.length; pass++) {
    const triggerRect: Rect = {
      left: anchor.x - halfWidth,
      right: anchor.x + halfWidth,
      top: y - halfHeight,
      bottom: y + halfHeight,
    }
    const colliding = validObstacles.filter(rect => rectsOverlap(triggerRect, rect, gap))
    if (colliding.length === 0)
      break

    const nextY = pushDown
      ? clamp(Math.max(...colliding.map(rect => rect.bottom)) + gap + halfHeight, minY, maxY)
      : clamp(Math.min(...colliding.map(rect => rect.top)) - gap - halfHeight, minY, maxY)

    if (Math.abs(nextY - y) < 0.5)
      break
    y = nextY
  }

  return { x: anchor.x, y }
}
