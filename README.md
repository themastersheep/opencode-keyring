# opencode-keyring

An [opencode](https://opencode.ai) plugin that resolves `{keyring:attribute value ...}` placeholders
in provider settings from the freedesktop secret service (GNOME keyring) via `secret-tool`.

`{keyring:...}` is **not** native opencode syntax. The built-in substitutions are `{env:VAR}` and
`{file:path}`; this plugin adds a third convention that keeps secrets out of environment variables
(where they are visible to every process via `/proc/<pid>/environ`) and out of files entirely.

The supported generation is **opencode v2** (`>= 2.4.5`, verified on 2.5.0): there the plugin
resolves by rewriting header values on every outgoing provider request. opencode v1 is not
supported: releases `1.18.29`–`1.19.x` load the plugin but expose no working seam for config-fed
provider settings, and older releases require a classic function export this package does not
ship.

## Usage

```jsonc
{
  "plugins": ["github:themastersheep/opencode-keyring"],
  "providers": {
    "example": {
      "settings": {
        "apiKey": "{keyring:key1 value1}",
        // any attribute/value pairs secret-tool accepts:
        // "apiKey": "{keyring:service acme account someuser}"
      }
    }
  }
}
```

The placeholder works in provider `settings` and `headers`, including per-model settings and
header overlays. See [How it works](#how-it-works) for what is resolvable in v2 — and what
is not (body overlays, `baseURL`).

Install it like any other opencode plugin:

```bash
opencode plugin add github:themastersheep/opencode-keyring
```

## Namespace

Marking entries is a **hard requirement** of this plugin — there is no opt-out. Every lookup
appends the attribute pair `opencode-keyring allowed`, a fixed convention the plugin owns and
deliberately does not make config-controllable (plugin options come from the same config files
the gate defends against, so a configurable marker could ungate itself). An entry is reachable
from opencode only if it was stored with the pair:

```bash
printf '<secret>' | secret-tool store --label='opencode: aiproxy' opencode-keyring allowed token aiproxy
```

Entries without it — the rest of your keyring — are unreachable from any opencode config. A
lookup for an unmarked entry fails with the keyring error instead of resolving.

How an entry gets marked is your decision:

- **Dedicated copy**: store a parallel item with the same secret plus the marker. The original
  entry keeps working for its other consumers untouched. Cost: rotating the secret means
  updating both items (or pointing the other consumer at the marked one).
- **Augment in place**: there is no modify-attributes operation in `secret-tool` — storing the
  combined attribute set creates a second item, and `secret-tool clear` matches by attribute
  subset, so clearing the "old" attributes removes **both** items. To end with exactly one
  combined item:

  ```sh
  S=$(secret-tool lookup token aiproxy)                       # read the current value
  secret-tool clear token aiproxy                             # removes the only matching item
  printf %s "$S" | secret-tool store opencode-keyring allowed token aiproxy # one item, original attrs + marker
  ```

  Other apps that look the entry up without the marker keep working: libsecret matches
  attribute subsets, so `{opencode-keyring: allowed, token: aiproxy}` still answers
  `lookup token aiproxy`.

- The marker is a gate, not an ACL: `secret-tool lookup opencode-keyring allowed` alone matches
  any marked entry, so a config that knows only the marker can reach every entry you marked.
  Mark with intent.
- The gate fences off **opencode config**; it is not a boundary against other processes running
  as your user, which can call `secret-tool` directly against any entry.

## How it works

`{keyring:...}` is a **config-file token**, not a wire-format token. Under correct operation no
header ever contains it — the same holds for `{env:VAR}` and `{file:path}`, which opencode
resolves while loading config.

opencode v2 removed the `config` hook, and config-installed plugins cannot substitute at the
config layer: plugin `provider`/`model` transforms replay before opencode's own config provider
overlay runs, so the config values this plugin needs to rewrite do not exist yet when its
transforms see the registry. The plugin instead **defends the one exit point** where an
unresolved config value would reach the network — header values, on both request routes:

- `session.hook("http.request", ...)` — wraps every HTTP request (built-in native provider
  packages and AI SDK packages alike): the auth header (`Authorization`, rendered from
  `settings.apiKey`) and any configured headers (config `headers` overlays).
- `session.hook("experimental.ws.handshake", ...)` — the same for WebSocket handshake headers.

**Header values are the only request surface this plugin touches.** The request **body is never
read or rewritten**: it carries conversation content, so a `{keyring:...}` string in a message,
file or tool output must never trigger a lookup — and under this design it structurally can't.
Request **URLs are never rewritten either**: opencode logs request URLs, so materializing a
secret into one would put it in the log — keep secrets in `apiKey`/`headers`, never in
`baseURL`.

The substitution is therefore a request-time defense rather than config substitution. Seeing
`{keyring:...}` anywhere in an error or log means an unresolved config value reached a scanned
surface — a config problem, not a keyring problem. Placeholders in a config `body` overlay or in
`settings.baseURL` are not resolvable: bodies carry conversation text (rewriting them would
reintroduce a conversation-text hazard) and URLs are logged by opencode. They pass through
literally and fail at the provider. Prefer `headers` or `apiKey` for secrets.

- Each distinct placeholder triggers exactly one `secret-tool lookup` per process — config
  lifetime is the cache, mirroring opencode's own `{env:}`/`{file:}` handling. A failed lookup is
  not cached. Rotating a keyring entry requires restarting opencode.
- The placeholder body is split on whitespace and passed verbatim to `secret-tool lookup`;
  `secret-tool` itself validates that attributes/values come in pairs.
- The lookup is bounded and non-blocking: it runs concurrently, is killed after 120 seconds, and
  its output is capped at 1 MB — a locked keyring fails the request instead of hanging opencode
  (which stays responsive while you complete the unlock). Once unlocked, the next request
  succeeds without a restart.
- The secret exists only in the keyring and in opencode process memory. It is never written to
  disk or to the process environment.

## What this does and does not do

This plugin moves where secrets live and how they travel. It is worth being precise about which
risks that addresses — and which it cannot.

**It does:**

- Keep the secret out of every plaintext store outside the keyring daemon. `{env:VAR}` requires a
  plaintext file somewhere (rc, profile, systemd unit), and `{file:path}` is plaintext at rest —
  including any git-tracked config. With this plugin the only at-rest store is the encrypted
  keyring; config files carry placeholders only.
- Keep the secret out of spawned processes. opencode runs model-directed tool commands; with
  `{env:}`, every subprocess inherits the secret and one `env` prints it. Here, subprocess
  environments stay clean; the secret exists only in opencode's memory and in the outgoing auth
  header.
- Narrow the `secret-tool` CLI path to marked entries: an unmarked entry fails lookup instead of
  resolving (see [Namespace](#namespace)).
- Keep the secret out of logs and error messages: errors carry the placeholder text, never the
  resolved value, and URLs are never rewritten — so secrets cannot end up in opencode's URL
  logging.

**It does not:**

- **Protect secrets from the agent.** The Secret Service D-Bus API lets a same-user process
  enumerate every item in a collection (a single property read) and read unlocked items. A
  prompt-injected model with tool execution can bulk-read the entire keyring via `busctl` or
  python, regardless of marking. The keyring does not raise the ceiling against code running as
  your user — nothing client-side can.
- Fence the marked set off from configs that know the marker. The marker is public in this
  repository's source, and `secret-tool search --all opencode-keyring allowed` prints every
  marked entry, secret included. The marked set is the exposed set; mark with intent.
- Protect secrets after the wire: transport to the provider is TLS, and provider-side handling is
  out of scope.
- Protect opencode's process memory from crash dumps or swap — the same class of exposure as any
  credential opencode holds once resolved.

Defenses against a model reading secrets live outside this plugin: opencode's
[permission policies](https://opencode.ai/docs/permissions) can deny `secret-tool*` and `busctl*`
shell resources to the model. This plugin's own lookups bypass those rules — they spawn
`secret-tool` directly from the plugin process, not through the shell tool — so resolution keeps
working under them.

## Errors

A failing lookup fails the model request directly with the keyring message — a broken placeholder
can no longer reach a provider as a literal token. Check
`~/.local/share/opencode/log/opencode.log` for the precise cause, e.g.:

```
keyring lookup failed (exit 1): {keyring:token missing}
keyring lookup returned no value: {keyring:token gone}
keyring lookup failed (exit 143, killed by SIGTERM (timed out after 120s?)): {keyring:token locked}
```

## Requirements

- opencode `>= 2.4.5` (verified on 2.5.0); opencode v1 is not supported (see above)
- Linux (freedesktop secret service) with `secret-tool` installed
- an unlocked keyring containing the referenced entries, each stored with the
  `opencode-keyring allowed` marker (see [Namespace](#namespace))

## License

MIT — see [LICENSE](LICENSE).
