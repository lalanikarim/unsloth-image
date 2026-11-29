# unsloth-image

A self-contained [pi](https://pi.dev) extension that packages local Unsloth Studio image generation: a pi-image provider for codemode, a native `unsloth_image` tool with load-switch support, a `unsloth_catalog` tool, and an embedded skill.

Everything lives in this directory — no Python scripts, no separate skill, no copied logic. Launch pi with this directory in `~/.pi/agent/extensions/` (the auto-discovery path) and you get it all in one go.

## Features

- **`unsloth-image` provider** — makes `codemode`'s `models.generateImages()` work against the local Unsloth Studio image model. The registered model is discovered at startup (loaded image model, or first disk-cached image repo with a downloaded variant) — never hardcoded.
- **`unsloth_image` tool** — `prompt` (required) + `model`, `aspect`/`width`/`height`, `steps`, `guidance`, `seed`, `saveTo`, `noSwitch`, `confirmSwitch`. Loads the requested model if none is loaded; switches only when explicitly confirmed. Returns the image inline plus details (`{ prompt, model, family, width, height, steps, guidance, seed, sizeSource, loadedUnchanged, provider, host }`).
- **`unsloth_catalog` tool** — loaded chat/image/video, on-disk variant list with sizes, advertised models, supported image/video families. Markdown by default (`format: "json"` for machine-readable).
- **Embedded skill** (`skill/SKILL.md`, via `resources_discover`) — how to use the two tools and when switching is safe.

## Configuration

No env vars, no hardcoded host. The extension uses pi's own config as the single source of truth:

- `~/.pi/agent/settings.json` — `defaultProvider` (the Unsloth Studio provider)
- `~/.pi/agent/models.json` — the `defaultProvider` entry with `baseUrl` and `apiKey` (Unsloth Studio host)

If either is missing, the extension registers nothing and reports the problem on session start and in every tool response.

To use a different host, change `defaultProvider` in pi's settings or pass `provider` to `unsloth_catalog` (hosts are resolved per call from the given provider's models.json entry).

## Switching the loaded image model

The studio serves exactly one image model at a time. The guard in `unsloth_image` is deliberately strict:

| State | Behavior |
|---|---|
| requested == loaded | generate, no switch |
| requested != loaded, no `confirmSwitch` | refuse — nothing is unloaded, no generation |
| requested != loaded, `confirmSwitch: true` | unload current → load target → poll readiness → generate |
| nothing loaded + requested != loaded | load quietly (nothing to protect) → generate |
| `noSwitch: true` | generate against whatever is loaded, no switch |

The `confirmSwitch` flag is the explicit, auditable pattern — the same shape the earlier skill used via `--yes`.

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
const models = await models.getAvailableOfType("image");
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

## Backups

Earlier iterations (flat extension + standalone scripts) are preserved in a local backup directory. The unsloth chat-model skill remains in the pi skills directory; its `catalog.py`/`image.py` were superseded by this extension.

## License

MIT — see [LICENSE](LICENSE).

## Layout

```
unsloth-image/
├── index.ts          — everything: provider, tools, config, fallbacks
├── skill/
│   └── SKILL.md      — usage guidance contributed via resources_discover
└── README.md         — this file
```
