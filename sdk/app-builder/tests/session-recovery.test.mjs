import assert from "node:assert/strict"
import { test } from "node:test"

import { requestSessionWithRestartRecovery } from "../src/lib/app-builder/session-recovery.ts"

class SessionRequestError extends Error {
  constructor(message, code) {
    super(message)
    this.code = code
  }
}

// Simulates the server after a restart: the in memory session map is empty, so any
// request that carries the stale id gets 404 unknown_session, and a request with no
// id creates a fresh session.
function restartedServer() {
  const calls = []
  const request = async (sessionId) => {
    calls.push(sessionId)
    if (sessionId) {
      throw new SessionRequestError(
        "Unknown app builder session. Create a new session first.",
        "unknown_session"
      )
    }
    return { id: "fresh-session" }
  }
  return { calls, request }
}

const isUnknownSession = (error) =>
  error instanceof SessionRequestError && error.code === "unknown_session"

test("restore after a server restart creates a fresh session instead of staying on unknown_session", async () => {
  const server = restartedServer()
  const session = await requestSessionWithRestartRecovery(
    server.request,
    "stale-session-id",
    isUnknownSession
  )
  assert.equal(session.id, "fresh-session")
  assert.deepEqual(server.calls, ["stale-session-id", undefined])
})

test("a live session id is restored without creating a new session", async () => {
  const calls = []
  const session = await requestSessionWithRestartRecovery(
    async (sessionId) => {
      calls.push(sessionId)
      return { id: sessionId ?? "fresh-session" }
    },
    "live-session-id",
    isUnknownSession
  )
  assert.equal(session.id, "live-session-id")
  assert.deepEqual(calls, ["live-session-id"])
})

test("other errors are not retried", async () => {
  const calls = []
  await assert.rejects(
    requestSessionWithRestartRecovery(
      async (sessionId) => {
        calls.push(sessionId)
        throw new SessionRequestError("A Cursor API key is required.", "missing_api_key")
      },
      "stale-session-id",
      isUnknownSession
    ),
    /required/
  )
  assert.deepEqual(calls, ["stale-session-id"])
})

test("a fresh session request that fails with unknown_session is not retried again", async () => {
  const calls = []
  await assert.rejects(
    requestSessionWithRestartRecovery(
      async (sessionId) => {
        calls.push(sessionId)
        throw new SessionRequestError("Unknown app builder session.", "unknown_session")
      },
      undefined,
      isUnknownSession
    ),
    /Unknown app builder session/
  )
  assert.deepEqual(calls, [undefined])
})
