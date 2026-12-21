# unsloth-image

A self-contained [pi](https://pi.dev) extension that packages local Unsloth Studio image generation: a pi-image provider for codemode, a native `unsloth_image` tool with load-switch support, a `unsloth_catalog` tool, and an embedded skill.

Everything lives in this directory — no Python scripts, no separate skill, no copied logic. Install it with `pi install git:github.com/lalanikarim/unsloth-image` (or drop the directory into `~/.pi/agent/extensions/`) and you get it all in one go.

## Features

- **`unsloth-image-*` providers** — one pi provider per `models.json` entry, so `codemode`'s `models.generateImages()` can target any configured Studio instance. No host is probed at startup: providers are registered from a local discovery cache (`~/.pi/agent/unsloth-image/discovery.json`), and the probe runs only in `refreshModels`' network phase, persisting the result. The model id is never hardcoded.
- **`unsloth_image` tool** — `prompt` (required) + `provider`, `model`, `aspect`/`width`/`height`, `steps`, `guidance`, `seed`, `saveTo`, `noSwitch`, `confirmSwitch`. Pass `provider` (a `models.json` key, e.g. `secondary-studio`) to generate against a non-default Studio instance — config and model discovery are re-resolved per call. Loads the requested model if none is loaded; switches only when explicitly confirmed. Returns the image inline plus details (`{ prompt, model, family, width, height, steps, guidance, seed, sizeSource, loadedUnchanged, provider, host }`).
- **`unsloth_catalog` tool** — loaded chat/image/video, on-disk variant list with sizes, advertised models, supported image/video families. Markdown by default (`format: "json"` for machine-readable).
- **Embedded skill** (`skill/SKILL.md`, via `resources_discover`) — how to use the two tools and when switching is safe.

## Configuration

No env vars (beyond the `$VAR` style apiKey indirection below), no hardcoded host. pi's own config is the single source of truth.

### 1. Point pi at an Unsloth Studio provider in `models.json`

`~/.pi/agent/models.json` — add a provider entry (the name is yours to choose, e.g. `unsloth-studio`):

```json
{
  "providers": {
    "unsloth-studio": {
      "baseUrl": "http://your-studio-host:8888/v1",
      "apiKey": "${UNSLOTH_API_KEY}"
    }
  }
}
```

- `baseUrl` — the host of the Unsloth Studio instance (usually `http://<host>:8888/v1`). The `/v1` suffix and trailing slashes are optional — the extension normalizes them away.
- `apiKey` — the instance's API key, either as a literal string or as `${VAR}` / `$VAR` (resolved from the environment at use time). Restarting the shell is required after changing the env var.
- The `"models"` array is not needed for this extension (loaded chat/image models are discovered at runtime). Keep it anyway if you want pi's own chat features to use the same provider.

### 2. Make that provider pi's default

`~/.pi/agent/settings.json`:

```json
{
  "defaultProvider": "unsloth-studio",
  "defaultModel": "<a chat model, or any id in the provider>"
}
```

`defaultProvider` must match the provider key in `models.json` exactly. `defaultModel` is used by pi's own chat — the extension is independent of it.

### 3. Make the studio usable

- **An image model must exist in the studio** — either one is already downloaded, or you load/download one. The extension discovers whatever matches at startup; no model ids are baked in. (If you never load one, `unsloth_image` will refuse and tell you what to do.)
- **pi must restart or reload** after editing `settings.json` / `models.json` or adding a downloaded/loaded model — discovery happens at startup.

### 4. Verify

```
pi --list-models                      # the provider appears with image support
# then in a session, ask the agent to call unsloth_catalog or unsloth_image
```

### 5. Use a different host

Change `defaultProvider` in `settings.json`, or pass `provider` to `unsloth_catalog` / `unsloth_image` — the host is re-resolved per call. Codemode targets a host by provider id (`unsloth-image-<models.json key>`); run a model refresh first so `refreshModels` probes that host and caches the discovered model locally.

If any of this is missing, the extension registers nothing and reports the problem on session start and in every tool response — fail closed, never silent.

## Switching the loaded image model

The studio serves exactly one image model at a time. The guard in `unsloth_image` is deliberately strict:

| State | Behavior |
|---|---|
| requested == loaded | generate, no switch |
| requested != loaded, no `confirmSwitch` | refuse — nothing is unloaded, no generation |
| requested != loaded, `confirmSwitch: true` | unload current → load target → poll readiness → generate |
| nothing loaded + requested != loaded | load quietly (nothing to protect) → generate |
| `noSwitch: true` | generate against whatever is loaded, no switch |

The `confirmSwitch` flag is an explicit, auditable gate.

## Sampling presets (per loaded family, not per registered id)

| Family | steps | guidance |
|---|---|---|
| minimax-h3-image | 6 | 1.0 |
| qwen-image | 25 | 1.0 |
| qwen-image-2.1-turbo | 8 | 1.0 |
| z-image | 16 | 1.0 |
| z-image-turbo | 8 | 1.0 |
| flux.3-klein (+base) | 16 | 1.0 |
| moss-image | 25 | 1.0 |
| fallback (unknown) | 6 | 1.0 |

Presets are read from `/api/inference/images/status` at request time, so they follow the loaded model, whatever the registered model id happens to be. `steps` / `guidance` parameters override the family defaults.

## Usage

### Codemode (provider)

```js
// Provider id is `unsloth-image-<models.json key>`; omit the second argument
// to list image models across all configured Studio instances.
const models = await models.getAvailableOfType("image", "unsloth-image-<models.json key>");
const result = await models.generateImages(models[0], {
  input: [{ type: "text", text: "A red fox standing in the snow" }],
});
for (const block of result.output) if (block.type === "image") image(block);
```

### Tool

```ts
// unsloth_image
{
  "prompt": "A red fox standing in the snow",
  "model": "unsloth/MiniMax-H3-Image-GGUF",   // omit to use the discovered model
  "aspect": "1:1",                            // or width/height
  "steps": 6,                                 // override family preset
  "confirmSwitch": true,                      // required to switch from another loaded model
  "saveTo": "/tmp/fox.png"                     // optional durable path
}
```

## Failure modes

| Error | Behavior |
|---|---|
| pi settings/models.json missing | extension registers nothing; tools refuse with setup instructions; `session_start` notify |
| Host unreachable / probe timeout | empty registration; `unsloth_image` refuses ("no usable image model") |
| No downloaded variant | refuses with `no downloaded variant of '<id>' found` |
| Wrong model loaded (no confirm) | refuses with `confirmSwitch: true` hint |
| Studio 503 (nothing loaded) when provider called directly | surfaced as `stopReason: "error"` with the HTTP detail |

## License

MIT — see [LICENSE](LICENSE).

## Layout

```
unsloth-image/
├── index.ts          — everything: provider, tools, config, fallbacks
├── package.json      — pi manifest (extensions) + package metadata
├── skill/
│   └── SKILL.md      — usage guidance contributed via resources_discover
├── LICENSE           — MIT
└── README.md         — this file
```
