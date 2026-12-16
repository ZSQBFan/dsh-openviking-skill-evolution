# OpenViking memory linkage

`memoryLinkProjection` folds the current session's committed DSH events. The module registers no independent capture or recall hooks and makes no uploads. OpenViking's normal lifecycle continues to own replay, recall, capture and commit.

The dashboard reads the active conversation from the host's live agent registry. With memory plugin 1.0.5, `memory-runtime.js` finds exactly one active, enabled package entry through DSH's read-only `configEditor.entries()`, resolves its installed `config.mjs` from the entry's module anchor and reuses `resolveConfig` with the activation's evaluated input. Session settings use the session directory. No hardcoded profile path or independent credential precedence is used. Missing, ambiguous or unsupported activations stay unavailable. The adapter currently recognizes Cordis 4.2 / DSH 0.3's active fiber value; this is checked by the installed-module fixture.

The skill writer uses the same resolved connection and the existing cached `/api/v1/system/status` GET (four-second timeout; success cached for 60 seconds, failures for five seconds). A verified response supplies the effective user, even when an API key overrides the configured user. The dashboard reports `verified` after this identity check; configuration alone reports `configured`. Credential changes, disablement, removal and activation replacement invalidate the writer before it is reused. Unsupported endpoints and failed identity checks retain local-draft behavior.

For 1.0.5, committed plugin instructions or recall events report session activity as `observed`. Configuration supplies effective peer and capture/recall switches; no native session ID or pending-write flag is invented. Remote commit remains `unverified`. A past context injection is evidence of past activity, not current server health or successful capture delivery.

Older releases retain their `openvikingMemory` service and existing session entries. For these releases the dashboard continues to read the native session ID, ready flag and pending-write flag without calling state-creating runtime methods. A boundary or pending flag is not a delivery receipt. The native `states` map remains a version-sensitive observation, not a public status API.

Experience evidence is limited to exact canonical Markdown URIs in the configured user's Experience directory. Scoped successful `find`, `search`, or `list` hits record recall; a successful full single `read` or `multi_read` records injection. Inherited events, incomplete or failed results, and ambiguous batches are ignored. Missing result provenance is not inferred from prose. Only the URI, tool and committed event sequence numbers appear in the audit, not queries, review text or bodies. Evidence does not establish that the model followed an Experience or that OpenViking extracted a new one.

## Isolated verification

```sh
node --test test/memory-link.test.js test/memory-runtime.test.js test/native-identity.test.js test/dashboard.test.js
node test/memory-runtime-installed.mjs "$OV_MEMORY_PLUGIN_DIR"
ELECTRON_RUN_AS_NODE=1 "$DSH_NODE_EXECUTABLE" \
  test/memory-link-native.mjs "$OV_MEMORY_PLUGIN_DIR"
```

`OV_MEMORY_PLUGIN_DIR` must point to the installed OpenViking memory plugin package root. The 1.0.5 installed-module fixture isolates credential files and workspace settings, runs the actual configuration resolver, then verifies identity and adapter readback against a loopback server. It makes no production writes. The legacy `memory-link-native.mjs` fixture additionally needs `DSH_INSTALL_DIR` and a pre-1.0 plugin with `runtime.mjs`. Neither fixture establishes production capture delivery or a real server's Experience extraction.
