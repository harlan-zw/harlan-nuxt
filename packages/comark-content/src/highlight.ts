import type { RangiOptions } from '@comark/plugin-rangi'

export type ContentHighlightOptions = Pick<RangiOptions, 'languages' | 'theme'>
export type ContentHighlight = boolean | ContentHighlightOptions
