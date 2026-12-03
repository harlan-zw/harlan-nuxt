import { defineEventHandler, setResponseHeader, setResponseStatus } from 'h3'

export default defineEventHandler((event) => {
  setResponseStatus(event, 403)
  setResponseHeader(event, 'content-type', 'application/json; charset=utf-8')
  return { error: true, statusCode: 403, message: 'Admin access required' }
})
