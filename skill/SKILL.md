---
name: unsloth-image
description: Generate images via the local Unsloth Studio image model (with model switching). Use this skill when the user asks to create or render an image.
---

# Unsloth Image

Generate images by calling `unsloth_image`, which drives the local Unsloth Studio instance that pi's `defaultProvider` entry points at. If the provider isn't configured, the tool refuses with setup instructions.

## Tools

### unsloth_image

Parameters:
- **prompt** (required) — text prompt
- **model** (optional) — image model repo id (default: the discovered image model — the loaded one, or the first downloaded repo)
- **aspect** (optional) — 1:1, 16:9, 9:16, 4:3, 3:4, 3:2, 2:3
- **width**/**height** (optional) — explicit pixel size (multiple of 16, 256..2048), overrides aspect
- **steps**/**guidance**/**seed** (optional) — sampling settings; defaults come from the loaded model's family
- **saveTo** (optional) — absolute path to write the PNG to
- **noSwitch** (optional) — generate against the loaded model without any switch
- **confirmSwitch** (optional) — REQUIRED to switch the loaded image model

The tool verifies what is currently loaded (`/api/inference/images/status`) and refuses to switch unless `confirmSwitch: true` is passed. Pass `noSwitch: true` only when the user wants the generation to use whatever is loaded.

Do not pick steps/guidance manually unless the user asks: the family preset is right (minimax: 6 steps; qwen-image: 25; turbo variants: 8; z-image: 16; flux.3-klein: 16; moss-image: 25).

### unsloth_catalog

Returns the full live catalog (loaded chat/image/video, on-disk variants, advertised models, supported families) as markdown, or JSON with `format: "json"`. Use it instead of guessing what models are available.

## Rules

- Image generation hits the local Unsloth Studio server; a model must be loaded there to generate. If the requested model is not loaded, the tool will unload (only with `confirmSwitch: true`) and load it.
- Codemode's `models.generateImages()` is also available and registers the same `unsloth-image` provider; both paths share the same request logic.
- The studio ignores the `model` field in the request; the loaded image model always answers.
