import { defineJob } from '#cf-jobs/server'

interface LifecycleInput { userId: string, teamId?: string }
type LifecyclePayload = Required<LifecycleInput>

/** The two parts of a zod object that the module reads: `safeParse` and the Standard Schema types. */
const input = {
  'safeParse': (value: unknown): { success: true, data: LifecyclePayload } | { success: false, error: Error } => {
    const { userId, teamId = '' } = value as LifecycleInput
    return typeof userId === 'string'
      ? {
          success: true,
          data: { userId, teamId },
        }
      : {
          success: false,
          error: new Error('userId is required'),
        }
  },
  '~standard': {} as { types?: { input: LifecycleInput, output: LifecyclePayload } },
}

export default defineJob({
  name: 'user/lifecycle',
  queue: 'analytics',
  unique: true,
  uniqueId: payload => payload.userId,
  input,
  async handle(payload) {
    const teamId: string = payload.teamId
    void teamId
  },
})
