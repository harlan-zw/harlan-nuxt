import { beforeEach, describe, expect, it, vi } from 'vitest'

const addWideEventFields = vi.fn()
const getActiveWideEventRequestId = vi.fn()

vi.mock('@harlan-zw/nuxt-wide-events/server', () => ({ addWideEventFields, getActiveWideEventRequestId }))
vi.mock('#nuxt-cloudflare/nitro', () => ({
  defineNitroPlugin: (plugin: unknown) => plugin,
}))

const { recordCloudflareWideEventFields } = await import('../src/runtime/server/plugins/wide-events')

function cloudflareEvent() {
  return {
    context: {},
    req: {
      cf: { colo: 'SYD', country: 'AU', httpProtocol: 'HTTP/2' },
    },
  }
}

describe('recordCloudflareWideEventFields', () => {
  beforeEach(() => {
    addWideEventFields.mockReset()
    getActiveWideEventRequestId.mockReset()
  })

  it('skips a request without an open Wide Event', () => {
    getActiveWideEventRequestId.mockReturnValue(undefined)
    recordCloudflareWideEventFields(cloudflareEvent() as never)
    expect(addWideEventFields).not.toHaveBeenCalled()
  })

  it('records Cloudflare fields on a request with an open Wide Event', () => {
    getActiveWideEventRequestId.mockReturnValue('req-1')
    recordCloudflareWideEventFields(cloudflareEvent() as never)
    expect(addWideEventFields).toHaveBeenCalledWith(expect.anything(), expect.objectContaining({ 'cf.colo': 'SYD' }))
  })
})
