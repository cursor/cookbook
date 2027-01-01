/**
 * Sessions live in an in memory map on the server, so a server restart (for
 * example restarting `pnpm dev`) drops them while the page still holds the old
 * session id in localStorage. Restoring that id then fails with
 * `unknown_session`. Treat that as a cache miss and create a fresh session
 * instead of leaving the conversation stuck on the stale id.
 */
export async function requestSessionWithRestartRecovery<T>(
  request: (sessionId?: string) => Promise<T>,
  sessionId: string | undefined,
  isUnknownSessionError: (error: unknown) => boolean
): Promise<T> {
  try {
    return await request(sessionId)
  } catch (error) {
    if (!sessionId || !isUnknownSessionError(error)) {
      throw error
    }

    return request(undefined)
  }
}
