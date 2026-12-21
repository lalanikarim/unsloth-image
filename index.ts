/**
 * Unsloth Studio — image generation, one self-contained extension.
 *
 * Provides:
 *  - an image provider (`unsloth-image`) so codemode's generateImages() works
 *  - a native tool `unsloth_image` for image generation with load-switch support
 *  - a native tool `unsloth_catalog` for a live catalog of resident models
 *  - an embedded skill (via resources_discover) that documents how to use the tools
 *
 * Configuration is configured the same way pi itself is configured:
 * pi's settings.json (`defaultProvider`) and models.json (the provider entry).
 * This extension deliberately does NOT introduce env-var or hardcoded defaults.
 */

import { mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";
import type { Static } from "typebox";

const CONFIG_DIR = process.env.PI_AGENT_DIR || `${homedir()}/.pi/agent`;

// ---------------------------------------------------------------------------
// Config: pi settings -> models.json
// ---------------------------------------------------------------------------

interface ResolvedConfig {
    provider: string;
    baseUrl: string;
    apiKey: string;
}

function normalizeBase(base: string): string {
    return base.replace(/\/+$/u, "").replace(/\/v1$/u, "");
}

function readJson(path: string): any {
    try {
        return JSON.parse(readFileSync(path, "utf8"));
    } catch {
        return null;
    }
}

function resolveConfig(providerName?: string): ResolvedConfig | null {
    const settings = readJson(`${CONFIG_DIR}/settings.json`);
    const provider = providerName ?? (typeof settings?.defaultProvider === "string" ? settings.defaultProvider : null);
    if (!provider) return null;
    const models = readJson(`${CONFIG_DIR}/models.json`);
    const entry = models?.providers?.[provider];
    if (!entry?.baseUrl) return null;
    let apiKey = entry.apiKey;
    if (apiKey?.startsWith("$")) {
        const match = apiKey.match(/^\$\{?([A-Za-z0-9_]+)\}?$/);
        apiKey = match ? process.env[match[1]] : undefined;
    }
    if (!apiKey) return null;
    return { provider, baseUrl: normalizeBase(entry.baseUrl), apiKey };
}

function listProviderKeys(): string[] {
    const models = readJson(`${CONFIG_DIR}/models.json`);
    const providers = models?.providers;
    if (!providers || typeof providers !== "object") return [];
    return Object.keys(providers).filter((key) => typeof providers[key]?.baseUrl === "string" && providers[key].baseUrl);
}

// ---------------------------------------------------------------------------
// Discovery cache: last known image model per provider, persisted locally so
// codemode providers can be registered at startup without probing any host.
// The probe itself happens only in refreshModels' network phase.
// ---------------------------------------------------------------------------

interface DiscoveryEntry {
    modelId: string;
    baseUrl: string;
    discoveredAt: string;
}

const DISCOVERY_CACHE_PATH = join(CONFIG_DIR, "unsloth-image", "discovery.json");

function readDiscoveryCache(): Record<string, DiscoveryEntry> {
    const parsed = readJson(DISCOVERY_CACHE_PATH);
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return {};
    const cache: Record<string, DiscoveryEntry> = {};
    for (const [key, entry] of Object.entries(parsed)) {
        if (entry && typeof (entry as any).modelId === "string" && typeof (entry as any).baseUrl === "string") {
            cache[key] = entry as DiscoveryEntry;
        }
    }
    return cache;
}

function writeDiscoveryCache(cache: Record<string, DiscoveryEntry>): void {
    try {
        mkdirSync(dirname(DISCOVERY_CACHE_PATH), { recursive: true });
        const tmp = `${DISCOVERY_CACHE_PATH}.tmp`;
        writeFileSync(tmp, JSON.stringify(cache, null, 2) + "\n", "utf8");
        renameSync(tmp, DISCOVERY_CACHE_PATH);
    } catch {
        // Cache is an optimisation only; a failed write must not fail generation.
    }
}

// A cached entry is only valid for the baseUrl it was discovered against.
function cachedModelFor(cache: Record<string, DiscoveryEntry>, config: ResolvedConfig): string | null {
    const entry = cache[config.provider];
    return entry && entry.baseUrl === config.baseUrl ? entry.modelId : null;
}

// Default-provider config for the unsloth_image tool fallback; resolved once
// at startup with no network access. The tool re-resolves on every call.
let currentConfig: ResolvedConfig | null = null;

// ---------------------------------------------------------------------------
// Family / preset logic (Unsloth Studio conventions — not host identity)
// ---------------------------------------------------------------------------

type Preset = { steps: number; guidance: number };
const FAMILY_DEFAULTS: Record<string, Preset> = {
    "minimax-h3-image": { steps: 6, guidance: 1.0 },
    "qwen-image": { steps: 25, guidance: 1.0 },
    "qwen-image-2.1-turbo": { steps: 8, guidance: 1.0 },
    "z-image": { steps: 16, guidance: 1.0 },
    "z-image-turbo": { steps: 8, guidance: 1.0 },
    "flux.3-klein": { steps: 16, guidance: 1.0 },
    "flux.3-klein-base": { steps: 16, guidance: 1.0 },
    "moss-image": { steps: 25, guidance: 1.0 },
    unknown: { steps: 6, guidance: 1.0 },
};

function familyOf(repoId: string | undefined): string {
    const rid = (repoId || "").toLowerCase();
    if (!rid) return "unknown";
    if (rid.includes("minimax-h3-image")) return "minimax-h3-image";
    if (rid.includes("qwen-image-2.1-turbo")) return "qwen-image-2.1-turbo";
    if (rid.includes("qwen-image")) return "qwen-image";
    if (rid.includes("z-image-turbo")) return "z-image-turbo";
    if (rid.includes("flux.3-klein") || rid.includes("flux-3-image") || rid.includes("flux-klein"))
        return rid.includes("base") ? "flux.3-klein-base" : "flux.3-klein";
    if (rid.includes("moss-image")) return "moss-image";
    if (rid.includes("z-image")) return "z-image";
    return "unknown";
}

function presetFor(family: string | undefined): Preset {
    return FAMILY_DEFAULTS[family || "unknown"] ?? FAMILY_DEFAULTS.unknown;
}

// ---------------------------------------------------------------------------
// HTTP helpers
// ---------------------------------------------------------------------------

class HttpError extends Error {
    constructor(message: string, public status?: number) {
        super(message);
        this.name = "HttpError";
    }
}

async function apiRequest<T = any>(
    config: ResolvedConfig,
    path: string,
    options: { method?: string; body?: unknown; timeoutMs?: number } = {},
): Promise<T> {
    const headers: Record<string, string> = { Authorization: `Bearer ${config.apiKey}` };
    let body: string | undefined;
    if (options.body !== undefined) {
        headers["content-type"] = "application/json";
        body = JSON.stringify(options.body);
    }
    const response = await fetch(`${config.baseUrl}${path}`, {
        method: options.method ?? "GET",
        headers,
        body,
        signal: AbortSignal.timeout(options.timeoutMs ?? 60_000),
    });
    const raw = await response.text().catch(() => "");
    let parsed: any = null;
    try {
        parsed = raw ? JSON.parse(raw) : null;
    } catch {
        // keep raw for the error message
    }
    if (!response.ok) {
        const message = parsed?.error?.message || raw?.slice(0, 300) || `HTTP ${response.status}`;
        throw new HttpError(`${options.method ?? "GET"} ${path} -> ${response.status}: ${message}`, response.status);
    }
    return parsed as T;
}

// ---------------------------------------------------------------------------
// Image config
// ---------------------------------------------------------------------------

type TextBlock = { type: "text"; text: string };
type ImageBlock = { type: "image"; data: string; mimeType: string };
type MessageBlock = TextBlock | ImageBlock;

const SIZES: Record<string, number> = { "1K": 1024, "2K": 2048, "4K": 2048 };
const MAX_DIM = 2048;
const MIN_DIM = 256;

function clampDim(v: number): number {
    return Math.min(MAX_DIM, Math.max(MIN_DIM, Math.round(v / 16) * 16));
}

function aspectDims(aspectRatio: string | undefined, size: string | undefined): { width: number; height: number } {
    const base = SIZES[size ?? "1K"] ?? 1024;
    if (!aspectRatio || aspectRatio === "1:1") return { width: base, height: base };
    const [wRatio, hRatio] = aspectRatio.split(":").map((n) => Number(n));
    if (!wRatio || !hRatio || wRatio <= 0 || hRatio <= 0) return { width: base, height: base };
    const long = base;
    const short = Math.round((base * Math.min(wRatio, hRatio)) / Math.max(wRatio, hRatio));
    if (wRatio >= hRatio) return { width: clampDim(long), height: clampDim(short) };
    return { width: clampDim(short), height: clampDim(long) };
}

interface LoadedImageStatus {
    loaded?: boolean;
    repo_id?: string | null;
    family?: string;
    device?: string;
    engine?: string;
    dtype?: string;
}

async function readLoadedImageStatus(config: ResolvedConfig): Promise<LoadedImageStatus> {
    try {
        return (await apiRequest<LoadedImageStatus>(config, "/api/inference/images/status")) ?? {};
    } catch {
        return {};
    }
}

async function readFamilyDefaults(config: ResolvedConfig): Promise<Preset & { repo?: string; family?: string }> {
    const status = await readLoadedImageStatus(config);
    const family = familyOf(status.repo_id);
    const preset = presetFor(family === "unknown" ? undefined : family);
    return { repo: status.repo_id ?? undefined, family, ...preset };
}

async function requestImage(
    config: ResolvedConfig,
    params: {
        prompt: string;
        width: number;
        height: number;
        steps?: number;
        guidance?: number;
        seed?: number;
        model?: string;
    },
): Promise<{ b64: string; width: number; height: number; steps: number; guidance: number }> {
    const defaults = await readFamilyDefaults(config);
    const steps = params.steps ?? defaults.steps;
    const guidance = params.guidance ?? defaults.guidance;
    const body = {
        model: params.model ?? "",
        prompt: params.prompt,
        size: `${params.width}x${params.height}`,
        response_format: "b64_json",
        steps,
        guidance,
        ...(params.seed !== undefined ? { seed: params.seed } : {}),
    };
    const payload = await apiRequest<{ data?: { b64_json?: string }[] }>(config, "/v1/images/generations", {
        method: "POST",
        body,
        timeoutMs: 3600_000,
    });
    const images = (payload.data ?? []).filter((d): d is { b64_json: string } => typeof d?.b64_json === "string" && d.b64_json.length > 0);
    if (images.length === 0) throw new HttpError("Unsloth Studio returned no images");
    return { b64: images[0].b64_json, width: params.width, height: params.height, steps, guidance };
}

// ---------------------------------------------------------------------------
// Image provider (codemode)
// ---------------------------------------------------------------------------

// Bound per registered provider by closure over the models.json key, since
// codemode identifies models only by { provider, id } (the pi provider id,
// not the models.json key). Config is re-resolved per call, so a host that
// was down at startup or whose apiKey env changed still works.
async function generateImageFor(
    providerKey: string,
    model: { id: string; provider: string; api: string; baseUrl?: string },
    context: { input: MessageBlock[] },
    options?: { aspectRatio?: string; size?: string; signal?: AbortSignal },
) {
    const text = context.input.filter((b): b is TextBlock => b.type === "text").map((b) => b.text).join("\n").trim();
    const timestamp = Date.now();

    const fail = (msg: string) => ({
        api: model.api,
        provider: model.provider,
        model: model.id,
        output: [],
        stopReason: options?.signal?.aborted ? ("aborted" as const) : ("error" as const),
        errorMessage: msg,
        timestamp,
    });

    if (!text) return fail("No text input provided to the image model");
    const config = resolveConfig(providerKey);
    if (!config) return fail(`Provider '${providerKey}' is not configured (see models.json baseUrl + apiKey)`);

    const { width, height } = aspectDims(options?.aspectRatio, options?.size);
    try {
        const { b64 } = await requestImage(config, { prompt: text, width, height, model: model.id });
        return {
            api: model.api,
            provider: model.provider,
            model: model.id,
            output: [{ type: "image", data: b64, mimeType: "image/png" }],
            stopReason: "stop" as const,
            timestamp,
        };
    } catch (error) {
        if (options?.signal?.aborted) return fail("aborted");
        const msg = error instanceof Error ? error.message : String(error);
        return fail(msg);
    }
}

// ---------------------------------------------------------------------------
// Tool: unsloth_image
// ---------------------------------------------------------------------------

const ImageParamsSchema = Type.Object({
    prompt: Type.String({ description: "Text prompt for the image (required)" }),
    provider: Type.Optional(Type.String({ description: "models.json provider name to generate against (default: pi's defaultProvider)" })),
    model: Type.Optional(Type.String({ description: "Image model repo id (default: discovered image model on the selected provider)" })),
    aspect: Type.Optional(Type.String({ description: "Aspect ratio: 1:1, 16:9, 9:16, 4:3, 3:4, 3:2, 2:3 (default: 1:1)" })),
    width: Type.Optional(Type.Number({ description: "Explicit width in pixels (multiple of 16, 256..2048); overrides aspect" })),
    height: Type.Optional(Type.Number({ description: "Explicit height in pixels (multiple of 16, 256..2048); overrides aspect" })),
    steps: Type.Optional(Type.Number({ description: "Override family-default sampling steps" })),
    guidance: Type.Optional(Type.Number({ description: "Override family-default guidance" })),
    seed: Type.Optional(Type.Number({ description: "Seed for deterministic output (random when omitted)" })),
    saveTo: Type.Optional(Type.String({ description: "Absolute path to write the PNG to (optional)" })),
    noSwitch: Type.Optional(Type.Boolean({ description: "Do not unload/load — generate against the currently loaded image model" })),
    confirmSwitch: Type.Optional(Type.Boolean({ description: "REQUIRED to switch the loaded image model unconditionally" })),
});
type ImageParams = Static<typeof ImageParamsSchema>;

async function unloadImageModel(config: ResolvedConfig): Promise<void> {
    await apiRequest(config, "/api/inference/images/unload", { method: "POST", body: {}, timeoutMs: 120_000 });
}

async function pickVariant(config: ResolvedConfig, repoId: string): Promise<{ quant?: string; filename: string } | null> {
    const q = encodeURIComponent(repoId);
    try {
        const info = await apiRequest<{
            default_variant?: string;
            variants?: { quant: string; filename: string; downloaded?: boolean }[];
        }>(config, `/api/models/gguf-variants?repo_id=${q}&prefer_local_cache=true`, { timeoutMs: 60_000 });
        const downloaded = (info.variants ?? []).filter((v) => v.downloaded);
        if (downloaded.length === 0) return null;
        const defaultVar = info.default_variant;
        const chosen = defaultVar ? downloaded.find((v) => v.quant === defaultVar) ?? downloaded[0] : downloaded[0];
        if (!chosen?.filename) return null;
        return { quant: chosen.quant, filename: chosen.filename };
    } catch {
        return null;
    }
}

async function loadImageModel(config: ResolvedConfig, repoId: string, variant: { filename: string }): Promise<void> {
    await apiRequest(config, "/api/inference/images/load", {
        method: "POST",
        body: { model_path: repoId, gguf_filename: variant.filename, model_kind: "gguf" },
        timeoutMs: 10 * 60_000,
    });
    const deadline = Date.now() + 15 * 60_000;
    while (Date.now() < deadline) {
        await new Promise((r) => setTimeout(r, 5000));
        const prog = await apiRequest<{ phase?: string }>(config, "/api/inference/images/load-progress", { timeoutMs: 30_000 });
        if (prog?.phase === "ready") return;
        if (prog?.phase === "failed" || prog?.phase === "error") throw new HttpError(`load failed: ${prog.phase}`);
    }
    throw new HttpError("timed out waiting for image model load");
}

async function runImageTool(params: ImageParams): Promise<{ content: MessageBlock[]; details: Record<string, unknown> }> {
    const prompt = (params.prompt || "").trim();
    if (!prompt) {
        return { content: [{ type: "text", text: "error: prompt is required" }], details: { error: "prompt is required" } };
    }
    // Resolve per call so a non-default provider (e.g. "secondary-studio") can be
    // targeted without changing pi's defaultProvider. No startup probe: the
    // studio is only contacted when the tool is actually invoked.
    const config = params.provider ? resolveConfig(params.provider) : currentConfig;
    if (!config) {
        return {
            content: [{
                type: "text",
                text: params.provider
                    ? `Provider '${params.provider}' is not configured.\nAdd a '${params.provider}' entry (baseUrl + apiKey) to ~/.pi/agent/models.json, then run the tool again.`
                    : "No provider or image model discovered.\n1) Configure the default provider in ~/.pi/agent/settings.json and models.json (baseUrl + apiKey of a Unsloth Studio instance).\n2) Have a compatible image model downloaded in that instance.\nThen run the tool again.",
            }],
            details: { error: "no_provider", ...(params.provider ? { provider: params.provider } : {}) },
        };
    }

    const requestedModel = params.model ?? await discoverImageModel(config);
    if (!requestedModel) {
        return {
            content: [{
                type: "text",
                text: `No usable image model discovered on provider '${config.provider}'.\nHave a compatible image model already downloaded (or load it in the instance) and pass model= explicitly.\nExample: unsloth_image(prompt=..., provider='${config.provider}', model='<repo id>').`,
            }],
            details: { error: "no_model", provider: config.provider },
        };
    }

    const status = await readLoadedImageStatus(config);
    const currentRepo = status.repo_id || null;
    const loadedNow = status.loaded === true;

    if (loadedNow && currentRepo !== requestedModel && !params.noSwitch) {
        if (params.confirmSwitch !== true) {
            return {
                content: [
                    {
                        type: "text",
                        text: [
                            "Refusing to switch the loaded image model.",
                            `Requested: ${requestedModel}`,
                            `Loaded: ${currentRepo}`,
                            "Switching unloads the loaded image model. Pass confirmSwitch: true to allow it,",
                            "or set noSwitch: true to generate against the currently loaded model.",
                        ].join("\n"),
                    },
                ],
                details: { blocked: true, requestedModel, currentRepo },
            };
        }
        await unloadImageModel(config);
        const variant = await pickVariant(config, requestedModel);
        if (!variant) {
            return {
                content: [{ type: "text", text: `error: no downloaded variant of '${requestedModel}' found` }],
                details: { error: "variant not downloaded", requestedModel },
            };
        }
        await loadImageModel(config, requestedModel, variant);
    } else if (!loadedNow && !params.noSwitch && requestedModel) {
        // Nothing loaded — nothing to yank. Load the requested model (explicit or discovered).
        const variant = await pickVariant(config, requestedModel);
        if (!variant) {
            return {
                content: [{ type: "text", text: `error: no downloaded variant of '${requestedModel}' found` }],
                details: { error: "variant not downloaded", requestedModel },
            };
        }
        await loadImageModel(config, requestedModel, variant);
    }

    // sizes
    let width: number, height: number, sizeNote: string;
    if (params.width && params.height) {
        width = clampDim(params.width);
        height = clampDim(params.height);
        sizeNote = "explicit";
    } else {
        const dims = aspectDims(params.aspect, params.aspect ? undefined : "1K");
        ({ width, height } = dims);
        sizeNote = params.aspect || "1:1";
    }

    const defaults = await readFamilyDefaults(config);
    const steps = params.steps ?? defaults.steps;
    const guidance = params.guidance ?? defaults.guidance;

    try {
        const { b64 } = await requestImage(config, {
            prompt,
            width,
            height,
            steps,
            guidance,
            seed: params.seed,
            model: requestedModel,
        });
        const familyNow = familyOf((await readLoadedImageStatus(config)).repo_id);
        const details: Record<string, unknown> = {
            prompt,
            model: requestedModel,
            family: familyNow,
            width,
            height,
            steps,
            guidance,
            seed: params.seed,
            sizeSource: sizeNote,
            loadedUnchanged: loadedNow && currentRepo === requestedModel,
            provider: config.provider,
            host: config.baseUrl,
        };

        let savePath: string | undefined;
        if (params.saveTo) {
            const { writeFileSync } = await import("node:fs");
            writeFileSync(params.saveTo, Buffer.from(b64, "base64"));
            savePath = params.saveTo;
            details.saveTo = params.saveTo;
        }

        return {
            content: [
                { type: "image", data: b64, mimeType: "image/png" },
                {
                    type: "text",
                    text: [`model: ${requestedModel}`, `size: ${width}x${height}`, `steps: ${steps}, guidance: ${guidance}${params.seed !== undefined ? `, seed: ${params.seed}` : ""}`, ...(savePath ? [`saved: ${savePath}`] : [])].join("\n"),
                },
            ],
            details,
        };
    } catch (error) {
        const msg = error instanceof Error ? error.message : String(error);
        return {
            content: [{ type: "text", text: `error: ${msg}` }],
            details: { error: msg, prompt, model: requestedModel },
        };
    }
}

// ---------------------------------------------------------------------------
// Tool: unsloth_catalog
// ---------------------------------------------------------------------------

const CatalogParamsSchema = Type.Object({
    provider: Type.Optional(Type.String({ description: "models.json provider name (default: pi's defaultProvider)" })),
    format: Type.Optional(Type.String({ description: "Output format: markdown (default) or json" })),
});
type CatalogParams = Static<typeof CatalogParamsSchema>;

function classifyRepo(repoId: string, hintTask?: string): { modality: string; task: string } {
    const rid = repoId.toLowerCase();
    if (hintTask === "text-to-image") return { modality: "image", task: "text-to-image" };
    const imageMarkers = ["image", "z-image", "flux", "qwen-image", "krea-2", "moss-image", "hunyuanimage", "anima", "lumina-image", "ideogram", "hidream", "chroma"];
    const videoMarkers = ["minimax-h3", "ltx", "wan2", "hunyuanvideo", "cosmos3"];
    for (const marker of videoMarkers) {
        if (rid.includes(marker) && !rid.includes("-image")) return { modality: "video", task: "text-to-video" };
    }
    for (const marker of imageMarkers) {
        if (rid.includes(marker)) return { modality: "image", task: "text-to-image" };
    }
    if (rid.includes("embed")) return { modality: "chat", task: "embedding" };
    if (rid.includes("audio") || rid.includes("stt") || rid.includes("tts") || rid.includes("orpheus"))
        return { modality: "audio", task: "audio" };
    return { modality: "chat", task: "chat" };
}

async function gatherCatalog(providerName?: string): Promise<{
    provider: string;
    base: string;
    chat: { activeModel: string | null; loadedModels: string[] };
    image: { loaded: boolean; repoId: string | null; family: string | null; device: string | null; engine: string | null; dtype: string | null };
    video: { loaded: boolean; repoId: string | null; supportedFamilies: string[] };
    families: { family: string; bf16: number; int8: number }[];
    disk: { id: string; modality: string; task: string; sizeBytes: number; quant?: string; downloaded: boolean }[];
    advertised: { id: string; modality: string; task: string; quant?: string; loaded: boolean }[];
}> {
    const config = resolveConfig(providerName);
    if (!config) {
        throw new HttpError(`provider '${providerName ?? "<default>"}' is not configured: set the default provider in ~/.pi/agent/settings.json and its entry in models.json`);
    }

    const chatStatus = await apiRequest<{ active_model?: string | null; loaded?: string[] }>(config, "/api/inference/status");
    const chatLoadedList: string[] = Array.isArray(chatStatus?.loaded) ? chatStatus.loaded.filter((x): x is string => typeof x === "string") : [];

    const imageStatus = await readLoadedImageStatus(config);
    const imageLoaded = imageStatus.loaded === true;
    const imageRepo = imageStatus.repo_id ?? null;

    let videoStatus: { loaded?: boolean; repo_id?: string | null; supported_families?: string[] } = {};
    try {
        videoStatus = await apiRequest(config, "/api/inference/video/status");
    } catch {
        videoStatus = {};
    }

    let imageInfo: { families?: { family: string; estimated_resident_gb?: { bf16?: number; int8?: number } }[] } = {};
    try {
        imageInfo = await apiRequest(config, "/api/inference/images/info");
    } catch {
        imageInfo = {};
    }
    const families = (imageInfo.families ?? []).map((f) => ({
        family: f.family,
        bf16: f.estimated_resident_gb?.bf16 ?? 0,
        int8: f.estimated_resident_gb?.int8 ?? 0,
    }));

    let cachedGguf: { cached?: { repo_id: string; size_bytes?: number }[] } = {};
    try {
        cachedGguf = await apiRequest(config, "/api/models/cached-gguf");
    } catch {
        cachedGguf = {};
    }
    const cachedEntries = cachedGguf.cached ?? [];

    const disk: { id: string; modality: string; task: string; sizeBytes: number; quant?: string; downloaded: boolean }[] = [];
    for (const entry of cachedEntries) {
        const rid = entry.repo_id;
        if (!rid) continue;
        const { modality, task } = classifyRepo(rid);
        let quant: string | undefined;
        try {
            const q = encodeURIComponent(rid);
            const variantInfo = await apiRequest<{ variants?: { quant: string; downloaded?: boolean }[]; default_variant?: string }>(
                config,
                `/api/models/gguf-variants?repo_id=${q}&prefer_local_cache=true`,
                { timeoutMs: 60_000 },
            );
            const downloaded = (variantInfo.variants ?? []).filter((v) => v.downloaded);
            quant = downloaded.map((v) => v.quant).join(", ") || undefined;
        } catch {
            // keep going
        }
        if (rid.toLowerCase() === "unsloth/minimax-h3-gguf") {
            disk.push({ id: rid, modality: "video", task: "text-to-video", sizeBytes: entry.size_bytes ?? 0, quant: undefined, downloaded: false });
        } else {
            disk.push({ id: rid, modality, task, sizeBytes: entry.size_bytes ?? 0, quant, downloaded: true });
        }
    }

    const advertised: { id: string; modality: string; task: string; quant?: string; loaded: boolean }[] = [];
    const seenIds = new Set(cachedEntries.map((e) => e.repo_id));
    let v1Models: { data?: { id?: string; loaded?: boolean; quant?: string; task?: string }[] } = {};
    try {
        v1Models = await apiRequest(config, "/v1/models");
    } catch {
        v1Models = {};
    }
    for (const m of v1Models.data ?? []) {
        if (!m.id || seenIds.has(m.id)) continue;
        if (m.id.includes(":")) continue;
        const { modality, task } = classifyRepo(m.id, m.task);
        advertised.push({ id: m.id, modality, task, quant: m.quant, loaded: false });
    }

    return {
        provider: config.provider,
        base: config.baseUrl,
        chat: { activeModel: chatStatus?.active_model ?? null, loadedModels: chatLoadedList },
        image: {
            loaded: imageLoaded,
            repoId: imageRepo,
            family: imageStatus.family ?? null,
            device: imageStatus.device ?? null,
            engine: imageStatus.engine ?? null,
            dtype: imageStatus.dtype ?? null,
        },
        video: {
            loaded: videoStatus.loaded === true,
            repoId: videoStatus.repo_id ?? null,
            supportedFamilies: videoStatus.supported_families ?? [],
        },
        families,
        disk,
        advertised,
    };
}

function formatCatalogMarkdown(catalog: Awaited<ReturnType<typeof gatherCatalog>>): string {
    const lines: string[] = [];
    lines.push("# Unsloth Studio catalog");
    lines.push("");
    lines.push(`Provider: \`${catalog.provider}\`  `);
    lines.push(`Base: \`${catalog.base}\``);
    lines.push("");
    lines.push("## Loaded now");
    lines.push("");
    lines.push("| Modalities | Model | Task | Status |");
    lines.push("|---|---|---|---|");
    if (catalog.chat.loadedModels.length > 0) {
        for (const rid of catalog.chat.loadedModels) lines.push(`| text | \`${rid}\` | chat | **loaded** |`);
    } else {
        lines.push("| text | *(none)* | chat | nothing loaded |");
    }
    if (catalog.image.loaded && catalog.image.repoId) {
        lines.push(`| image | \`${catalog.image.repoId}\` | text-to-image | **loaded** (${catalog.image.engine ?? "?"}, ${catalog.image.device ?? "?"}, ${catalog.image.dtype ?? "?"}) |`);
    } else {
        lines.push("| image | *(none)* | text-to-image | not loaded |");
    }
    if (catalog.video.loaded && catalog.video.repoId) {
        lines.push(`| video | \`${catalog.video.repoId}\` | text-to-video | **loaded** |`);
    } else {
        lines.push("| video | *(none)* | text-to-video | not loaded |");
    }
    lines.push("");

    for (const [title, modality] of [["### Image (on disk)", "image"], ["### Video (on disk)", "video"], ["### Chat / TTS (on disk)", "chat"]] as const) {
        const rows = catalog.disk.filter((r) => r.modality === modality);
        if (rows.length === 0) continue;
        lines.push(title);
        lines.push("");
        lines.push("| Model | Quant (downloaded) | Size | Task |");
        lines.push("|---|---|---|---|");
        for (const r of rows) {
            const quant = r.quant || "*none*";
            lines.push(`| \`${r.id}\` | ${quant} | ${(r.sizeBytes / 1e9).toFixed(1)} GB | ${r.task} |`);
        }
        lines.push("");
    }

    lines.push("## Supported image families");
    lines.push("");
    lines.push("| Family | bf16 resident | int8 resident |");
    lines.push("|---|---|---|");
    for (const f of catalog.families) {
        lines.push(`| ${f.family} | ${f.bf16.toFixed(1)} GB | ${f.int8.toFixed(1)} GB |`);
    }
    lines.push("");
    if (catalog.video.supportedFamilies.length > 0) {
        lines.push("## Supported video families");
        lines.push("");
        lines.push(catalog.video.supportedFamilies.join(", "));
        lines.push("");
    }
    return lines.join("\n");
}

async function runCatalogTool(params: CatalogParams): Promise<{ content: MessageBlock[]; details: Record<string, unknown> }> {
    try {
        const catalog = await gatherCatalog(params.provider);
        if (params.format === "json") {
            return { content: [{ type: "text", text: JSON.stringify(catalog, null, 2) }], details: { format: "json" } };
        }
        const markdown = formatCatalogMarkdown(catalog);
        return { content: [{ type: "text", text: markdown }], details: { format: "markdown", loadedImage: catalog.image.repoId ?? null } };
    } catch (error) {
        const msg = error instanceof Error ? error.message : String(error);
        return { content: [{ type: "text", text: `error: ${msg}` }], details: { error: msg } };
    }
}

// ---------------------------------------------------------------------------
// Extension factory
// ---------------------------------------------------------------------------

const baseDir = dirname(fileURLToPath(import.meta.url));

async function discoverImageModel(config: ResolvedConfig): Promise<string | null> {
    // 1. Loaded model is the most useful default
    try {
        const status = await apiRequest<{ loaded?: boolean; repo_id?: string | null }>(config, "/api/inference/images/status", { timeoutMs: 5_000 });
        if (status?.loaded && status.repo_id) return status.repo_id;
    } catch {
        // fall through to disk check
    }
    // 2. Otherwise, pick the first downloaded image repo
    try {
        const cached: { cached?: { repo_id?: string; size_bytes?: number }[] } = await apiRequest(config, "/api/models/cached-gguf", { timeoutMs: 10_000 });
        for (const entry of cached.cached ?? []) {
            const rid = entry?.repo_id;
            if (!rid) continue;
            if (classifyRepo(rid).modality !== "image") continue;
            const variant = await pickVariant(config, rid);
            if (variant) return rid;
        }
    } catch {
        // discovery failed; caller reports it
    }
    return null;
}

export default async function (pi: ExtensionAPI) {
    currentConfig = resolveConfig();

    // Register one pi provider per models.json entry, without probing any
    // host: initial models come from the local discovery cache (possibly
    // empty). refreshModels runs offline on registration (allowNetwork:
    // false) and probes only on a network refresh, persisting the result
    // back to the cache. So codemode sees a usable model as soon as the
    // host has been probed once, with no startup cost when hosts are down.
    for (const providerKey of listProviderKeys()) {
        const config = resolveConfig(providerKey);
        if (!config) continue;
        const piProviderId = `unsloth-image-${providerKey.replace(/[^a-zA-Z0-9_-]+/gu, "-")}`;
        const modelFor = (modelId: string) => ({
            type: "image" as const,
            id: modelId,
            name: modelId.split("/").pop() || modelId,
            api: "unsloth-image",
            baseUrl: config.baseUrl,
            input: ["text" as const],
            output: ["image" as const],
            cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
        });
        pi.registerProvider(piProviderId, {
            baseUrl: config.baseUrl,
            apiKey: config.apiKey,
            models: (() => {
                const cached = cachedModelFor(readDiscoveryCache(), config);
                return cached ? [modelFor(cached)] : [];
            })(),
            refreshModels: async (context: { allowNetwork: boolean; signal: AbortSignal }) => {
                const cached = cachedModelFor(readDiscoveryCache(), config);
                if (!context.allowNetwork || context.signal.aborted) {
                    return cached ? [modelFor(cached)] : [];
                }
                const fresh = resolveConfig(providerKey) ?? config;
                const discovered = await discoverImageModel(fresh);
                if (discovered) {
                    const cache = readDiscoveryCache();
                    cache[providerKey] = { modelId: discovered, baseUrl: fresh.baseUrl, discoveredAt: new Date().toISOString() };
                    writeDiscoveryCache(cache);
                    return [modelFor(discovered)];
                }
                // Host unreachable or no image model: keep the last known
                // model available rather than dropping it on a transient failure.
                return cached ? [modelFor(cached)] : [];
            },
            images: {
                "unsloth-image": {
                    generateImages: (model: { id: string; provider: string; api: string; baseUrl?: string }, context: { input: MessageBlock[] }, options?: { aspectRatio?: string; size?: string; signal?: AbortSignal }) =>
                        generateImageFor(providerKey, model, context, options),
                },
            },
        });
    }

    pi.registerTool({
        name: "unsloth_image",
        label: "Unsloth Image",
        description:
            "Generate an image through the local Unsloth Studio image model. Verifies the loaded " +
            "image model, switches it if requested and explicitly confirmed, and returns the image.",
        promptSnippet: "Generate an image with the local Unsloth image model",
        promptGuidelines: [
            "Use unsloth_image when the user asks to generate an image.",
            "Pass provider to target a non-default Unsloth Studio instance (e.g. provider='secondary-studio'); omit it for pi's defaultProvider.",
            "Pass confirmSwitch: true only when the user explicitly asks to switch the image model.",
            "Images are generated with the loaded studio model, not the registered model id.",
        ],
        parameters: ImageParamsSchema,
        async execute(_toolCallId, params) {
            return await runImageTool(params as ImageParams);
        },
    });

    pi.registerTool({
        name: "unsloth_catalog",
        label: "Unsloth Catalog",
        description: "List what the local Unsloth Studio instance currently serves: loaded models, on-disk variants, and supported image/video families.",
        promptSnippet: "List the local Unsloth Studio model catalog",
        promptGuidelines: ["Use unsloth_catalog when the user asks what image/video models are available or loaded."],
        parameters: CatalogParamsSchema,
        async execute(_toolCallId, params) {
            return await runCatalogTool(params as CatalogParams);
        },
    });

    pi.on("resources_discover", () => ({
        skillPaths: [join(baseDir, "skill")],
    }));

    // Only the no-config case is knowable without probing a host, and probing
    // at startup is deliberately avoided; model availability is discovered on
    // demand via refreshModels / the unsloth_image tool.
    if (!currentConfig) {
        pi.on("session_start", async (_event, ctx) => {
            if (!ctx.hasUI) return;
            ctx.ui.notify(
                "Unsloth Studio is not configured: set defaultProvider in ~/.pi/agent/settings.json and the provider entry (baseUrl + apiKey) in ~/.pi/agent/models.json.",
                "warning",
            );
        });
    }
}
