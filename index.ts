/**
 * opencode-keyring — resolves `{keyring:...}` placeholders in provider settings by rewriting
 * header values on every outgoing provider request (`session.hook("http.request")` and
 * `session.hook("experimental.ws.handshake")`). opencode v2 removed the `config` hook, so header
 * rewriting is the one seam where an unresolved config value would reach the network — the hooks
 * are tripwires: an unresolved placeholder fails the request loudly instead of authenticating
 * with literal token text. Bodies and URLs are never scanned or rewritten.
 *
 */

const KEYRING_PATTERN = /\{keyring:([^{}]+)\}/g
const KEYRING_MARKER = "{keyring:"

/**
 * Namespace gate: every lookup appends this attribute pair. Marking is a hard requirement of
 * using this plugin, not a default with an opt-out — entries not stored with the pair are
 * unreachable from opencode config, by design. The pair is a fixed convention, deliberately not
 * config-controlled: plugin options come from the same config files this gate defends against,
 * so a configurable marker could ungate itself. The attribute name is the plugin itself and the
 * value states the grant, which keeps unrelated tools that happen to use either word alone from
 * matching. A same-named attribute pair in the placeholder is stripped first, since libsecret
 * ANDs repeated attribute names and a conflicting value would otherwise match nothing.
 */
const REQUIRED_PAIR = ["opencode-keyring", "allowed"]

function lookupArgs(attributes: string): string[] {
  const args = attributes.trim().split(/\s+/)
  const filtered: string[] = []
  for (let i = 0; i < args.length; i += 2) {
    if (args[i] === REQUIRED_PAIR[0]) continue // drop a same-named pair; the namespace replaces it
    filtered.push(args[i], args[i + 1] ?? "")
  }
  return [...filtered, ...REQUIRED_PAIR]
}

/** Bounded, non-blocking keyring lookup. Runs concurrently (opencode stays responsive while a
 *  locked keyring waits for an unlock), killed after the timeout, output capped. */
const LOOKUP_TIMEOUT_MS = 120_000
const LOOKUP_MAX_BUFFER = 1024 * 1024

async function lookup(attributes: string): Promise<string> {
  const proc = Bun.spawn(["secret-tool", "lookup", ...lookupArgs(attributes)], {
    stdout: "pipe",
    stderr: "pipe",
    timeout: LOOKUP_TIMEOUT_MS,
    maxBuffer: LOOKUP_MAX_BUFFER,
  })
  const [stdout, stderr] = await Promise.all([
    new Response(proc.stdout).text(),
    new Response(proc.stderr).text(),
  ])
  const code = await proc.exited
  if (code !== 0) {
    const detail = proc.signalCode
      ? `killed by ${proc.signalCode} (timed out after ${LOOKUP_TIMEOUT_MS / 1000}s?)`
      : `${stderr.split("\n")[0].trim()}`
    throw new Error(`keyring lookup failed (exit ${code}${detail ? `, ${detail}` : ""}): {keyring:${attributes}}`)
  }
  const secret = stdout.trim()
  if (!secret) throw new Error(`keyring lookup returned no value: {keyring:${attributes}}`)
  return secret
}

/** Resolves one placeholder body; repeat lookups hit the per-process cache. */
const cache = new Map<string, Promise<string>>()

function resolvePlaceholder(placeholder: string): Promise<string> {
  let pending = cache.get(placeholder)
  if (!pending) {
    pending = Promise.resolve().then(() => lookup(placeholder))
    cache.set(placeholder, pending)
    pending.catch(() => cache.delete(placeholder))
  }
  return pending
}

/** Rewrites every `{keyring:...}` occurrence in one text value; returns the input unchanged when none match. */
async function resolveText(text: string): Promise<string> {
  if (!text.includes(KEYRING_MARKER)) return text
  const matches = Array.from(text.matchAll(KEYRING_PATTERN))
  const values = await Promise.all(matches.map((match) => resolvePlaceholder(match[1])))
  let out = ""
  let cursor = 0
  matches.forEach((match, index) => {
    out += text.slice(cursor, match.index) + values[index]
    cursor = match.index! + match[0].length
  })
  return out + text.slice(cursor)
}

/** Rewrites header values carrying a placeholder. Header values are the only request surface
 *  this plugin touches: bodies carry conversation content and are never read or rewritten, and
 *  URLs are never rewritten (opencode logs them). Mutating headers in place keeps opencode's
 *  zero-copy path — the original body is sent untouched. */
async function rewriteRequest(event: { request: Request }): Promise<void> {
  const request = event.request
  for (const [name, value] of Array.from(request.headers)) {
    if (!value.includes(KEYRING_MARKER)) continue
    request.headers.set(name, await resolveText(value))
  }
}

export default {
  id: "opencode-keyring",
  async setup(ctx: {
    session?: {
      hook: (
        name: "http.request" | "experimental.ws.handshake",
        callback: (event: { request?: Request; url?: string; headers?: Record<string, string> }) => Promise<void>,
      ) => Promise<unknown>
    }
  }) {
    // Feature-detect the host: the full v2 host (2.x) exposes session hooks; the catalog-era
    // host (v1.18.29–1.19.x) does not — the plugin loads and does nothing there.
    if (typeof ctx.session?.hook !== "function") return

    await ctx.session.hook("http.request", async (event) => {
      // Headers are config-provenance (auth-rendered `Authorization` plus configured header
      // overlays); the body is conversation-provenance and is never scanned or rewritten.
      await rewriteRequest(event as { request: Request })
    })

    // WebSocket transports bypass the HTTP hook; the handshake carries the same headers.
    await ctx.session.hook("experimental.ws.handshake", async (event) => {
      for (const [name, value] of Object.entries(event.headers ?? {})) {
        if (value?.includes(KEYRING_MARKER)) event.headers![name] = await resolveText(value)
      }
    })
  },
}
