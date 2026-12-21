---
name: unsloth-image
description: Generate images via the local Unsloth Studio image model (with model switching). Use this skill when the user asks to create or render an image.
---

# Unsloth Image

Generate images by calling `unsloth_image`, which drives the Unsloth Studio instance named by `provider` (or pi's `defaultProvider` when omitted). If the provider isn't configured, the tool refuses with setup instructions.

## Tools

### unsloth_image

Parameters:
- **prompt** (required) — text prompt
- **provider** (optional) — `models.json` provider name to generate against (e.g. `secondary-studio`). Omit for pi's `defaultProvider`. Config and image-model discovery are re-resolved per call, so a non-default Studio instance can be targeted without changing `defaultProvider`.
- **model** (optional) — image model repo id (default: the discovered image model on the selected provider — the loaded one, or the first downloaded repo)
- **aspect** (optional) — 1:1, 16:9, 9:16, 4:3, 3:4, 3:2, 2:3
- **width**/**height** (optional) — explicit pixel size (multiple of 16, 256..2048), overrides aspect
- **steps**/**guidance**/**seed** (optional) — sampling settings; defaults come from the loaded model's family
- **saveTo** (optional) — absolute path to write the PNG to. **Always pass it** (see "Saving images" below): when the user gives no path, save under the system temp folder instead of leaving the image inline-only.
- **noSwitch** (optional) — generate against the loaded model without any switch
- **confirmSwitch** (optional) — REQUIRED to switch the loaded image model

The tool verifies what is currently loaded (`/api/inference/images/status`) and refuses to switch unless `confirmSwitch: true` is passed. Pass `noSwitch: true` only when the user wants the generation to use whatever is loaded.

When `provider` is given and differs from the default, the load/switch guards apply to *that* instance's loaded model, not the default provider's.

Do not pick steps/guidance manually unless the user asks: the family preset is right (minimax: 6 steps; qwen-image: 25; turbo variants: 8; z-image: 16; flux.3-klein: 16; moss-image: 25).

### unsloth_catalog

Returns the full live catalog (loaded chat/image/video, on-disk variants, advertised models, supported families) as markdown, or JSON with `format: "json"`. Use it instead of guessing what models are available.

## Saving images

Generated images must always land on disk — inline image content alone has no file handle that a later turn can reference.

- If the user gives an explicit path (e.g. `~/Pictures/Unsloth-Images/x.png`), use it as `saveTo`. Expand `~` to the absolute path first.
- If the user gives no path, save under the system temp folder:
  1. Create the directory: `mkdir -p "${TMPDIR:-/tmp}/unsloth-images"`
  2. Pass `saveTo` with an absolute path inside it, e.g. `"${TMPDIR:-/tmp}/unsloth-images/unsloth-image-20261129-084500.png"` (stamp with current time).
- The tool writes the PNG and reports it in the text result (`saved: <path>`) and in `details.saveTo`. Read that back and tell the user the path.

## Rules

- Image generation hits the local Unsloth Studio server; a model must be loaded there to generate. If the requested model is not loaded, the tool will unload (only with `confirmSwitch: true`) and load it.
- Codemode's `models.generateImages()` is also available, one pi provider per `models.json` entry (`unsloth-image-<key>`). Hosts are not probed at startup; a model refresh probes on demand and the discovery is cached locally (`~/.pi/agent/unsloth-image/discovery.json`). Prefer `unsloth_image` when load/switch guards or `saveTo` matter; it discovers live on every call.
- The studio ignores the `model` field in the request; the loaded image model always answers.
