import "dotenv/config";
import express from "express";
import type { Request, Response } from "express";
import fs from "node:fs";
import http from "node:http";
import path from "node:path";
import crypto from "node:crypto";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import multer from "multer";
import { PrismaClient } from "@prisma/client";
import { GoogleGenAI } from "@google/genai";
import OpenAI from "openai";
import { getVideoStyle, normalizeVideoStyle } from "./src/lib/videoStyles";

const execFileAsync = promisify(execFile);
const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));
const prisma = new PrismaClient();
const app = express();
// Parse JSON API submissions before routes access req.body (Artist Locker sends JSON).
app.use(express.json({ limit: "2mb" }));
const PORT = Number(process.env.PORT) || 3000;

const ROOT_DIR = process.cwd();
const PUBLIC_DIR = path.join(ROOT_DIR, "public");
const CHARACTERS_DIR = path.join(PUBLIC_DIR, "characters");
const SCENES_DIR = path.join(PUBLIC_DIR, "scenes");
const AUDIO_DIR = path.join(PUBLIC_DIR, "uploads", "audio");
const PROJECTS_DIR = path.join(PUBLIC_DIR, "projects");
const RENDERS_DIR = path.join(PUBLIC_DIR, "renders");
const TEMP_DIR = path.join(ROOT_DIR, ".tmp-renders");

for (const dir of [CHARACTERS_DIR, SCENES_DIR, AUDIO_DIR, PROJECTS_DIR, RENDERS_DIR, TEMP_DIR]) {
  fs.mkdirSync(dir, { recursive: true });
}


// Serve generated & uploaded assets immediately from public/
app.use(express.static(PUBLIC_DIR));
app.use(async (req: Request, res: Response, next) => {
  if (req.method !== "GET" && req.method !== "HEAD") return next();
  let requestedPath: string;
  try { requestedPath = decodeURIComponent(req.path).replace(/^\/+/, ""); } catch { return res.status(400).send("Invalid media path."); }
  const allowed = ["projects/", "scenes/", "uploads/audio/", "renders/", "characters/"];
  if (!allowed.some((prefix) => requestedPath.startsWith(prefix)) || requestedPath.split("/").includes("..")) return next();
  const localPath = path.resolve(PUBLIC_DIR, requestedPath);
  if (!localPath.startsWith(path.resolve(PUBLIC_DIR) + path.sep) || fs.existsSync(localPath)) return next();
  try { res.redirect(302, await createNocturneSignedUrl(requestedPath, 1800)); }
  catch (err) { console.warn("Durable media fallback unavailable:", requestedPath, err instanceof Error ? err.message : err); next(); }
});

const imageStorage = (destDir: string, prefix: string) =>
  multer.diskStorage({
    destination: (_req, _file, cb) => cb(null, destDir),
    filename: (_req, file, cb) => {
      const ext = path.extname(file.originalname || "").toLowerCase() || ".jpg";
      const safeExt = [".jpg", ".jpeg", ".png", ".webp"].includes(ext) ? ext : ".jpg";
      const id = `${prefix}-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
      cb(null, `${id}${safeExt}`);
    },
  });

const audioStorage = multer.diskStorage({
  destination: (_req, _file, cb) => cb(null, AUDIO_DIR),
  filename: (_req, file, cb) => {
    const ext = path.extname(file.originalname || "").toLowerCase() || ".mp3";
    const safeExt = [".mp3", ".wav", ".m4a", ".aac", ".ogg", ".flac"].includes(ext) ? ext : ".mp3";
    const id = `track-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
    cb(null, `${id}${safeExt}`);
  },
});

const uploadCharacterPhoto = multer({
  storage: multer.memoryStorage(),
  limits: { fileSize: 20 * 1024 * 1024 },
});

const uploadScenePhoto = multer({
  storage: imageStorage(SCENES_DIR, "scene"),
  limits: { fileSize: 20 * 1024 * 1024 },
});

const uploadAudioTrack = multer({
  storage: audioStorage,
  limits: { fileSize: 100 * 1024 * 1024 },
});

function getModalLipsyncConfig(): { url: string; token: string } | null {
  const url = process.env.MODAL_LTX_A2V_URL?.trim().replace(/\/+$/, "");
  const token = process.env.MODAL_LTX_A2V_API_TOKEN?.trim();
  return url && token ? { url, token } : null;
}

async function runLtxA2VidWithModal(
  imagePath: string, audioPath: string, prompt: string, aspectRatio: string, outputPath: string, shot: number,
  scene: { id: string; ltxCallId: string | null; ltxInputHash: string | null }, report: (label: string) => void
): Promise<void> {
  const cfg = getModalLipsyncConfig();
  if (!cfg) throw new Error("LTX-2.5 A2Vid is not connected. Configure MODAL_LTX_A2V_URL and MODAL_LTX_A2V_API_TOKEN in Render.");
  if (!fs.existsSync(imagePath) || !fs.existsSync(audioPath)) throw new Error(`LTX A2Vid is missing the reference image or vocal slice for Shot ${shot}.`);
  const body = JSON.stringify({
    image_base64: fs.readFileSync(imagePath).toString("base64"),
    audio_base64: fs.readFileSync(audioPath).toString("base64"),
    prompt, aspect_ratio: aspectRatio, seed: 4200 + shot,
  });
  const inputHash = crypto.createHash("sha256").update(cfg.url).update(body).digest("hex");
  let callId = scene.ltxInputHash === inputHash ? scene.ltxCallId : null;
  if (!callId) {
    report("Submitting the storyboard frame and vocal segment to LTX…");
    const submitted = await fetch(`${cfg.url}/submit`, {
      method: "POST",
      signal: AbortSignal.timeout(30_000),
      headers: { authorization: `Bearer ${cfg.token}`, "content-type": "application/json" },
      body,
    }).catch(() => { throw new Error(`Modal did not confirm the submission for Shot ${shot}. Check Modal before retrying.`); });
    if (!submitted.ok) throw new Error(`LTX lip-sync submission failed for Shot ${shot} (${submitted.status}).`);
    const { call_id } = await submitted.json() as { call_id?: string };
    if (!call_id) throw new Error("LTX did not return a job ID. Check Modal before retrying.");
    callId = call_id;
    await prisma.scene.update({ where: { id: scene.id }, data: { ltxCallId: callId, ltxInputHash: inputHash } });
    report("Modal accepted the clip. Waiting for LTX lip-sync…");
  } else {
    report("Resuming the lip-sync clip already accepted by Modal…");
  }
  const deadline = Date.now() + 55 * 60 * 1000;
  while (Date.now() < deadline) {
    const response = await fetch(`${cfg.url}/result/${encodeURIComponent(callId)}`, {
      headers: { authorization: `Bearer ${cfg.token}` },
      signal: AbortSignal.timeout(90_000),
    }).catch(() => { throw new Error(`Modal status is unavailable for Shot ${shot}. Retry Render to resume the clip.`); });
    if (!response.ok) throw new Error(`LTX A2Vid failed for Shot ${shot}: ${(await response.text()).slice(0, 700)}`);
    if ((response.headers.get("content-type") || "").includes("video/mp4")) {
      const bytes = Buffer.from(await response.arrayBuffer());
      if (bytes.length < 1024) throw new Error("LTX A2Vid returned an empty video.");
      fs.writeFileSync(outputPath, bytes);
      return;
    }
    const status = await response.json() as { status?: string; detail?: string };
    if (status.status === "failed") {
      await prisma.scene.updateMany({
        where: { id: scene.id, ltxCallId: callId },
        data: { ltxCallId: null, ltxInputHash: null },
      });
      console.error(`LTX lip-sync failed for Shot ${shot}:`, status.detail);
      throw new Error(`LTX lip-sync failed for Shot ${shot}. See the Modal worker log for the cause.`);
    }
    await new Promise(resolve => setTimeout(resolve, 5000));
  }
  throw new Error(`LTX A2Vid timed out for Shot ${shot}. Retry Render to resume the accepted clip.`);
}

function getModalLtxConfig(): { url: string; token: string } | null {
  const url = process.env.MODAL_LTX_URL?.trim().replace(/\/+$/, "");
  const token = process.env.MODAL_LTX_API_TOKEN?.trim();
  if (!url || !token) return null;
  return { url, token };
}

async function generateVideoWithModalLtx(
  prompt: string,
  aspectRatio: string,
  targetAbsPath: string
): Promise<void> {
  const config = getModalLtxConfig();
  if (!config) {
    throw new Error("Modal LTX text-to-video is not connected. Configure MODAL_LTX_URL and MODAL_LTX_API_TOKEN in Render.");
  }
  if (!prompt.trim()) throw new Error("This storyboard scene has no text prompt.");
  const submitResponse = await fetch(`${config.url}/submit`, {
    method: "POST",
    headers: { authorization: `Bearer ${config.token}`, "content-type": "application/json" },
    body: JSON.stringify({ prompt, aspect_ratio: aspectRatio }),
  });
  if (!submitResponse.ok) {
    const detail = await submitResponse.text();
    throw new Error(`Modal LTX text-to-video could not accept the scene (${submitResponse.status}): ${detail.slice(0, 500)}`);
  }
  const submitted = (await submitResponse.json()) as { call_id?: string };
  if (!submitted.call_id) throw new Error("Modal LTX did not return a generation job ID.");
  const deadline = Date.now() + 45 * 60 * 1000;
  while (Date.now() < deadline) {
    const resultResponse = await fetch(`${config.url}/result/${encodeURIComponent(submitted.call_id)}`, {
      headers: { authorization: `Bearer ${config.token}` },
    });
    if (!resultResponse.ok) {
      const detail = await resultResponse.text();
      throw new Error(`Modal LTX scene failed (${resultResponse.status}): ${detail.slice(0, 500)}`);
    }
    if ((resultResponse.headers.get("content-type") || "").includes("video/mp4")) {
      const video = Buffer.from(await resultResponse.arrayBuffer());
      if (video.length < 1024) throw new Error("Modal LTX returned an empty or incomplete video.");
      fs.writeFileSync(targetAbsPath, video);
      return;
    }
    const status = (await resultResponse.json()) as { status?: string; detail?: string };
    if (status.status === "failed") throw new Error(status.detail || "Modal LTX text-to-video failed.");
    await new Promise((resolve) => setTimeout(resolve, 5000));
  }
  throw new Error("Modal LTX took too long to finish this scene. Check the Modal app logs before retrying.");
}


const AGNES_VIDEO_MODEL = "agnes-video-2.5-flash";
const AGNES_API_BASE = "https://apihub.agnes-ai.com";
let lastAgnesVideoSubmissionAt = 0;
let agnesSubmissionQueue: Promise<void> = Promise.resolve();

async function waitForAgnesSubmissionSlot(): Promise<void> {
  let release!: () => void;
  const slot = new Promise<void>((resolve) => { release = resolve; });
  const previous = agnesSubmissionQueue;
  agnesSubmissionQueue = previous.then(() => slot);
  await previous;
  try {
    const waitMs = Math.max(0, 60_000 - (Date.now() - lastAgnesVideoSubmissionAt));
    if (waitMs > 0) await sleep(waitMs);
    lastAgnesVideoSubmissionAt = Date.now();
  } finally {
    release();
  }
}

function getAgnesVideoConfig(): { apiKey: string; model: string } | null {
  const apiKey = process.env.AGNES_API_KEY?.trim();
  if (!apiKey) return null;
  return { apiKey, model: AGNES_VIDEO_MODEL };
}

async function generateVideoWithAgnes(
  prompt: string,
  aspectRatio: string,
  durationSec: number,
  storyboardImageUrl: string,
  targetAbsPath: string,
  scene: { id: string; agnesVideoId: string | null; agnesInputHash: string | null },
  imageVersion: string,
  report: (label: string) => void,
): Promise<void> {
  const config = getAgnesVideoConfig();
  if (!config) throw new Error("Agnes Video is not connected. Add AGNES_API_KEY to the AI-Music-Video Render service.");
  if (!prompt.trim()) throw new Error("This storyboard scene has no text prompt.");
  if (durationSec > 12) {
    throw new Error(`Agnes Video 2.5 Flash supports up to 12 seconds per scene. Shorten or split this scene (currently ${durationSec.toFixed(1)} seconds).`);
  }

  // The first image is always the approved storyboard frame. Never silently
  // fall back to text-to-video: without that frame this scene cannot be rendered.
  const storyboardImage = storyboardImageUrl.trim();
  if (!/^https:\/\//i.test(storyboardImage)) {
    throw new Error("Storyboard image-to-video cannot start: the approved storyboard image URL is missing or invalid. Re-save or upload this scene image and retry.");
  }
  const seconds = String(Math.max(4, Math.min(12, Math.ceil(durationSec))));
  const payload: Record<string, unknown> = {
    model: config.model,
    prompt,
    seconds,
    mode: "keyframe",
    first_frame: storyboardImage,
    size: "720P",
    aspect_ratio: aspectRatio,
    n: 1,
  };

  const inputHash = crypto.createHash("sha256")
    .update(JSON.stringify({ ...payload, first_frame: imageVersion }))
    .digest("hex");
  let videoId = scene.agnesInputHash === inputHash ? scene.agnesVideoId : null;
  if (videoId) {
    report("Resuming the clip already accepted by Agnes…");
  } else {
    const queueRetryDelaysMs = [60_000, 120_000, 240_000];
    for (let attempt = 0; attempt <= queueRetryDelaysMs.length; attempt += 1) {
      report(`Waiting to submit to Agnes (attempt ${attempt + 1} of 4)…`);
      await waitForAgnesSubmissionSlot();
      report("Submitting the approved storyboard image to Agnes…");
      const submittedResponse = await fetch(`${AGNES_API_BASE}/v1/videos`, {
        method: "POST",
        headers: {
          authorization: `Bearer ${config.apiKey}`,
          "content-type": "application/json",
        },
        body: JSON.stringify(payload),
        signal: AbortSignal.timeout(30_000),
      }).catch(() => {
        throw new Error("Agnes did not confirm the submission. Check Agnes for an existing clip before retrying.");
      });
      const responseText = await submittedResponse.text().catch(() => {
        throw new Error("Agnes did not confirm the submission. Check Agnes for an existing clip before retrying.");
      });
      let responseData: any = null;
      try { responseData = responseText ? JSON.parse(responseText) : null; } catch { /* keep provider text */ }

      if (submittedResponse.ok) {
        videoId = String(responseData?.video_id || "").trim();
        if (!videoId) throw new Error("Agnes accepted the request without returning a video ID. Check Agnes before retrying.");
        await prisma.scene.update({
          where: { id: scene.id },
          data: { agnesVideoId: videoId, agnesInputHash: inputHash },
        });
        break;
      }

      const providerCode = String(responseData?.code || responseData?.error?.code || "");
      if (submittedResponse.status !== 503 || providerCode !== "video_queue_full") {
        throw new Error(`Agnes could not accept this clip (${submittedResponse.status}): ${responseText.slice(0, 400)}`);
      }
      const delay = queueRetryDelaysMs[attempt];
      if (delay === undefined) break;
      report(`Agnes queue is full. Retrying in ${delay / 1000}s (attempt ${attempt + 2} of 4).`);
      console.warn(`Agnes queue is full for scene ${scene.id}. Retrying in ${delay / 1000}s.`);
      await sleep(delay);
    }
    if (!videoId) throw new Error("Agnes's queue remained full after four attempts. Retry when Agnes has capacity.");
    report("Agnes accepted the clip. Waiting for its render status…");
  }

  const resultUrl = new URL("/agnesapi", AGNES_API_BASE);
  resultUrl.searchParams.set("video_id", videoId);
  resultUrl.searchParams.set("model_name", config.model);
  const deadline = Date.now() + 45 * 60 * 1000;

  while (Date.now() < deadline) {
    const resultResponse = await fetch(resultUrl, {
      headers: { authorization: `Bearer ${config.apiKey}` },
      signal: AbortSignal.timeout(30_000),
    }).catch(() => {
      throw new Error("Agnes did not respond to a status check. Retry Render to resume the accepted clip.");
    });
    if (!resultResponse.ok) {
      const detail = await resultResponse.text();
      throw new Error(`Agnes Video status check failed (${resultResponse.status}): ${detail.slice(0, 600)}`);
    }
    const result = await resultResponse.json() as {
      status?: string;
      progress?: number;
      url?: string;
      error?: string | { message?: string };
      message?: string;
    };
    if (result.status === "failed") {
      await prisma.scene.updateMany({
        where: { id: scene.id, agnesVideoId: videoId },
        data: { agnesVideoId: null, agnesInputHash: null },
      });
      const detail = typeof result.error === "string" ? result.error : result.error?.message;
      throw new Error(detail || result.message || "Agnes Video generation failed.");
    }
    if (result.status === "completed") {
      if (!result.url || !/^https:\/\//i.test(result.url)) {
        throw new Error("Agnes marked the scene complete but did not return a valid video URL.");
      }
      report("Downloading the completed clip from Agnes…");
      const videoResponse = await fetch(result.url, { signal: AbortSignal.timeout(90_000) });
      if (!videoResponse.ok) {
        throw new Error(`Could not download the completed Agnes video (${videoResponse.status}).`);
      }
      const videoBytes = Buffer.from(await videoResponse.arrayBuffer());
      if (videoBytes.length < 1024) throw new Error("Agnes returned an empty or incomplete MP4.");
      fs.mkdirSync(path.dirname(targetAbsPath), { recursive: true });
      fs.writeFileSync(targetAbsPath, videoBytes);
      return;
    }
    const stage = result.status === "processing" || result.status === "running" ? "generating the clip" : "preparing the clip";
    const progress = typeof result.progress === "number" && result.progress > 0 && result.progress <= 100
      ? ` (${Math.round(result.progress)}%)` : "";
    report(`Agnes is ${stage}${progress}…`);
    await sleep(2000);
  }
  throw new Error("Agnes Video took too long to finish this scene. Retry Render to resume the accepted clip.");
}

async function getStoryboardImageReference(
  imagePath: string | null | undefined,
  shotNumber: number
): Promise<{ url: string; version: string }> {
  const objectPath = getPublicAssetObjectPath(String(imagePath || ""));
  // Uploaded images use scenes/, while AI-generated storyboard images from
  // the existing keyframe pipeline are stored under projects/. Both are durable
  // Nocturne media objects and must be accepted as storyboard references.
  if (!objectPath || !(objectPath.startsWith("scenes/") || objectPath.startsWith("projects/"))) {
    throw new Error(`Storyboard image for Shot ${shotNumber} is missing or is not stored in the scene or project media library. Generate or upload the scene image before rendering.`);
  }
  await restorePublicAssetFromSupabase(`/${objectPath}`);
  const absolutePath = path.resolve(PUBLIC_DIR, objectPath);
  if (!absolutePath.startsWith(path.resolve(PUBLIC_DIR) + path.sep)) {
    throw new Error(`Storyboard image for Shot ${shotNumber} has an invalid storage path.`);
  }
  const stat = await fs.promises.stat(absolutePath).catch(() => null);
  if (!stat?.isFile() || stat.size < 1024) {
    throw new Error(`Storyboard image for Shot ${shotNumber} is missing or incomplete. Regenerate or re-upload that scene image.`);
  }
  const version = crypto.createHash("sha256").update(await fs.promises.readFile(absolutePath)).digest("hex");
  return { url: await createNocturneSignedUrl(objectPath, 3600), version };
}


function getGeminiKey(): string | null {
  const key = process.env.GEMINI_API_KEY?.trim();
  if (!key || key === "MY_GEMINI_API_KEY") return null;
  return key;
}

function getOpenAiKey(): string | null {
  const key = process.env.OPENAI_API_KEY?.trim();
  if (!key || key === "MY_OPENAI_API_KEY") return null;
  return key;
}

function deletePublicAsset(publicRelPath: string | null | undefined) {
  if (!publicRelPath || !publicRelPath.startsWith("/")) return;
  const fullPath = path.join(PUBLIC_DIR, publicRelPath.replace(/^\/+/, ""));
  if (fullPath.startsWith(PUBLIC_DIR) && fs.existsSync(fullPath)) {
    try {
      fs.unlinkSync(fullPath);
    } catch {
      // Ignore cleanup errors
    }
  }
}

const NOCTURNE_SUPABASE_URL = (process.env.SUPABASE_URL || "https://cdvfxkefhcqmifnddvza.supabase.co").replace(/\/+$/, "");
const NOCTURNE_MEDIA_BUCKET = "nocturne-media";

function getSupabaseStorageHeaders(contentType: string) {
  const key = process.env.SUPABASE_SERVICE_ROLE_KEY?.trim();
  if (!key) throw new Error("SUPABASE_SERVICE_ROLE_KEY is not configured on Render.");
  return {
    ...(key.startsWith("sb_") ? { apikey: key } : { apikey: key, authorization: `Bearer ${key}` }),
    "content-type": contentType,
    "x-upsert": "true",
  };
}

async function uploadNocturneObject(objectPath: string, bytes: Buffer, contentType: string): Promise<void> {
  const encodedPath = objectPath.split("/").map(encodeURIComponent).join("/");
  const response = await fetch(`${NOCTURNE_SUPABASE_URL}/storage/v1/object/${NOCTURNE_MEDIA_BUCKET}/${encodedPath}`, {
    method: "POST",
    headers: getSupabaseStorageHeaders(contentType),
    body: new Uint8Array(bytes),
  });
  if (!response.ok) {
    const detail = await response.text();
    throw new Error(`Supabase media backup failed for ${objectPath} (${response.status}): ${detail.slice(0, 500)}`);
  }
}

async function createNocturneSignedUrl(objectPath: string, expiresIn = 3600): Promise<string> {
  const encodedPath = objectPath.split("/").map(encodeURIComponent).join("/");
  const key = process.env.SUPABASE_SERVICE_ROLE_KEY?.trim();
  if (!key) throw new Error("SUPABASE_SERVICE_ROLE_KEY is not configured on Render.");
  const response = await fetch(`${NOCTURNE_SUPABASE_URL}/storage/v1/object/sign/${NOCTURNE_MEDIA_BUCKET}/${encodedPath}`, {
    method: "POST",
    headers: {
      ...(key.startsWith("sb_") ? { apikey: key } : { apikey: key, authorization: `Bearer ${key}` }),
      "content-type": "application/json",
    },
    body: JSON.stringify({ expiresIn }),
  });
  if (!response.ok) {
    const detail = await response.text();
    throw new Error(`Could not create portrait link (${response.status}): ${detail.slice(0, 300)}`);
  }
  const data = await response.json() as { signedURL?: string };
  if (!data.signedURL) throw new Error("Supabase did not return a signed media URL.");
  return data.signedURL.startsWith("http") ? data.signedURL : `${NOCTURNE_SUPABASE_URL}/storage/v1${data.signedURL.startsWith("/") ? "" : "/"}${data.signedURL}`;
}

function getPublicAssetObjectPath(publicPath: string): string | null {
  const normalized = String(publicPath || "").replace(/^\/+/, "").replace(/\\/g, "/");
  if (!normalized || normalized.split("/").includes("..")) return null;
  const allowed = ["projects/", "scenes/", "uploads/audio/", "renders/", "characters/"];
  return allowed.some((prefix) => normalized.startsWith(prefix)) ? normalized : null;
}
async function mirrorPublicAssetToSupabase(publicPath: string): Promise<void> {
  const objectPath = getPublicAssetObjectPath(publicPath);
  if (!objectPath) throw new Error(`Refusing to persist invalid media path: ${publicPath}`);
  const fullPath = path.resolve(PUBLIC_DIR, objectPath);
  if (!fullPath.startsWith(path.resolve(PUBLIC_DIR) + path.sep) || !fs.existsSync(fullPath)) throw new Error(`Cannot persist missing media file: ${publicPath}`);
  const bytes = fs.readFileSync(fullPath);
  if (!bytes.length) throw new Error(`Cannot persist empty media file: ${publicPath}`);
  await uploadNocturneObject(objectPath, bytes, getAssetContentType(fullPath));
}
async function restorePublicAssetFromSupabase(publicPath: string | null | undefined): Promise<boolean> {
  if (!publicPath) return false;
  const objectPath = getPublicAssetObjectPath(publicPath);
  if (!objectPath) return false;
  const fullPath = path.resolve(PUBLIC_DIR, objectPath);
  if (!fullPath.startsWith(path.resolve(PUBLIC_DIR) + path.sep)) return false;
  if (fs.existsSync(fullPath)) return true;
  const signedUrl = await createNocturneSignedUrl(objectPath, 1800);
  const response = await fetch(signedUrl);
  if (!response.ok) throw new Error(`Could not restore ${objectPath} from Supabase Storage (${response.status}).`);
  const bytes = Buffer.from(await response.arrayBuffer());
  if (!bytes.length) throw new Error(`Supabase returned an empty object for ${objectPath}.`);
  fs.mkdirSync(path.dirname(fullPath), { recursive: true });
  fs.writeFileSync(fullPath, bytes);
  return true;
}
async function deleteNocturneStorageObjects(objectPaths: string[]): Promise<void> {
  const prefixes = [...new Set(objectPaths.map((value) => getPublicAssetObjectPath(value)).filter((value): value is string => Boolean(value)))];
  if (!prefixes.length) return;
  const key = process.env.SUPABASE_SERVICE_ROLE_KEY?.trim();
  if (!key) throw new Error("SUPABASE_SERVICE_ROLE_KEY is not configured on Render.");
  const response = await fetch(`${NOCTURNE_SUPABASE_URL}/storage/v1/object/${NOCTURNE_MEDIA_BUCKET}`, {
    method: "DELETE",
    headers: {
      ...(key.startsWith("sb_") ? { apikey: key } : { apikey: key, authorization: `Bearer ${key}` }),
      "content-type": "application/json",
    },
    body: JSON.stringify({ prefixes }),
  });
  if (!response.ok) {
    const detail = await response.text();
    throw new Error(`Supabase project media cleanup failed (${response.status}): ${detail.slice(0, 400)}`);
  }
}

function getAssetContentType(filePath: string): string {
  const ext = path.extname(filePath).toLowerCase();
  return ({
    ".jpg": "image/jpeg", ".jpeg": "image/jpeg", ".png": "image/png", ".webp": "image/webp",
    ".mp3": "audio/mpeg", ".wav": "audio/wav", ".m4a": "audio/mp4", ".aac": "audio/aac",
    ".ogg": "audio/ogg", ".flac": "audio/flac", ".mp4": "video/mp4", ".mov": "video/quicktime",
    ".json": "application/json", ".txt": "text/plain", ".vtt": "text/vtt", ".srt": "application/x-subrip",
  } as Record<string, string>)[ext] || "application/octet-stream";
}

function listFilesRecursive(dir: string): string[] {
  if (!fs.existsSync(dir)) return [];
  return fs.readdirSync(dir, { withFileTypes: true }).flatMap((entry) => {
    const full = path.join(dir, entry.name);
    return entry.isDirectory() ? listFilesRecursive(full) : entry.isFile() ? [full] : [];
  });
}

async function downloadImageToPublic(imageUrl: string, destDir: string, prefix: string): Promise<string> {
  const response = await fetch(imageUrl);
  if (!response.ok) {
    throw new Error(`Failed to download generated image (${response.status})`);
  }
  const contentType = response.headers.get("content-type") || "image/jpeg";
  const ext = contentType.includes("png") ? ".png" : contentType.includes("webp") ? ".webp" : ".jpg";
  const filename = `${prefix}-${Date.now()}-${Math.random().toString(36).slice(2, 8)}${ext}`;
  const fullPath = path.join(destDir, filename);
  const buffer = Buffer.from(await response.arrayBuffer());
  fs.writeFileSync(fullPath, buffer);
  const relFromPublic = path.relative(PUBLIC_DIR, fullPath).split(path.sep).join("/");
  await mirrorPublicAssetToSupabase(relFromPublic);
  return `/${relFromPublic}`;
}

function getModalWhisperConfig(): { url: string; token: string } | null {
  const url = process.env.MODAL_WHISPER_URL?.trim().replace(/\/+$/, "");
  const token = process.env.MODAL_WHISPER_API_TOKEN?.trim();
  if (!url || !token) return null;
  return { url, token };
}

async function transcribeWithModalWhisper(audioAbsPath: string): Promise<{
  text?: string;
  chunks?: Array<{
    text?: string;
    timestamp?: [number, number | null];
    words?: Array<{ text?: string; start?: number; end?: number }>;
  }>;
  words?: Array<{ text?: string; start?: number; end?: number }>;
}> {
  const config = getModalWhisperConfig();
  if (!config) throw new Error("Modal Whisper is not connected. Add MODAL_WHISPER_URL and MODAL_WHISPER_API_TOKEN to the app environment settings.");
  if (!fs.existsSync(audioAbsPath)) throw new Error("The uploaded song could not be found for transcription.");

  const audioBase64 = fs.readFileSync(audioAbsPath).toString("base64");
  const submitResponse = await fetch(`${config.url}/submit`, {
    method: "POST",
    headers: { authorization: `Bearer ${config.token}`, "content-type": "application/json" },
    body: JSON.stringify({ audio_base64: audioBase64, filename: path.basename(audioAbsPath) }),
  });
  if (!submitResponse.ok) {
    const detail = await submitResponse.text();
    throw new Error(`Hugging Face Whisper could not accept the song (${submitResponse.status}): ${detail.slice(0, 500)}`);
  }
  const submitted = (await submitResponse.json()) as { call_id?: string };
  if (!submitted.call_id) throw new Error("Hugging Face Whisper did not return a transcription job ID.");

  const deadline = Date.now() + 30 * 60 * 1000;
  while (Date.now() < deadline) {
    const resultResponse = await fetch(`${config.url}/result/${encodeURIComponent(submitted.call_id)}`, {
      headers: { authorization: `Bearer ${config.token}` },
    });
    if (!resultResponse.ok) {
      const detail = await resultResponse.text();
      throw new Error(`Hugging Face Whisper failed (${resultResponse.status}): ${detail.slice(0, 500)}`);
    }
    const result = (await resultResponse.json()) as {
      status?: string;
      detail?: string;
      text?: string;
      chunks?: Array<{
        text?: string;
        timestamp?: [number, number | null];
        words?: Array<{ text?: string; start?: number; end?: number }>;
      }>;
      words?: Array<{ text?: string; start?: number; end?: number }>;
    };
    if (result.status === "failed") throw new Error(result.detail || "Hugging Face Whisper transcription failed.");
    if (result.status === "completed") return {
      text: result.text || "",
      chunks: result.chunks || [],
      words: result.words || [],
    };
    await new Promise((resolve) => setTimeout(resolve, 3000));
  }
  throw new Error("Whisper took too long to transcribe this song. Check the Modal app logs before retrying.");
}

function getModalDemucsConfig(): { url: string; token: string } | null {
  const url = process.env.MODAL_DEMUCS_URL?.trim().replace(/\/+$/, "");
  const token = process.env.MODAL_DEMUCS_API_TOKEN?.trim();
  if (!url || !token) return null;
  return { url, token };
}

async function separateVocalsWithModalDemucs(audioAbsPath: string, projectDir: string): Promise<string> {
  const config = getModalDemucsConfig();
  if (!config) {
    throw new Error("Modal Demucs is not connected yet. Add MODAL_DEMUCS_URL and MODAL_DEMUCS_API_TOKEN to the app environment settings after deploying the Modal Demucs service.");
  }
  if (!fs.existsSync(audioAbsPath)) throw new Error("The uploaded song could not be found for vocal separation.");

  const audioBase64 = fs.readFileSync(audioAbsPath).toString("base64");
  const submitResponse = await fetch(`${config.url}/submit`, {
    method: "POST",
    headers: {
      authorization: `Bearer ${config.token}`,
      "content-type": "application/json",
    },
    body: JSON.stringify({ audio_base64: audioBase64, filename: path.basename(audioAbsPath) }),
  });
  if (!submitResponse.ok) {
    const detail = await submitResponse.text();
    throw new Error(`Modal Demucs could not accept the song (${submitResponse.status}): ${detail.slice(0, 500)}`);
  }
  const submitted = (await submitResponse.json()) as { call_id?: string };
  if (!submitted.call_id) throw new Error("Modal Demucs did not return a separation job ID.");

  const deadline = Date.now() + 30 * 60 * 1000;
  while (Date.now() < deadline) {
    const resultResponse = await fetch(
      `${config.url}/result/${encodeURIComponent(submitted.call_id)}`,
      { headers: { authorization: `Bearer ${config.token}` } }
    );
    if (!resultResponse.ok) {
      const detail = await resultResponse.text();
      throw new Error(`Modal Demucs separation failed (${resultResponse.status}): ${detail.slice(0, 500)}`);
    }
    const contentType = resultResponse.headers.get("content-type") || "";
    if (contentType.includes("audio/wav") || contentType.includes("audio/x-wav")) {
      const vocalsBuffer = Buffer.from(await resultResponse.arrayBuffer());
      if (vocalsBuffer.length < 1024) throw new Error("Modal Demucs returned an empty vocal stem.");
      const vocalsPath = path.join(projectDir, "vocals.wav");
      fs.writeFileSync(vocalsPath, vocalsBuffer);
      await mirrorPublicAssetToSupabase(`/projects/${path.basename(projectDir)}/vocals.wav`);
      return `/projects/${path.basename(projectDir)}/vocals.wav`;
    }
    const status = (await resultResponse.json()) as { status?: string; detail?: string };
    if (status.status === "failed") throw new Error(status.detail || "Demucs separation failed.");
    await new Promise((resolve) => setTimeout(resolve, 3000));
  }
  throw new Error("Demucs took too long to separate this song. Check the Modal app logs before retrying.");
}

function getModalFluxConfig(): { url: string; token: string } | null {
  const url = process.env.MODAL_FLUX_URL?.trim().replace(/\/+$/, "");
  const token = process.env.MODAL_FLUX_API_TOKEN?.trim();
  if (!url || !token) return null;
  return { url, token };
}

function getDimensionsForAspectRatio(aspectRatio: string): { width: number; height: number } {
  if (aspectRatio === "9:16") return { width: 768, height: 1360 };
  if (aspectRatio === "3:4") return { width: 1024, height: 1360 };
  if (aspectRatio === "1:1") return { width: 1024, height: 1024 };
  return { width: 1360, height: 768 };
}

async function generateImageWithModalFlux(params: {
  model: "flux-dev" | "flux-kontext";
  prompt: string;
  aspectRatio: string;
  referenceImagePath?: string | null;
  targetAbsPath: string;
}): Promise<void> {
  const config = getModalFluxConfig();
  if (!config) {
    throw new Error("Hugging Face FLUX is not connected yet. Add MODAL_FLUX_URL and MODAL_FLUX_API_TOKEN to the app environment settings after deploying the Modal FLUX service.");
  }

  const { width, height } = getDimensionsForAspectRatio(params.aspectRatio);
  let referenceImageBase64: string | undefined;
  if (params.referenceImagePath) {
    const referencePath = params.referenceImagePath.replace(/^\/+/, "");
    if (referencePath.startsWith("characters/")) {
      // Artist Locker portraits live in the private Supabase Storage bucket.
      const signedUrl = await createNocturneSignedUrl(referencePath, 300);
      const imageResponse = await fetch(signedUrl);
      if (!imageResponse.ok) {
        const detail = await imageResponse.text();
        throw new Error(`Could not download artist reference portrait from Supabase (${imageResponse.status}): ${detail.slice(0, 300)}`);
      }
      const imageBytes = Buffer.from(await imageResponse.arrayBuffer());
      if (imageBytes.length < 100) throw new Error("Supabase returned an empty artist reference portrait.");
      referenceImageBase64 = imageBytes.toString("base64");
    } else {
      // Keep compatibility with older portraits stored on the local public folder.
      const fullPath = path.join(PUBLIC_DIR, referencePath);
      if (!fs.existsSync(fullPath)) throw new Error("The artist reference portrait could not be found in Supabase Storage or local media.");
      referenceImageBase64 = fs.readFileSync(fullPath).toString("base64");
    }
  }

  const submittedResponse = await fetch(`${config.url}/submit`, {
    method: "POST",
    headers: { authorization: `Bearer ${config.token}`, "content-type": "application/json" },
    body: JSON.stringify({
      model: params.model, prompt: params.prompt, width, height,
      reference_image_base64: referenceImageBase64,
    }),
  });
  if (!submittedResponse.ok) {
    const detail = await submittedResponse.text();
    throw new Error(`Modal FLUX could not accept the keyframe (${submittedResponse.status}): ${detail.slice(0, 600)}`);
  }
  const submitted = await submittedResponse.json() as { call_id?: string };
  if (!submitted.call_id) throw new Error("Modal FLUX did not return a generation job ID.");

  const deadline = Date.now() + 35 * 60 * 1000;
  while (Date.now() < deadline) {
    const resultResponse = await fetch(
      `${config.url}/result/${encodeURIComponent(submitted.call_id)}`,
      { headers: { authorization: `Bearer ${config.token}` } }
    );
    if (!resultResponse.ok) {
      const detail = await resultResponse.text();
      throw new Error(`Modal FLUX keyframe failed (${resultResponse.status}): ${detail.slice(0, 600)}`);
    }
    if ((resultResponse.headers.get("content-type") || "").includes("image/png")) {
      const imageBytes = Buffer.from(await resultResponse.arrayBuffer());
      if (imageBytes.length < 1024) throw new Error("Modal FLUX returned an empty or incomplete image.");
      fs.mkdirSync(path.dirname(params.targetAbsPath), { recursive: true });
      fs.writeFileSync(params.targetAbsPath, imageBytes);
      return;
    }
    const status = await resultResponse.json() as { status?: string; detail?: string };
    if (status.status === "failed") throw new Error(status.detail || "Modal FLUX keyframe generation failed.");
    await sleep(3000);
  }
  throw new Error("Modal FLUX keyframe exceeded the 35-minute job window. Check Modal logs before retrying.");
}

async function saveScenePngFromModalFlux(params: {
  projectId: string;
  orderIndex: number;
  prompt: string;
  aspectRatio: string;
  referenceImagePath?: string | null;
  model: "flux-dev" | "flux-kontext";
}): Promise<string> {
  const projectDir = path.join(PROJECTS_DIR, params.projectId);
  fs.mkdirSync(projectDir, { recursive: true });
  const targetPngPath = path.join(projectDir, `scene_${params.orderIndex}.png`);
  const temporaryPngPath = `${targetPngPath}.${crypto.randomUUID()}.tmp`;
  const publicImagePath = `/projects/${params.projectId}/scene_${params.orderIndex}.png`;
  try {
    await generateImageWithModalFlux({
      model: params.model, prompt: params.prompt, aspectRatio: params.aspectRatio,
      referenceImagePath: params.referenceImagePath, targetAbsPath: temporaryPngPath,
    });
    const generated = await fs.promises.stat(temporaryPngPath);
    if (!generated.isFile() || generated.size < 1024) throw new Error(`FLUX did not produce a complete keyframe for Shot ${params.orderIndex + 1}.`);
    await fs.promises.rename(temporaryPngPath, targetPngPath);
    const saved = await fs.promises.stat(targetPngPath);
    if (!saved.isFile() || saved.size < 1024) throw new Error(`The generated keyframe for Shot ${params.orderIndex + 1} was not saved correctly.`);
    await mirrorPublicAssetToSupabase(publicImagePath);
    return publicImagePath;
  } catch (error) {
    await fs.promises.rm(temporaryPngPath, { force: true }).catch(() => undefined);
    const detail = error instanceof Error ? error.message : String(error);
    throw new Error(`Could not save and persist FLUX keyframe for Shot ${params.orderIndex + 1}: ${detail}`);
  }
}

async function generateSceneKeyframeWithFlux(params: {
  projectId: string;
  orderIndex: number;
  aspectRatio: string;
  imagePrompt: string;
  lyricSegment: string;
  characterName?: string | null;
  characterVisualPrompt?: string | null;
  characterRefPath?: string | null;
}): Promise<string> {
  const baseDesc = params.imagePrompt.trim() || params.lyricSegment.trim() || "Atmospheric music video scene";

  if (params.characterRefPath) {
    const identityLine = params.characterName
      ? `Preserve ${params.characterName}'s identity, face, hair, and outfit from the supplied reference image (${params.characterVisualPrompt || "singer portrait"}).`
      : "Preserve the singer's exact identity, face, hair, and outfit from the supplied reference image.";
    return saveScenePngFromModalFlux({
      projectId: params.projectId,
      orderIndex: params.orderIndex,
      aspectRatio: params.aspectRatio,
      prompt: `${identityLine} ${baseDesc} 35mm cinematic music video still.`,
      referenceImagePath: params.characterRefPath,
      model: "flux-kontext",
    });
  }

  const fallbackPrompt = `${params.characterVisualPrompt ? `${params.characterVisualPrompt}. ` : ""}${baseDesc}, 35mm cinematic music video still.`;
  return saveScenePngFromModalFlux({
    projectId: params.projectId,
    orderIndex: params.orderIndex,
    aspectRatio: params.aspectRatio,
    prompt: fallbackPrompt,
    model: "flux-dev",
  });
}

async function getAudioDurationSec(publicRelPath: string | null | undefined): Promise<number | null> {
  if (!publicRelPath) return null;
  const fullPath = path.join(PUBLIC_DIR, publicRelPath.replace(/^\/+/, ""));
  if (!fs.existsSync(fullPath)) return null;
  try {
    const { stdout } = await execFileAsync("ffprobe", [
      "-v",
      "error",
      "-show_entries",
      "format=duration",
      "-of",
      "default=noprint_wrappers=1:nokey=1",
      fullPath,
    ]);
    const val = parseFloat(stdout.trim());
    return Number.isFinite(val) && val > 0 ? val : null;
  } catch {
    return null;
  }
}

// ---------- Health & Capabilities ----------
async function pingModalWarmup(name: string, url: string | undefined, token: string | undefined): Promise<void> {
  const baseUrl = url?.trim().replace(/\/+$/, "");
  if (!baseUrl || !token?.trim()) return;
  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), 8000);
  try {
    const response = await fetch(`${baseUrl}/warmup`, {
      method: "POST",
      headers: {
        authorization: `Bearer ${token.trim()}`,
        "content-type": "application/json",
      },
      body: "{}",
      signal: controller.signal,
    });
    if (!response.ok) throw new Error(`HTTP ${response.status}: ${(await response.text()).slice(0, 250)}`);
    const result = await response.json() as { call_id?: string; status?: string };
    console.info(`Modal ${name} GPU warmup accepted:`, result.status || result.call_id || "accepted");
  } catch (error) {
    console.warn(`Modal ${name} warmup request did not complete:`, error instanceof Error ? error.message : error);
  } finally {
    clearTimeout(timeout);
  }
}

async function warmModalServices(): Promise<void> {
  await Promise.allSettled([
    pingModalWarmup("FLUX", process.env.MODAL_FLUX_URL, process.env.MODAL_FLUX_API_TOKEN),
    pingModalWarmup("LTX-2.5", process.env.MODAL_LTX_URL, process.env.MODAL_LTX_API_TOKEN),
    pingModalWarmup("LTX A2Vid", process.env.MODAL_LTX_A2V_URL, process.env.MODAL_LTX_A2V_API_TOKEN),
  ]);
}

app.post("/api/warmup", (_req: Request, res: Response) => {
  res.status(202).json({ accepted: true, message: "Modal service warmup pings started." });
  void warmModalServices();
});

app.get("/api/capabilities", async (_req: Request, res: Response) => {
  let hasFfmpeg = false;
  try {
    await execFileAsync("ffmpeg", ["-version"]);
    hasFfmpeg = true;
  } catch {
    hasFfmpeg = false;
  }
  res.json({
    modalLipsyncConfigured: Boolean(getModalLipsyncConfig()),
    modalVideoConfigured: Boolean(getModalLtxConfig()),
    agnesVideoConfigured: Boolean(getAgnesVideoConfig()),
    modalFluxConfigured: Boolean(getModalFluxConfig()),
    modalDemucsConfigured: Boolean(getModalDemucsConfig()),
    modalWhisperConfigured: Boolean(getModalWhisperConfig()),
    geminiConfigured: Boolean(getGeminiKey()),
    openaiConfigured: Boolean(getOpenAiKey()),
    ffmpegAvailable: hasFfmpeg,
  });
});


const EZWAY_SUPABASE_URL = "https://cdvfxkefhcqmifnddvza.supabase.co";
const EZWAY_AUDIO_BUCKET = "ezway-media";

function getEzwayServiceKey(): string | null {
  const key = process.env.SUPABASE_SERVICE_ROLE_KEY?.trim();
  return key || null;
}

// Read-only bridge: Nocturne reads the existing EZway catalog; it never inserts or updates EZway rows.
app.get("/api/ezway/tracks", async (_req: Request, res: Response) => {
  const key = getEzwayServiceKey();
  if (!key) {
    res.status(503).json({ error: "EZway library connection is not configured. Add SUPABASE_SERVICE_ROLE_KEY in Render." });
    return;
  }
  try {
    const url = new URL("/rest/v1/tracks", EZWAY_SUPABASE_URL);
    url.searchParams.set("select", "id,name,artist,duration,bpm,key_signature,lyrics,status,file_key");
    url.searchParams.set("status", "eq.ready");
    url.searchParams.set("order", "created_at.desc");
    url.searchParams.set("limit", "250");
    const response = await fetch(url, {
      headers: key.startsWith("sb_") ? { apikey: key } : { apikey: key, authorization: `Bearer ${key}` },
    });
    if (!response.ok) {
      const detail = await response.text();
      throw new Error(`EZway catalog request failed (${response.status}): ${detail.slice(0, 300)}`);
    }
    const rows = await response.json() as Array<{
      id: string; name: string; artist: string | null; duration: number | null;
      bpm: number | null; key_signature: string | null; lyrics: string | null;
      status: string; file_key: string | null;
    }>;
    res.setHeader("Cache-Control", "private, no-store");
    res.json({
      tracks: rows.map(({ file_key, ...track }) => ({
        ...track,
        hasAudio: Boolean(file_key),
        hasLyrics: Boolean(track.lyrics?.trim()),
      })),
    });
  } catch (err) {
    console.error("GET /api/ezway/tracks failed:", err);
    res.status(502).json({ error: err instanceof Error ? err.message : "Could not load EZway tracks." });
  }
});

app.post("/api/ezway/tracks/:id/audio-url", async (req: Request, res: Response) => {
  const key = getEzwayServiceKey();
  if (!key) {
    res.status(503).json({ error: "EZway library connection is not configured." });
    return;
  }
  try {
    const trackId = String(req.params.id || "");
    if (!/^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(trackId)) {
      res.status(400).json({ error: "Invalid EZway track ID." });
      return;
    }
    const lookupUrl = new URL("/rest/v1/tracks", EZWAY_SUPABASE_URL);
    lookupUrl.searchParams.set("select", "id,file_key");
    lookupUrl.searchParams.set("id", `eq.${trackId}`);
    lookupUrl.searchParams.set("limit", "1");
    const lookup = await fetch(lookupUrl, { headers: key.startsWith("sb_") ? { apikey: key } : { apikey: key, authorization: `Bearer ${key}` } });
    if (!lookup.ok) throw new Error(`Could not look up the selected EZway track (${lookup.status}).`);
    const found = await lookup.json() as Array<{ id: string; file_key: string | null }>;
    const objectKey = found[0]?.file_key;
    if (!objectKey || found[0]?.id !== trackId) {
      res.status(404).json({ error: "This EZway track has no stored audio file." });
      return;
    }
    const encodedKey = objectKey.split("/").map(encodeURIComponent).join("/");
    const signUrl = `${EZWAY_SUPABASE_URL}/storage/v1/object/sign/${EZWAY_AUDIO_BUCKET}/${encodedKey}`;
    const signed = await fetch(signUrl, {
      method: "POST",
      headers: key.startsWith("sb_") ? { apikey: key, "content-type": "application/json" } : { apikey: key, authorization: `Bearer ${key}`, "content-type": "application/json" },
      body: JSON.stringify({ expiresIn: 600 }),
    });
    if (!signed.ok) {
      const detail = await signed.text();
      throw new Error(`Could not create a private audio link (${signed.status}): ${detail.slice(0, 300)}`);
    }
    const result = await signed.json() as { signedURL?: string; signedUrl?: string };
    const pathPart = result.signedURL || result.signedUrl;
    if (!pathPart) throw new Error("Supabase did not return a signed audio URL.");
    res.setHeader("Cache-Control", "private, no-store");
    res.json({ audioUrl: new URL(pathPart, EZWAY_SUPABASE_URL).toString() });
  } catch (err) {
    console.error("POST /api/ezway/tracks/:id/audio-url failed:", err);
    res.status(502).json({ error: err instanceof Error ? err.message : "Could not prepare EZway audio." });
  }
});


app.get("/api/ezway/tracks/:id/audio", async (req: Request, res: Response) => {
  const key = getEzwayServiceKey();
  if (!key) {
    res.status(503).json({ error: "EZway library connection is not configured." });
    return;
  }
  try {
    const trackId = String(req.params.id || "");
    if (!/^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(trackId)) {
      res.status(400).json({ error: "Invalid EZway track ID." });
      return;
    }
    const lookupUrl = new URL("/rest/v1/tracks", EZWAY_SUPABASE_URL);
    lookupUrl.searchParams.set("select", "id,file_key");
    lookupUrl.searchParams.set("id", `eq.${trackId}`);
    lookupUrl.searchParams.set("limit", "1");
    const authHeaders: Record<string, string> = key.startsWith("sb_")
      ? { apikey: key }
      : { apikey: key, authorization: `Bearer ${key}` };
    const lookup = await fetch(lookupUrl, { headers: authHeaders });
    if (!lookup.ok) throw new Error(`Could not look up the selected EZway track (${lookup.status}).`);
    const found = await lookup.json() as Array<{ id: string; file_key: string | null }>;
    const objectKey = found[0]?.file_key;
    if (!objectKey || found[0]?.id !== trackId) {
      res.status(404).json({ error: "This EZway track has no stored audio file." });
      return;
    }
    const encodedKey = objectKey.split("/").map(encodeURIComponent).join("/");
    const objectUrl = `${EZWAY_SUPABASE_URL}/storage/v1/object/${EZWAY_AUDIO_BUCKET}/${encodedKey}`;
    const audio = await fetch(objectUrl, { headers: authHeaders });
    if (!audio.ok) {
      const detail = await audio.text();
      throw new Error(`EZway audio download failed (${audio.status}): ${detail.slice(0, 300)}`);
    }
    const bytes = Buffer.from(await audio.arrayBuffer());
    if (!bytes.length) throw new Error("EZway returned an empty audio file.");
    res.setHeader("Cache-Control", "private, no-store");
    res.setHeader("Content-Type", audio.headers.get("content-type") || "audio/mpeg");
    res.setHeader("Content-Length", String(bytes.length));
    res.status(200).send(bytes);
  } catch (err) {
    console.error("GET /api/ezway/tracks/:id/audio failed:", err);
    res.status(502).json({ error: err instanceof Error ? err.message : "Could not download the selected EZway audio." });
  }
});

// One-time safety export: copy the current SQLite database and all public media to private Supabase Storage.
app.get("/api/admin/backup-to-supabase", async (_req: Request, res: Response) => {
  try {
    await prisma.$queryRawUnsafe("PRAGMA wal_checkpoint(FULL);");
    const dbList = await prisma.$queryRawUnsafe("PRAGMA database_list") as Array<{ file?: string }>;
    const dbPath = dbList.find((entry) => entry.file)?.file;
    if (!dbPath || !fs.existsSync(dbPath)) throw new Error("Could not locate the active SQLite database file.");
    const dbBytes = fs.readFileSync(dbPath);
    if (dbBytes.length < 100) throw new Error("The SQLite database backup appears to be empty.");

    const counts = {
      artists: await prisma.character.count(),
      projects: await prisma.project.count(),
      scenes: await prisma.scene.count(),
      projectCast: await prisma.projectCast.count(),
    };
    await uploadNocturneObject("migration-backup/nocturne.sqlite", dbBytes, "application/vnd.sqlite3");

    const files = listFilesRecursive(PUBLIC_DIR);
    let uploadedFiles = 0;
    let uploadedBytes = 0;
    const failures: Array<{ file: string; error: string }> = [];
    for (const fullPath of files) {
      const relative = path.relative(PUBLIC_DIR, fullPath).split(path.sep).join("/");
      try {
        const bytes = fs.readFileSync(fullPath);
        if (bytes.length > 104857600) {
          failures.push({ file: relative, error: "File exceeds the current 100 MB bucket limit." });
          continue;
        }
        await uploadNocturneObject(`migration-backup/public/${relative}`, bytes, getAssetContentType(fullPath));
        uploadedFiles += 1;
        uploadedBytes += bytes.length;
      } catch (fileErr) {
        failures.push({ file: relative, error: fileErr instanceof Error ? fileErr.message : "Upload failed." });
      }
    }

    const manifest = {
      createdAt: new Date().toISOString(),
      databaseFile: path.basename(dbPath),
      databaseBytes: dbBytes.length,
      counts,
      uploadedFiles,
      uploadedBytes,
      failures,
    };
    await uploadNocturneObject("migration-backup/manifest.json", Buffer.from(JSON.stringify(manifest, null, 2)), "application/json");
    res.json({ ok: failures.length === 0, ...manifest, message: failures.length === 0
      ? "SQLite database and public media backup completed."
      : "Backup completed with some media files requiring attention. Do not switch databases yet." });
  } catch (err) {
    console.error("GET /api/admin/backup-to-supabase failed:", err);
    res.status(500).json({ error: err instanceof Error ? err.message : "Nocturne backup failed." });
  }
});

// ---------- Artist Locker: Characters ----------
app.get("/api/characters", async (_req: Request, res: Response) => {
  try {
    const characters = await prisma.character.findMany({
      orderBy: { createdAt: "desc" },
      include: { _count: { select: { projects: true } } },
    });
    const withPortraitUrls = await Promise.all(characters.map(async (character) => ({
      ...character,
      refImagePath: character.refImagePath.startsWith("characters/")
        ? await createNocturneSignedUrl(character.refImagePath)
        : character.refImagePath,
    })));
    res.json({ characters: withPortraitUrls });
  } catch (err) {
    console.error("GET /api/characters failed:", err);
    res.status(500).json({ error: "Failed to load saved artists." });
  }
});

app.post("/api/characters/upload", uploadCharacterPhoto.single("photo"), async (req: Request, res: Response) => {
  let storedObjectPath: string | null = null;
  try {
    const file = req.file;
    const name = String(req.body?.name || "").trim();
    const visualPrompt = String(req.body?.visualPrompt || "").trim();

    if (!file) {
      res.status(400).json({ error: "Please select or drop a reference portrait photo." });
      return;
    }
    if (!name) {
      res.status(400).json({ error: "Artist name is required." });
      return;
    }

    const originalExt = path.extname(file.originalname || "").toLowerCase();
    const ext = [".jpg", ".jpeg", ".png", ".webp"].includes(originalExt) ? originalExt : ".jpg";
    const objectName = `char-${Date.now()}-${Math.random().toString(36).slice(2, 9)}${ext}`;
    storedObjectPath = `characters/${objectName}`;
    const contentType = file.mimetype && file.mimetype.startsWith("image/") ? file.mimetype : getAssetContentType(objectName);

    // Upload the original bytes directly from memory to private Supabase Storage; no Render disk write.
    await uploadNocturneObject(storedObjectPath, file.buffer, contentType);
    const refImagePath = storedObjectPath;
    const character = await prisma.character.create({
      data: {
        name,
        visualPrompt: visualPrompt || `Reference portrait of ${name}`,
        refImagePath,
      },
      include: { _count: { select: { projects: true } } },
    });
    const portraitUrl = await createNocturneSignedUrl(refImagePath);
    res.status(201).json({ character: { ...character, refImagePath: portraitUrl } });
  } catch (err) {
    console.error("POST /api/characters/upload failed:", err);
    res.status(500).json({ error: err instanceof Error ? err.message : "Failed to save uploaded portrait." });
  }
});

app.post("/api/characters/generate", async (req: Request, res: Response) => {
  let generatedFilePath: string | null = null;
  try {
    const body = req.body;
    if (!body || typeof body !== "object" || Array.isArray(body)) {
      res.status(400).json({ error: "Request body must be a JSON object containing name and visualPrompt." });
      return;
    }

    if (typeof body.name !== "string" || !body.name.trim()) {
      res.status(400).json({ error: "Field 'name' is required and must be a non-empty string." });
      return;
    }
    if (typeof body.visualPrompt !== "string" || !body.visualPrompt.trim()) {
      res.status(400).json({ error: "Field 'visualPrompt' is required and must be a non-empty string." });
      return;
    }

    const name = body.name.trim();
    const visualPrompt = body.visualPrompt.trim();
    if (name.length > 80) {
      res.status(400).json({ error: "Field 'name' must be 80 characters or fewer." });
      return;
    }
    if (/[\u0000-\u001f\u007f]/.test(name)) {
      res.status(400).json({ error: "Field 'name' contains invalid control characters." });
      return;
    }
    if (visualPrompt.length > 3000) {
      res.status(400).json({ error: "Field 'visualPrompt' must be 3,000 characters or fewer." });
      return;
    }

    if (!getModalFluxConfig()) {
      res.status(503).json({ error: "Portrait generation is unavailable because the FLUX service is not connected." });
      return;
    }

    const studioPrompt = `${visualPrompt}, editorial singer portrait photography, dramatic studio lighting, crisp facial detail, 85mm prime lens, shallow depth of field`;
    const filename = `char-${Date.now()}-${Math.random().toString(36).slice(2, 8)}.png`;
    generatedFilePath = path.join(CHARACTERS_DIR, filename);
    await generateImageWithModalFlux({
      model: "flux-dev",
      prompt: studioPrompt,
      aspectRatio: "3:4",
      targetAbsPath: generatedFilePath,
    });

    const generatedImage = await fs.promises.stat(generatedFilePath).catch(() => null);
    if (!generatedImage?.isFile() || generatedImage.size < 1024) {
      throw new Error("FLUX did not save a complete portrait image. Please retry generation.");
    }

    const refImagePath = `characters/${filename}`;
    await mirrorPublicAssetToSupabase(refImagePath);
    const character = await prisma.character.create({
      data: { name, visualPrompt, refImagePath },
      include: { _count: { select: { projects: true } } },
    });
    const portraitUrl = await createNocturneSignedUrl(refImagePath);
    res.status(200).json({ character: { ...character, refImagePath: portraitUrl } });
  } catch (err) {
    if (generatedFilePath) await fs.promises.rm(generatedFilePath, { force: true }).catch(() => undefined);
    console.error("POST /api/characters/generate failed:", err);
    const message = err instanceof Error ? err.message : "Failed to generate artist portrait.";
    res.status(502).json({ error: message });
  }
});

app.patch("/api/characters/:id", async (req: Request, res: Response) => {
  try {
    const id = String(req.params.id);
    const name = req.body?.name !== undefined ? String(req.body.name).trim() : undefined;
    const visualPrompt = req.body?.visualPrompt !== undefined ? String(req.body.visualPrompt).trim() : undefined;

    const character = await prisma.character.update({
      where: { id },
      data: {
        ...(name ? { name } : {}),
        ...(visualPrompt !== undefined ? { visualPrompt } : {}),
      },
      include: { _count: { select: { projects: true } } },
    });

    res.json({ character });
  } catch (err) {
    console.error("PATCH /api/characters/:id failed:", err);
    res.status(500).json({ error: "Failed to update artist." });
  }
});

app.delete("/api/characters/:id", async (req: Request, res: Response) => {
  try {
    const id = String(req.params.id);
    const existing = await prisma.character.findUnique({ where: { id } });
    if (!existing) {
      res.status(404).json({ error: "Artist not found." });
      return;
    }
    await prisma.character.delete({ where: { id } });
    deletePublicAsset(existing.refImagePath);
    res.json({ ok: true });
  } catch (err) {
    console.error("DELETE /api/characters/:id failed:", err);
    res.status(500).json({ error: "Failed to delete artist." });
  }
});

// ---------- MV Studio: Projects ----------
app.get("/api/projects", async (_req: Request, res: Response) => {
  try {
    const rows = await prisma.project.findMany({
      orderBy: { updatedAt: "desc" },
      include: {
        character: true,
        ...projectCastInclude,
        scenes: { orderBy: { orderIndex: "asc" } },
      },
    });
    // Keep the newest row for each visible project identity. The query is newest-first.
    const seenProjectLabels = new Set<string>();
    const projects = rows.filter((project) => {
      const title = String(project.title || "").trim().replace(/\s+/g, " ").toLocaleLowerCase();
      const aspectRatio = String(project.aspectRatio || "16:9").trim();
      const key = `${title}::${aspectRatio}`;
      if (seenProjectLabels.has(key)) return false;
      seenProjectLabels.add(key);
      return true;
    });
    res.json({ projects });
  } catch (err) {
    console.error("GET /api/projects failed:", err);
    res.status(500).json({ error: "Failed to load projects." });
  }
});

const VALID_VIDEO_TYPES = ["narrative", "performance", "visualizer", "hype", "retro"] as const;
type MusicVideoType = (typeof VALID_VIDEO_TYPES)[number];

function normalizeVideoType(val: unknown): MusicVideoType {
  const s = String(val || "").toLowerCase();
  return (VALID_VIDEO_TYPES as readonly string[]).includes(s) ? (s as MusicVideoType) : "narrative";
}

function normalizeCastInput(raw: unknown, legacyCharacterId?: unknown): Array<{ artistId: string; role: string; appearanceNotes: string | null; sortOrder: number }> {
  const source = Array.isArray(raw) ? raw : legacyCharacterId ? [{ artistId: legacyCharacterId, role: "Lead Vocalist" }] : [];
  if (source.length > 4) throw new Error("A project can include up to 4 artists.");
  const seen = new Set<string>();
  return source.map((entry: any, index: number) => {
    const artistId = String(entry?.artistId || entry?.characterId || "").trim();
    if (!artistId || seen.has(artistId)) throw new Error("Each cast member must be a unique Artist Locker entry.");
    seen.add(artistId);
    return {
      artistId,
      role: String(entry?.role || (index === 0 ? "Lead Vocalist" : "Featured Artist")).trim().slice(0, 80),
      appearanceNotes: String(entry?.appearanceNotes || "").trim() || null,
      sortOrder: index + 1,
    };
  });
}
const projectCastInclude = {
  castMembers: { include: { artist: true }, orderBy: { sortOrder: "asc" as const } },
};

app.post("/api/projects", async (req: Request, res: Response) => {
  try {
    const title = String(req.body?.title || "Untitled Music Video").trim();
    const concept = String(req.body?.concept || "").trim();
    const aspectRatio = ["16:9", "9:16", "1:1"].includes(req.body?.aspectRatio) ? req.body.aspectRatio : "16:9";
    const videoType = normalizeVideoType(req.body?.videoType);
    const rawLyrics = String(req.body?.rawLyrics || "");
    const castMembers = normalizeCastInput(req.body?.castMembers, req.body?.characterId);
    const characterId = castMembers[0]?.artistId || (req.body?.characterId ? String(req.body.characterId) : null);

    const project = await prisma.project.create({
      data: {
        title,
        concept,
        aspectRatio,
        videoType,
        visualStyle: normalizeVideoStyle(req.body?.visualStyle),
        rawLyrics,
        workflowSettings: typeof req.body?.workflowSettings === "string" ? req.body.workflowSettings : "{}",
        characterId,
        castMembers: { create: castMembers },
        status: "draft",
      },
      include: {
        character: true,
        ...projectCastInclude,
        scenes: { orderBy: { orderIndex: "asc" } },
      },
    });

    res.status(201).json({ project });
  } catch (err) {
    console.error("POST /api/projects failed:", err);
    res.status(500).json({ error: "Failed to create project." });
  }
});

app.patch("/api/projects/:id", async (req: Request, res: Response) => {
  try {
    const id = String(req.params.id);
    const data: Record<string, unknown> = {};
    if (req.body?.title !== undefined) data.title = String(req.body.title).trim() || "Untitled Music Video";
    if (req.body?.concept !== undefined) data.concept = String(req.body.concept);
    if (req.body?.aspectRatio !== undefined && ["16:9", "9:16", "1:1"].includes(req.body.aspectRatio)) {
      data.aspectRatio = req.body.aspectRatio;
    }
    if (req.body?.videoType !== undefined) {
      data.videoType = normalizeVideoType(req.body.videoType);
    }
    if (req.body?.visualStyle !== undefined) data.visualStyle = normalizeVideoStyle(req.body.visualStyle);
    if (req.body?.rawLyrics !== undefined) data.rawLyrics = String(req.body.rawLyrics);
    if (req.body?.lyricsJson !== undefined) data.lyricsJson = String(req.body.lyricsJson);
    if (req.body?.workflowSettings !== undefined) {
      const rawSettings = typeof req.body.workflowSettings === "string" ? req.body.workflowSettings : JSON.stringify(req.body.workflowSettings);
      try {
        const parsedSettings = JSON.parse(rawSettings);
        if (parsedSettings && typeof parsedSettings === "object" && !Array.isArray(parsedSettings)) {
          data.workflowSettings = JSON.stringify(parsedSettings);
        }
      } catch {
        res.status(400).json({ error: "Workflow settings must be valid JSON." });
        return;
      }
    }
    if (req.body?.characterId !== undefined) data.characterId = req.body.characterId ? String(req.body.characterId) : null;
    if (req.body?.castMembers !== undefined) {
      const castMembers = normalizeCastInput(req.body.castMembers, req.body?.characterId);
      data.characterId = castMembers[0]?.artistId || null;
      data.castMembers = { deleteMany: {}, create: castMembers };
    }
    if (req.body?.status !== undefined) data.status = String(req.body.status);

    const project = await prisma.project.update({
      where: { id },
      data,
      include: {
        character: true,
        ...projectCastInclude,
        scenes: { orderBy: { orderIndex: "asc" } },
      },
    });

    res.json({ project });
  } catch (err) {
    console.error("PATCH /api/projects/:id failed:", err);
    res.status(500).json({ error: "Failed to update project." });
  }
});

app.post("/api/projects/reset", async (_req: Request, res: Response) => {
  try {
    const existingProjects = await prisma.project.findMany({
      include: { scenes: true },
    });
    if (!existingProjects.length) {
      res.json({ ok: true, deletedProjectIds: [], deletedCount: 0 });
      return;
    }

    const storagePaths: string[] = [];
    for (const project of existingProjects) {
      storagePaths.push(`/projects/${project.id}`);
      storagePaths.push(project.audioPath || "");
      storagePaths.push(project.vocalStemPath || "");
      storagePaths.push(project.finalVideoPath || "");
      for (const scene of project.scenes) {
        storagePaths.push(scene.imagePath || "");
        storagePaths.push(scene.videoPath || "");
      }
    }

    await prisma.project.deleteMany({});
    for (const project of existingProjects) {
      deletePublicAsset(project.audioPath);
      deletePublicAsset(project.vocalStemPath);
      deletePublicAsset(project.finalVideoPath);
      for (const scene of project.scenes) {
        deletePublicAsset(scene.imagePath);
        deletePublicAsset(scene.videoPath);
      }
      fs.rmSync(path.join(PROJECTS_DIR, project.id), { recursive: true, force: true });
    }

    let storageCleanupWarning: string | null = null;
    try {
      await deleteNocturneStorageObjects(storagePaths);
    } catch (storageError) {
      storageCleanupWarning = storageError instanceof Error ? storageError.message : "Cloud media cleanup could not be completed.";
      console.error("POST /api/projects/reset storage cleanup warning:", storageError);
    }

    res.json({
      ok: true,
      deletedProjectIds: existingProjects.map((project) => project.id),
      deletedCount: existingProjects.length,
      artistLockerPreserved: true,
      storageCleanupWarning,
    });
  } catch (err) {
    console.error("POST /api/projects/reset failed:", err);
    res.status(500).json({ error: "Failed to reset MV Studio projects. No Artist Locker characters were deleted." });
  }
});

app.delete("/api/projects/:id", async (req: Request, res: Response) => {
  try {
    const id = String(req.params.id);
    const existing = await prisma.project.findUnique({
      where: { id },
      include: { scenes: true },
    });
    if (!existing) {
      res.status(404).json({ error: "Project not found." });
      return;
    }
    await prisma.project.delete({ where: { id } });
    deletePublicAsset(existing.audioPath);
    deletePublicAsset(existing.vocalStemPath);
    deletePublicAsset(existing.finalVideoPath);
    for (const s of existing.scenes) {
      deletePublicAsset(s.imagePath);
      deletePublicAsset(s.videoPath);
    }
    fs.rmSync(path.join(PROJECTS_DIR, id), { recursive: true, force: true });
    res.json({ ok: true });
  } catch (err) {
    console.error("DELETE /api/projects/:id failed:", err);
    res.status(500).json({ error: "Failed to delete project." });
  }
});

app.post("/api/projects/:id/analyze-audio", uploadAudioTrack.single("file"), async (req: Request, res: Response) => {
  const id = String(req.params.id);
  const file = req.file;

  try {
    if (!file) {
      res.status(400).json({ error: "Please select an .mp3 or .wav audio file." });
      return;
    }

    const existing = await prisma.project.findUnique({ where: { id } });
    if (!existing) {
      if (fs.existsSync(file.path)) fs.unlinkSync(file.path);
      res.status(404).json({ error: "Project not found." });
      return;
    }

    const projectDir = path.join(PROJECTS_DIR, id);
    fs.mkdirSync(projectDir, { recursive: true });

    const targetSongPath = path.join(projectDir, "song.mp3");
    const ext = path.extname(file.originalname || file.filename).toLowerCase();

    if (ext === ".mp3") {
      fs.renameSync(file.path, targetSongPath);
    } else {
      // Convert .wav (or other audio) cleanly to public/projects/[projectId]/song.mp3
      await execFileAsync("ffmpeg", [
        "-y",
        "-i",
        file.path,
        "-vn",
        "-codec:a",
        "libmp3lame",
        "-b:a",
        "192k",
        targetSongPath,
      ]);
      if (fs.existsSync(file.path)) fs.unlinkSync(file.path);
    }

    const audioPath = `/projects/${id}/song.mp3`;
    await mirrorPublicAssetToSupabase(audioPath);

    // Persist song.mp3 immediately even before remote AI analysis
    const savedWithAudio = await prisma.project.update({
      where: { id },
      data: {
        audioPath,
        // When audio is uploaded into an existing untitled project, use the
        // uploaded song filename as its title. Never overwrite a chosen title.
        ...(existing.title.trim().toLowerCase() === "untitled music video"
          ? { title: path.basename(file.originalname || file.filename, path.extname(file.originalname || file.filename)).trim() || existing.title }
          : {}),
        status: "audio_uploaded",
      },
      include: {
        character: true,
        ...projectCastInclude,
        scenes: { orderBy: { orderIndex: "asc" } },
      },
    });

    if (!getModalWhisperConfig()) {
      res.status(400).json({
        error: `Song saved to public/projects/${id}/song.mp3, but Hugging Face Whisper is not connected. Add MODAL_WHISPER_URL and MODAL_WHISPER_API_TOKEN to the app environment settings.`,
        project: savedWithAudio,
      });
      return;
    }
    if (!getModalDemucsConfig()) {
      res.status(400).json({
        error: `Song saved to public/projects/${id}/song.mp3, but Modal Demucs is not connected. Add MODAL_DEMUCS_URL and MODAL_DEMUCS_API_TOKEN to the app environment settings.`,
        project: savedWithAudio,
      });
      return;
    }

    // Whisper large-v3 runs from Hugging Face on Modal; Demucs remains a separate Modal service.
    const [whisperData, vocalStemPath] = await Promise.all([
      transcribeWithModalWhisper(targetSongPath),
      separateVocalsWithModalDemucs(targetSongPath, projectDir),
    ]);

    const rawChunks = Array.isArray(whisperData.chunks) ? whisperData.chunks : [];
    const rawWords = Array.isArray(whisperData.words) ? whisperData.words : [];
    const normalizedWords = rawWords
      .map((word, sourceIndex) => ({
        text: String(word.text || "").trim(),
        startSec: Number(word.start),
        endSec: Number(word.end),
        sourceIndex,
      }))
      .filter((word) =>
        word.text.length > 0 &&
        Number.isFinite(word.startSec) &&
        Number.isFinite(word.endSec) &&
        word.startSec >= 0 &&
        word.endSec > word.startSec
      )
      .sort((a, b) => a.startSec - b.startSec || a.sourceIndex - b.sourceIndex)
      .map(({ sourceIndex: _sourceIndex, ...word }) => ({
        ...word,
        startSec: Number(word.startSec.toFixed(3)),
        endSec: Number(word.endSec.toFixed(3)),
      }));

    if (normalizedWords.length === 0) {
      throw new Error("Whisper did not return usable word-level timestamps. No estimated phrase timestamps were saved; retry audio analysis.");
    }
    for (let index = 1; index < normalizedWords.length; index++) {
      const previous = normalizedWords[index - 1];
      const current = normalizedWords[index];
      if (current.startSec !== previous.endSec) {
        throw new Error(
          `Whisper returned a timing gap or overlap before "${current.text}" (${previous.endSec.toFixed(3)}s to ${current.startSec.toFixed(3)}s). Audio analysis was stopped rather than saving an unreliable lyric timeline.`
        );
      }
    }

    // The Whisper worker supplies the exact word occurrences belonging to each
    // phrase. Do not re-select with inclusive overlap tests: those can attach a
    // boundary word to two adjacent phrases.
    const segments = rawChunks
      .map((chunk, idx) => {
        const text = String(chunk.text || "").trim();
        const chunkWords = Array.isArray(chunk.words)
          ? chunk.words.map((word) => ({
              text: String(word.text || "").trim(),
              startSec: Number(word.start),
              endSec: Number(word.end),
            })).filter((word) =>
              word.text.length > 0 &&
              Number.isFinite(word.startSec) &&
              Number.isFinite(word.endSec) &&
              word.endSec > word.startSec
            )
          : [];
        if (!text || chunkWords.length === 0) return null;
        return {
          orderIndex: idx,
          startSec: chunkWords[0].startSec,
          endSec: chunkWords[chunkWords.length - 1].endSec,
          text,
          words: chunkWords,
        };
      })
      .filter((segment): segment is NonNullable<typeof segment> => segment !== null)
      .map((segment, index) => ({ ...segment, orderIndex: index }));

    const segmentedWords = segments.flatMap((segment) => segment.words);
    const segmentedWordCount = segmentedWords.length;
    const wordSequenceMatches = segmentedWordCount === normalizedWords.length &&
      segmentedWords.every((word, index) =>
        word.text === normalizedWords[index].text &&
        Number(word.startSec.toFixed(3)) === normalizedWords[index].startSec &&
        Number(word.endSec.toFixed(3)) === normalizedWords[index].endSec
      );
    if (segments.length === 0 || !wordSequenceMatches) {
      throw new Error(
        `Whisper returned ${normalizedWords.length} word occurrences but the phrase segments did not preserve every occurrence exactly once (${segmentedWordCount} assigned). Audio analysis was stopped to prevent missing or duplicated lyric timing.`
      );
    }
    for (let index = 1; index < segments.length; index++) {
      if (segments[index].startSec !== segments[index - 1].endSec) {
        throw new Error("Whisper lyric segments are not sequential and contiguous. Audio analysis was stopped rather than saving duplicate or overlapping segment timestamps.");
      }
    }

    // Modal Demucs has already saved the isolated 44.1 kHz vocal stem in the project folder.
    const isolatedVocalStemPath = vocalStemPath || existing.vocalStemPath;

    const updatedProject = await prisma.project.update({
      where: { id },
      data: {
        audioPath,
        vocalStemPath: isolatedVocalStemPath,
        lyricsJson: JSON.stringify(segments),
        status: "analyzed",
      },
      include: {
        character: true,
        ...projectCastInclude,
        scenes: { orderBy: { orderIndex: "asc" } },
      },
    });

    res.json({ project: updatedProject, segments });
  } catch (err) {
    if (file?.path && fs.existsSync(file.path)) {
      try {
        fs.unlinkSync(file.path);
      } catch {
        // ignore cleanup
      }
    }
    console.error("POST /api/projects/:id/analyze-audio failed:", err);
    const message = err instanceof Error ? err.message : "Audio analysis failed.";
    res.status(500).json({ error: message });
  }
});

app.post("/api/projects/:id/audio", uploadAudioTrack.single("file"), async (req: Request, res: Response) => {
  try {
    const id = String(req.params.id);
    const file = req.file;
    const kind = req.body?.kind === "vocalStem" ? "vocalStem" : "audio";

    if (!file) {
      res.status(400).json({ error: "Please choose an audio file." });
      return;
    }

    const existing = await prisma.project.findUnique({ where: { id } });
    if (!existing) {
      deletePublicAsset(`/uploads/audio/${file.filename}`);
      res.status(404).json({ error: "Project not found." });
      return;
    }

    const relPath = `/uploads/audio/${file.filename}`;
    await mirrorPublicAssetToSupabase(relPath);
    if (kind === "vocalStem") {
      deletePublicAsset(existing.vocalStemPath);
    } else {
      deletePublicAsset(existing.audioPath);
    }

    const project = await prisma.project.update({
      where: { id },
      data: kind === "vocalStem" ? { vocalStemPath: relPath } : { audioPath: relPath },
      include: {
        character: true,
        ...projectCastInclude,
        scenes: { orderBy: { orderIndex: "asc" } },
      },
    });

    res.json({ project });
  } catch (err) {
    console.error("POST /api/projects/:id/audio failed:", err);
    res.status(500).json({ error: "Failed to upload audio track." });
  }
});

// Split lyrics into timed scenes (uses Gemini director breakdown if requested & configured, else clean deterministic split)
const SHOT_ROTATION = [
  "Wide Establishing",
  "Medium Close-Up",
  "Tracking Side Shot",
  "Low-Angle Hero",
  "Extreme Close-Up",
  "Silhouette Backlit",
];

const MOTION_ROTATION = [
  "Slow dolly push-in, subtle atmospheric haze",
  "Gentle handheld sway, shallow focus rack",
  "Smooth lateral tracking glide across stage lights",
  "Slow crane tilt up with rim light flare",
  "Intimate breathing push-in on vocal delivery",
  "Steady wide hold with slow camera drift",
];

app.post("/api/projects/:id/split-lyrics", async (req: Request, res: Response) => {
  try {
    const id = String(req.params.id);
    const project = await prisma.project.findUnique({
      where: { id },
      include: { character: true, ...projectCastInclude },
    });
    if (!project) {
      res.status(404).json({ error: "Project not found." });
      return;
    }

    const rawLyrics = String(req.body?.rawLyrics ?? project.rawLyrics ?? "").trim();
    const secPerScene = Math.max(2, Math.min(16, Number(req.body?.secPerScene) || 4));
    const useAiDirector = Boolean(req.body?.useAiDirector);
    const useWhisperTimestamps = Boolean(req.body?.useWhisperTimestamps);
    const scopeMode = req.body?.scopeMode === "section" ? "section" : "full";
    const sectionStartSec = Math.max(0, Number(req.body?.sectionStartSec) || 0);
    const sectionEndSec = Number(req.body?.sectionEndSec) || 0;

    type TimedWord = { text: string; startSec: number; endSec: number };
    let whisperSegments: Array<{ orderIndex: number; startSec: number; endSec: number; text: string; words?: TimedWord[] }> = [];
    try {
      const parsedJson = JSON.parse(project.lyricsJson || "[]");
      if (Array.isArray(parsedJson)) {
        whisperSegments = parsedJson
          .filter((item) => item && typeof item.text === "string" && item.text.trim().length > 0)
          .map((item) => ({
            orderIndex: Number(item.orderIndex) || 0,
            startSec: Number(item.startSec) || 0,
            endSec: Number(item.endSec) || 0,
            text: String(item.text).trim(),
            words: Array.isArray(item.words)
              ? item.words.map((word: any) => ({
                  text: String(word.text || "").trim(),
                  startSec: Number(word.startSec ?? word.start ?? 0),
                  endSec: Number(word.endSec ?? word.end ?? 0),
                })).filter((word: TimedWord) =>
                  word.text.length > 0 && Number.isFinite(word.startSec) &&
                  Number.isFinite(word.endSec) && word.endSec > word.startSec
                )
              : [],
          }));
      }
    } catch {
      whisperSegments = [];
    }

    const filteredWhisperSegments =
      scopeMode === "section" && sectionEndSec > sectionStartSec
        ? whisperSegments.filter(
            (seg) => Number(seg.endSec) > sectionStartSec && Number(seg.startSec) < sectionEndSec
          )
        : whisperSegments;

    const lines =
      useWhisperTimestamps && filteredWhisperSegments.length > 0
        ? filteredWhisperSegments.map((s) => s.text.trim())
        : rawLyrics
            .split(/\r?\n/)
            .map((l) => l.trim())
            .filter((l) => l.length > 0);

    if (lines.length === 0) {
      res.status(400).json({ error: "Enter at least one lyric line or run Whisper audio analysis first." });
      return;
    }

    const artistPrefix = project.character
      ? `${project.character.name} (${project.character.visualPrompt})`
      : "Performing vocalist";
    const conceptSuffix = project.concept ? `, ${project.concept}` : ", moody cinematic music video lighting";

    let draftedScenes: Array<{
      lyricSegment: string;
      shotType: string;
      imagePrompt: string;
      motionPrompt: string;
      durationSec: number;
    }> = [];

    const geminiKey = getGeminiKey();
    if (useAiDirector && geminiKey) {
      try {
        const ai = new GoogleGenAI({ apiKey: geminiKey });
        const prompt = `You are an expert music video director. Study the COMPLETE lyric sequence below and develop a visually coherent storyboard with up to 16 scenes. You may combine multiple lyric lines into one scene when that creates a stronger visual idea. Do not omit later verses, hooks, bridges, or outros. The scene concepts, visual metaphors, emotional progression, shot choices, and transitions are your creative decisions; do not let timestamp boundaries dictate the story.
Artist: ${artistPrefix}
Concept: ${project.concept || "Moody nocturnal music video"}
Lyrics lines (complete song sequence):
${lines.map((l, i) => `${i + 1}. ${l}`).join("\n")}

Return a JSON array where each element has:
- lyricSegment (string)
- shotType: return exactly "lipsync" ONLY for a close-up, medium-close-up, or extreme-close-up where one artist's face fills most of the frame and the mouth is clearly visible; return exactly "broll" for every other composition.
- imagePrompt (rich cinematic image prompt featuring the artist and scene mood, 1-2 sentences; explicitly state the framing)
LIP-SYNC GATING IS STRICT and applies in every video mode, including Performance: wide shots, establishing shots, full-body shots, group shots, backup-singer group shots, silhouettes, tracking side shots, and over-the-shoulder shots MUST be "broll". Only an intimate single-face close-up with the mouth clearly visible may be "lipsync". Never choose lipsync merely because the artist is performing or singing.
- motionPrompt (camera movement note, under 12 words)
- durationSec (number between 3 and 6)`;

        const aiResp = await ai.models.generateContent({
          model: "gemini-2.5-flash",
          contents: prompt,
          config: { responseMimeType: "application/json" },
        });

        const parsed = JSON.parse(aiResp.text || "[]");
        if (Array.isArray(parsed) && parsed.length > 0) {
          draftedScenes = parsed.map((item, idx) => ({
            lyricSegment: String(item.lyricSegment || lines[idx] || ""),
            shotType: (() => {
              const framing = String(item.shotType || "").toLowerCase();
              const imagePrompt = String(item.imagePrompt || "").toLowerCase();
              const excluded = /(wide|full[- ]?body|group|over[- ]the[- ]shoulder|establishing|tracking side|silhouette)/i.test(`${framing} ${imagePrompt}`);
              const closeUp = /(medium[- ]close[- ]up|extreme[- ]close[- ]up|close[- ]up|closeup)/i.test(framing) ||
                (framing === "lipsync" && /(face.{0,30}(fills|filling)|mouth.{0,30}(visible|frame)|close[- ]?up)/i.test(imagePrompt));
              return closeUp && !excluded ? "lipsync" : "broll";
            })(),
            imagePrompt: String(item.imagePrompt || `${artistPrefix}, ${lines[idx] || ""}${conceptSuffix}`),
            motionPrompt: String(item.motionPrompt || MOTION_ROTATION[idx % MOTION_ROTATION.length]),
            durationSec: Math.max(2, Math.min(12, Number(item.durationSec) || secPerScene)),
          }));
        }
      } catch (aiErr) {
        console.warn("Gemini storyboard fallback to deterministic split:", aiErr);
      }
    }

    if (draftedScenes.length === 0) {
      draftedScenes = lines.map((line, idx) => {
        const shotType = SHOT_ROTATION[idx % SHOT_ROTATION.length];
        return {
          lyricSegment: line,
          shotType: /(medium[- ]close[- ]up|extreme[- ]close[- ]up)/i.test(shotType) ? "lipsync" : "broll",
          imagePrompt: `${shotType} shot of ${artistPrefix} performing "${line}"${conceptSuffix}, 35mm anamorphic cinema still`,
          motionPrompt: MOTION_ROTATION[idx % MOTION_ROTATION.length],
          durationSec: secPerScene,
        };
      });
    }

    // Replace existing scenes cleanly
    const existingScenes = await prisma.scene.findMany({ where: { projectId: id } });
    for (const s of existingScenes) {
      deletePublicAsset(s.imagePath);
      deletePublicAsset(s.videoPath);
    }
    await prisma.scene.deleteMany({ where: { projectId: id } });

    let cursor = scopeMode === "section" ? sectionStartSec : 0;
    const lyricsTimeline: Array<{ orderIndex: number; startSec: number; endSec: number; text: string }> = [];

    // The imported audio's Whisper word timings are the one canonical timing pass.
    // The director creates scenes independently; only after the creative breakdown
    // do we map those scenes, in sequence, onto the existing timed words. This
    // avoids a second transcription and avoids assuming scene N == phrase N.
    const canonicalTimedWords: TimedWord[] = useWhisperTimestamps
      ? filteredWhisperSegments.flatMap((segment) => segment.words || [])
          .filter((word) =>
            scopeMode !== "section" ||
            sectionEndSec <= sectionStartSec ||
            (word.endSec > sectionStartSec && word.startSec < sectionEndSec)
          )
          .map((word) => ({
            ...word,
            startSec: scopeMode === "section" && sectionEndSec > sectionStartSec
              ? Math.max(word.startSec, sectionStartSec)
              : word.startSec,
            endSec: scopeMode === "section" && sectionEndSec > sectionStartSec
              ? Math.min(word.endSec, sectionEndSec)
              : word.endSec,
          }))
          .filter((word) => word.endSec > word.startSec)
          .sort((a, b) => a.startSec - b.startSec || a.endSec - b.endSec)
      : [];
    // Never create more timed scenes than there are distinct timing units.
    // Otherwise later scenes would be forced to reuse the final word/phrase.
    const timingUnitCount = canonicalTimedWords.length || filteredWhisperSegments.length;
    if (useWhisperTimestamps && timingUnitCount > 0 && draftedScenes.length > timingUnitCount) {
      const keptScenes = draftedScenes.slice(0, timingUnitCount);
      const overflowLyrics = draftedScenes
        .slice(timingUnitCount)
        .map((scene) => String(scene.lyricSegment || "").trim())
        .filter(Boolean);
      const lastScene = keptScenes[keptScenes.length - 1];
      lastScene.lyricSegment = [lastScene.lyricSegment, ...overflowLyrics].filter(Boolean).join(" / ");
      draftedScenes = keptScenes;
    }

    const sceneWordWeights = draftedScenes.map((scene) =>
      Math.max(1, String(scene.lyricSegment || "").trim().split(/\s+/).filter(Boolean).length)
    );
    const totalSceneWeight = sceneWordWeights.reduce((sum, weight) => sum + weight, 0);
    let assignedWordCount = 0;
    let assignedSegmentCount = 0;

    for (let i = 0; i < draftedScenes.length; i++) {
      const item = draftedScenes[i];
      let startSec: number;
      let endSec: number;

      if (useWhisperTimestamps && canonicalTimedWords.length > 0) {
        const startWordIndex = assignedWordCount;
        const remainingWords = canonicalTimedWords.length - startWordIndex;
        const remainingScenes = draftedScenes.length - i;
        const proposedCount = i === draftedScenes.length - 1
          ? remainingWords
          : Math.max(1, Math.round(canonicalTimedWords.length * sceneWordWeights[i] / totalSceneWeight));
        const wordCount = Math.min(remainingWords - Math.max(0, remainingScenes - 1), proposedCount);
        const endWordIndex = Math.min(canonicalTimedWords.length - 1, startWordIndex + Math.max(1, wordCount) - 1);
        const firstWord = canonicalTimedWords[Math.min(startWordIndex, canonicalTimedWords.length - 1)];
        const lastWord = canonicalTimedWords[endWordIndex];
        startSec = firstWord.startSec;
        endSec = lastWord.endSec;
        assignedWordCount = endWordIndex + 1;
      } else if (useWhisperTimestamps && filteredWhisperSegments.length > 0) {
        // Legacy phrase-only records have no word timings. Group their existing
        // intervals proportionally across director scenes without re-running ASR.
        const remaining = filteredWhisperSegments.length - assignedSegmentCount;
        const remainingScenes = draftedScenes.length - i;
        const proposed = i === draftedScenes.length - 1
          ? remaining
          : Math.max(1, Math.round(filteredWhisperSegments.length * sceneWordWeights[i] / totalSceneWeight));
        const count = Math.min(remaining - Math.max(0, remainingScenes - 1), proposed);
        const first = filteredWhisperSegments[assignedSegmentCount];
        const last = filteredWhisperSegments[Math.min(filteredWhisperSegments.length - 1, assignedSegmentCount + Math.max(1, count) - 1)];
        startSec = Number(first.startSec);
        endSec = Number(last.endSec);
        assignedSegmentCount += Math.max(1, count);
      } else {
        startSec = Number(cursor.toFixed(1));
        endSec = Number((cursor + item.durationSec).toFixed(1));
      }
      if (scopeMode === "section" && sectionEndSec > sectionStartSec) {
        startSec = Math.max(sectionStartSec, startSec);
        endSec = Math.min(sectionEndSec, Math.max(startSec + 0.1, endSec));
      }
      cursor = endSec;

      lyricsTimeline.push({
        orderIndex: i,
        startSec,
        endSec,
        text: item.lyricSegment,
      });

      await prisma.scene.create({
        data: {
          projectId: id,
          orderIndex: i,
          startSec,
          endSec,
          lyricSegment: item.lyricSegment,
          shotType: item.shotType,
          imagePrompt: item.imagePrompt,
          motionPrompt: item.motionPrompt,
          status: "pending",
        },
      });
    }

    const updated = await prisma.project.update({
      where: { id },
      data: {
        rawLyrics: rawLyrics || project.rawLyrics,
        lyricsJson: useWhisperTimestamps && whisperSegments.length > 0 ? project.lyricsJson : JSON.stringify(lyricsTimeline),
        status: "storyboarded",
      },
      include: {
        character: true,
        ...projectCastInclude,
        scenes: { orderBy: { orderIndex: "asc" } },
      },
    });

    res.json({ project: updated });
  } catch (err) {
    console.error("POST /api/projects/:id/split-lyrics failed:", err);
    res.status(500).json({ error: "Failed to build scenes from lyrics." });
  }
});

// ---------- AI Director Storyboard (OpenAI GPT-4o Structured JSON) ----------
const DIRECTOR_FRAMINGS = ["Wide", "Close-Up", "Medium Close-Up", "Low Angle", "Tracking"];

const MUSIC_VIDEO_TYPE_DIRECTIONS: Record<MusicVideoType, string> = {
  narrative:
    "Style: Narrative + Performance. Blend cinematic story B-roll scenes (around 60%) with emotional lip-synced vocal performance shots on choruses and key hooks (around 40%).",
  performance:
    "Style: Performance-forward. Keep the artist front-and-center in studio, spotlight, or concert setups, but obey the strict framing-based lip-sync gate: only face-filling close-ups may be lipsync; wide, full-body, group, and over-the-shoulder performance coverage is always broll.",
  visualizer:
    "Style: Cinematic B-Roll / Visualizer. Focus heavily on atmospheric visual storytelling, mood, and environmental metaphors (`shotType: 'broll'` for ~85-90% of shots, saving `lipsync` only for 1-2 peak chorus moments).",
  hype:
    "Style: High-Energy Rap / Dance Cut. Emphasize bold low-angle hero framing, rapid kinetic energy, hard-source stage strobes, sodium-amber practicals, direct-flash highlights, confident lip-sync hooks (`lipsync` on chorus/hook), and punchy kinetic B-roll.",
  retro:
    "Style: Retro 90s VHS / Analog Film. Warm halation, nostalgic 35mm film grain, candid late-night locations, intimate camcorder/stage textures, balancing soulful lip-sync and vintage B-roll.",
};

app.post("/api/projects/:id/generate-storyboard", async (req: Request, res: Response) => {
  const id = String(req.params.id);

  try {
    const openAiKey = getOpenAiKey();
    if (!openAiKey) {
      res.status(400).json({
        error: "OPENAI_API_KEY is not configured. Add OPENAI_API_KEY in Render Secrets to run the GPT-4o AI Director.",
      });
      return;
    }

    const existingProject = await prisma.project.findUnique({
      where: { id },
      include: { character: true, ...projectCastInclude },
    });
    if (!existingProject) {
      res.status(404).json({ error: "Project not found." });
      return;
    }

    const rawLyrics = String(req.body?.rawLyrics ?? existingProject.rawLyrics ?? "").trim();
    const concept = String(req.body?.concept ?? existingProject.concept ?? "").trim();
    const nextTitle = req.body?.title !== undefined ? String(req.body.title).trim() || existingProject.title : existingProject.title;
    const nextAspectRatio =
      req.body?.aspectRatio !== undefined && ["16:9", "9:16", "1:1"].includes(req.body.aspectRatio)
        ? String(req.body.aspectRatio)
        : existingProject.aspectRatio;
    const nextVideoType =
      req.body?.videoType !== undefined
        ? normalizeVideoType(req.body.videoType)
        : normalizeVideoType(existingProject.videoType);
    const nextVisualStyle = normalizeVideoStyle(req.body?.visualStyle ?? existingProject.visualStyle);
    const nextCastMembers = req.body?.castMembers !== undefined
      ? normalizeCastInput(req.body.castMembers, req.body?.characterId)
      : (existingProject.castMembers || []).map((entry: any) => ({
          artistId: entry.artistId, role: entry.role, appearanceNotes: entry.appearanceNotes, sortOrder: entry.sortOrder,
        }));
    const nextCharacterId = nextCastMembers[0]?.artistId || (
      req.body?.characterId !== undefined
        ? (req.body.characterId ? String(req.body.characterId) : null)
        : existingProject.characterId
    );

    const project = await prisma.project.update({
      where: { id },
      data: {
        title: nextTitle,
        concept,
        rawLyrics,
        aspectRatio: nextAspectRatio,
        videoType: nextVideoType,
        visualStyle: nextVisualStyle,
        characterId: nextCharacterId,
        castMembers: { deleteMany: {}, create: nextCastMembers },
      },
      include: { character: true, ...projectCastInclude },
    });

    let whisperSegments: Array<{
      startSec: number;
      endSec: number;
      text: string;
      words?: Array<{ text: string; startSec: number; endSec: number }>;
    }> = [];
    try {
      const parsed = JSON.parse(project.lyricsJson || "[]");
      if (Array.isArray(parsed)) {
        whisperSegments = parsed.filter((item) => item && typeof item.text === "string");
      }
    } catch {
      whisperSegments = [];
    }

    const timestampedWords = whisperSegments.flatMap((segment) => {
      if (Array.isArray(segment.words) && segment.words.length > 0) {
        return segment.words.map((word) => ({
          text: String(word.text || "").trim(),
          startSec: Number(word.startSec),
          endSec: Number(word.endSec),
        }));
      }
      // Backward compatibility for projects transcribed before word timestamps
      // were stored: retain the old phrase's timing rather than losing lyrics.
      return [{
        text: String(segment.text || "").trim(),
        startSec: Number(segment.startSec),
        endSec: Number(segment.endSec),
      }];
    }).filter((word) =>
      word.text.length > 0 &&
      Number.isFinite(word.startSec) &&
      Number.isFinite(word.endSec) &&
      word.endSec >= word.startSec
    ).sort((a, b) => a.startSec - b.startSec);

    const audioDuration = await getAudioDurationSec(project.audioPath);
    const whisperEnd =
      whisperSegments.length > 0 ? Math.max(...whisperSegments.map((s) => Number(s.endSec) || 0)) : 0;
    const songDurationSec = Number(Math.max(12, audioDuration || whisperEnd || 36).toFixed(1));

    const scopeMode = req.body?.scopeMode === "section" ? "section" : "full";
    const rangeStart =
      scopeMode === "section"
        ? Number(Math.max(0, Math.min(songDurationSec - 4, Number(req.body?.sectionStartSec) || 0)).toFixed(1))
        : 0;
    const requestedEnd = Number(req.body?.sectionEndSec);
    const rangeEnd =
      scopeMode === "section"
        ? Number(
            Math.min(
              songDurationSec,
              Math.max(rangeStart + 4, Number.isFinite(requestedEnd) && requestedEnd > 0 ? requestedEnd : rangeStart + 30)
            ).toFixed(1)
          )
        : songDurationSec;

    const targetSpanSec = Number((rangeEnd - rangeStart).toFixed(1));
    const openai = new OpenAI({ apiKey: openAiKey });

    // Split selected range (or full song) into ~45s windows run in parallel
    const WINDOW_SEC = 45;
    const windows: Array<{ index: number; start: number; end: number }> = [];
    if (targetSpanSec <= 55) {
      windows.push({ index: 0, start: rangeStart, end: rangeEnd });
    } else {
      let wStart = rangeStart;
      let idx = 0;
      while (wStart < rangeEnd - 1) {
        const remaining = rangeEnd - wStart;
        const wEnd = remaining <= 55 ? rangeEnd : Number((wStart + WINDOW_SEC).toFixed(1));
        windows.push({ index: idx, start: wStart, end: wEnd });
        wStart = wEnd;
        idx += 1;
      }
    }

    const storyboardSchema = {
      name: "music_video_storyboard",
      strict: true,
      schema: {
        type: "object",
        additionalProperties: false,
        required: ["scenes"],
        properties: {
          scenes: {
            type: "array",
            items: {
              type: "object",
              additionalProperties: false,
              required: [
                "startSec",
                "endSec",
                "lyricSegment",
                "shotType",
                "framing",
                "imagePrompt",
                "motionPrompt",
                "castArtistIds",
              ],
              properties: {
                startSec: { type: "number" },
                endSec: { type: "number" },
                lyricSegment: { type: "string" },
                shotType: { type: "string", enum: ["lipsync", "broll"] },
                framing: { type: "string", enum: ["Wide", "Close-Up", "Medium Close-Up", "Low Angle", "Tracking"] },
                imagePrompt: { type: "string" },
                motionPrompt: { type: "string" },
                castArtistIds: { type: "array", items: { type: "string" }, maxItems: 4 },
              },
            },
          },
        },
      },
    } as const;

    const castProfiles = (project.castMembers || []).length
      ? project.castMembers.map((entry: any) => ({
          artistId: entry.artistId, name: entry.artist.name, role: entry.role,
          physicalDescription: entry.artist.visualPrompt,
          outfitLock: entry.appearanceNotes || "Preserve the artist's reference portrait styling.",
          referenceImageUrl: entry.artist.refImagePath, sortOrder: entry.sortOrder,
        }))
      : project.character
        ? [{ artistId: project.character.id, name: project.character.name, role: "Lead Vocalist",
             physicalDescription: project.character.visualPrompt, outfitLock: "Preserve reference portrait styling.",
             referenceImageUrl: project.character.refImagePath, sortOrder: 1 }]
        : [];
    const charProfile = castProfiles[0]
      ? { ...castProfiles[0], visualPrompt: castProfiles[0].physicalDescription }
      : { name: "Lead Vocalist", visualPrompt: "Expressive performing singer in stylish evening wardrobe" };

    const visualStylePreset = getVideoStyle(nextVisualStyle);
    const visualStyleGuidance = "Visual aesthetic: " + visualStylePreset.name + ". " + visualStylePreset.description + " Best for: " + visualStylePreset.bestFor + ". Apply these modifiers consistently: " + visualStylePreset.modifiers + ". The user's concrete visual concept and lyric-specific actions remain the story authority; the style must not replace requested subjects, settings, characters, or events.";
    const styleGuidance = MUSIC_VIDEO_TYPE_DIRECTIONS[nextVideoType];

    const shotWindowsByWindow = windows.map((win) => {
      const winDur = win.end - win.start;
      const targetShots = Math.max(1, Math.round(winDur / 4.5));
      return Array.from({ length: targetShots }, (_, shotIndex) => {
        const startSec = Number((win.start + (winDur * shotIndex) / targetShots).toFixed(3));
        const endSec = Number((win.start + (winDur * (shotIndex + 1)) / targetShots).toFixed(3));
        const lyricSegment = timestampedWords
          .filter((word) => {
            // Assign a word to exactly one shot even when its timestamp crosses
            // a shot boundary.
            const midpoint = (word.startSec + word.endSec) / 2;
            return midpoint >= startSec && midpoint < endSec;
          })
          .map((word) => word.text)
          .join(" ")
          .trim();
        return {
          startSec,
          endSec,
          lyricSegment: lyricSegment || "Instrumental performance",
        };
      });
    });
    const allShotWindows = shotWindowsByWindow.flat();

    const chunkResults = await Promise.all(
      windows.map(async (win) => {
        const shotWindows = shotWindowsByWindow[win.index] || [];
        const targetShots = shotWindows.length;
        const localSegments = whisperSegments.filter(
          (seg) => Number(seg.endSec) > win.start && Number(seg.startSec) < win.end
        );

        const systemPrompt = `You are an award-winning, bold music-video cinematographer and lyric-first visual storyteller directing Act ${win.index + 1} of ${windows.length} (${win.start}s-${win.end}s of a ${songDurationSec}s song).
${styleGuidance}
${visualStyleGuidance}

DIRECTOR'S BRIEF
Create exactly ${targetShots} shots. The supplied shotWindows are authoritative: use each shot's exact startSec, endSec, and lyricSegment. They are consecutive, cover the complete act, and have no gaps.
For EVERY shot, translate the exact words sung in that timestamp window into a literal, filmable visual idea. Identify the lyrics' concrete nouns, verbs, objects, places, relationships, stakes, and emotional temperature; show those specific things happening on screen. Do not merely restate the mood. Do not recycle the same generic performance scene. If a shot window contains words, its lyricSegment must contain those exact words in their original order. Use "Instrumental performance" only when the supplied shot window has no words.

VISUAL CONCEPT
Use the user's Visual Concept when it is non-empty. If it is blank, invent a distinctive concept from the song title, artist description, music-video style, and the actual lyrics. Do NOT default to a nocturnal city, alley, street, club, or generic cinematic mood. Make each scene's location and visual metaphor earn its place from the lyric.

HARD BANS
Never use or paraphrase these tired AI-video clichés: "dimly lit urban alley", "wet cobblestones", "neon lights", "contemplative expression", "standing in the dim light", "static position", or "gently swaying". Also avoid generic rain-soaked streets, anonymous smoke-filled rooms, random city skylines, empty staring, and vague "cinematic atmosphere" in place of a lyric-specific event.

SHOT VARIETY — REQUIRED AND ENFORCED:
Use all five framing values across the storyboard. Rotate between Wide, Close-Up, Medium Close-Up, Low Angle, and Tracking. Do not use the same framing in adjacent scenes. Make each composition unmistakably different:
- Wide: environment-scale composition with the artist small in the frame or a strong establishing view.
- Close-Up: either a tight artist face for lip-sync OR a lyric-specific object/detail insert for B-roll.
- Medium Close-Up: one artist from upper chest upward, face and mouth clearly readable for lip-sync.
- Low Angle: forceful low-hero perspective with a distinct physical gesture or action.
- Tracking: kinetic lateral or forward-moving composition with foreground parallax.
Never repeat the same shot scale, composition, setting, lighting setup, or central action in adjacent shots. The application validates and corrects adjacent framing repeats.

LIP-SYNC SHOTS — REQUIRED WHEN VOCALS ARE PRESENT:
For narrative, performance, hype, and retro videos, make approximately one out of every three eligible vocal scenes a lip-sync performance, prioritizing chorus, hook, and emotionally important lyric moments. Visualizer videos should use mostly B-roll, with 1–2 lip-sync shots at peak chorus moments. Instrumental scenes must be B-roll.
A lip-sync scene MUST use Close-Up or Medium Close-Up, show exactly one assigned lead/featured artist's face prominently, and keep the mouth unobstructed and clearly visible for accurate lip animation. Assign that artist's castArtistId. Do not label wide, full-body, group, silhouette, tracking, or over-the-shoulder compositions as lip-sync. For B-roll, use a meaningful lyric-specific object, location, action, or environmental metaphor rather than another generic performance angle.

MOTIVATED LIGHT AND CAMERA
Choose lighting that dramatizes the actual lyric: headlights cutting through dust or smoke, sodium-vapor amber against cold steel blue, harsh direct flash, welding sparks, dashboard glow, hard noon sun, projector flicker, sunrise edge light, or another motivated source. Do not use neon.
For B-roll motionPrompt, write specific kinetic camera choreography: crash zooms, whip pans, low-angle tracking pushes, fast orbit reveals, handheld impact shake, snap reframes, or aggressive rack-focus moves, tied to the action in the lyric. For lipsync shots, keep the artist's face and upper body cleanly framed and readable; use controlled dolly or restrained push with stable facial framing, never chaotic shake across the mouth.
Each imagePrompt describes a single coherent still frame: artist/subject identity, lyric-specific action and objects, wardrobe, motivated lighting, environment, composition, and tactile film detail. Do not put camera-motion instructions in imagePrompt. Each motionPrompt describes movement only.

MULTI-ARTIST CAST LOCK — ABSOLUTE:
Use only the supplied cast profiles. For every shot, return castArtistIds containing the exact artistId values for every cast member visibly appearing in that shot. Assign Lead Vocalist to main verses and choruses; Featured Artist to their feature/rap verse; Backup Vocalists to group/wide stage shots or backing-vocal moments; Co-Star / Love Interest only where lyrics and story call for them. A shot may include multiple IDs. Never invent, merge, swap, or duplicate identities. Every imagePrompt MUST name each appearing artist exactly, state their assigned role, physical description, and exact outfit lock. Preserve each artist's distinct face, hair, body, and wardrobe in every shot. If no artist should appear, return an empty castArtistIds array and describe a non-performer visual.

Return the exact JSON schema requested. Do not add keys, markdown, commentary, or prose.`;

        const userPayload = {
          songTitle: project.title,
          artistDescription: charProfile.visualPrompt,
          artist: charProfile,
          castMembers: castProfiles,
          musicVideoStyle: nextVideoType,
          musicVideoStyleGuidance: styleGuidance,
          aspectRatio: project.aspectRatio,
          scopeMode,
          windowStartSec: win.start,
          windowEndSec: win.end,
          targetShotCount: targetShots,
          visualConcept: concept || null,
          fullRawLyrics: rawLyrics || null,
          shotWindows,
          windowWhisperSegments: localSegments,
        };

        const completion = await openai.chat.completions.create({
          model: "gpt-4o",
          temperature: 0.7,
          max_tokens: 4096,
          messages: [
            { role: "system", content: systemPrompt },
            { role: "user", content: JSON.stringify(userPayload) },
          ],
          response_format: {
            type: "json_schema",
            json_schema: storyboardSchema,
          },
        });

        const content = completion.choices[0]?.message?.content;
        if (!content) {
          throw new Error(`GPT-4o returned empty content for segment ${win.start}s-${win.end}s.`);
        }
        const parsed = JSON.parse(content) as {
          scenes?: Array<{
            startSec: number;
            endSec: number;
            lyricSegment: string;
            shotType: "lipsync" | "broll";
            framing: string;
            imagePrompt: string;
            motionPrompt: string;
            castArtistIds: string[];
          }>;
        };
        return Array.isArray(parsed.scenes) ? parsed.scenes : [];
      })
    );

    const rawScenes = chunkResults.flat();
    if (rawScenes.length === 0) {
      throw new Error("GPT-4o did not return any storyboard scenes.");
    }

    // Preserve the user's existing storyboard when generating a section.
    // Full-song generation intentionally replaces the entire storyboard; section
    // generation replaces only scenes that overlap the selected time range.
    const existingScenes = await prisma.scene.findMany({
      where: { projectId: id },
      orderBy: { orderIndex: "asc" },
    });
    if (scopeMode === "section") {
      const overlappingScenes = existingScenes.filter(
        (scene) => Number(scene.startSec) < rangeEnd && Number(scene.endSec) > rangeStart
      );
      for (const scene of overlappingScenes) {
        deletePublicAsset(scene.imagePath);
        deletePublicAsset(scene.videoPath);
      }
      if (overlappingScenes.length > 0) {
        await prisma.scene.deleteMany({
          where: { id: { in: overlappingScenes.map((scene) => scene.id) } },
        });
      }
    } else {
      for (const scene of existingScenes) {
        deletePublicAsset(scene.imagePath);
        deletePublicAsset(scene.videoPath);
      }
      await prisma.scene.deleteMany({ where: { projectId: id } });
    }

    const retainedScenes = scopeMode === "section"
      ? existingScenes.filter((scene) =>
          Number(scene.endSec) <= rangeStart || Number(scene.startSec) >= rangeEnd
        )
      : [];
    let nextOrderIndex = retainedScenes.reduce(
      (max, scene) => Math.max(max, scene.orderIndex), -1
    ) + 1;
    let cursor = rangeStart;
    let previousFraming: string | null = null;
    for (let i = 0; i < rawScenes.length; i++) {
      const item = rawScenes[i];
      const plannedWindow = allShotWindows[i];
      const rawDur = Number(item.endSec) - Number(item.startSec);
      const fallbackDuration = Number(Math.min(5.5, Math.max(4.0, Number.isFinite(rawDur) ? rawDur : 4.5)).toFixed(2));
      const startSec = Number((plannedWindow?.startSec ?? cursor).toFixed(2));
      const endSec = Number((plannedWindow?.endSec ?? (startSec + fallbackDuration)).toFixed(2));
      cursor = endSec;

      const lyricForShot = String(plannedWindow?.lyricSegment || item.lyricSegment || "").trim();
      const isInstrumental = !lyricForShot || /^(instrumental performance|instrumental)$/i.test(lyricForShot);
      const forcedVocalLipSync = nextVideoType !== "visualizer" && !isInstrumental &&
        castProfiles.length > 0 && i % 3 === 1;
      const modelAssignedCastIds = Array.isArray(item.castArtistIds)
        ? item.castArtistIds.filter((artistId) => castProfiles.some((cast: any) => cast.artistId === artistId)).slice(0, 4)
        : [];
      const assignedCastIds = modelAssignedCastIds.length > 0
        ? modelAssignedCastIds
        : ((item.shotType === "lipsync" || forcedVocalLipSync) && castProfiles[0]
          ? [castProfiles[0].artistId]
          : []);
      const hasAssignedArtist = assignedCastIds.length > 0;
      const requestedLipSync = (item.shotType === "lipsync" || forcedVocalLipSync) &&
        hasAssignedArtist && !isInstrumental;
      const rawFraming = String(item.framing || "");
      const lipSyncFramings = ["Close-Up", "Medium Close-Up"];
      const brollFramings = ["Wide", "Low Angle", "Tracking", "Close-Up"];
      const framingOptions = requestedLipSync ? lipSyncFramings : brollFramings;
      let framing = framingOptions.includes(rawFraming) ? rawFraming : framingOptions[i % framingOptions.length];
      if (framing === previousFraming) {
        framing = framingOptions.find((candidate) => candidate !== previousFraming) || framing;
      }
      previousFraming = framing;
      const shotType = requestedLipSync && lipSyncFramings.includes(framing) ? "lipsync" : "broll";
      const enforcedCastLock = assignedCastIds.map((artistId) => {
        const cast: any = castProfiles.find((entry: any) => entry.artistId === artistId);
        return cast ? cast.name + " (" + cast.role + "); physical description: " + cast.physicalDescription +
          "; exact outfit lock: " + cast.outfitLock : "";
      }).filter(Boolean).join(" | ");
      const lipSyncCompositionLock = shotType === "lipsync"
        ? " LIP-SYNC COMPOSITION LOCK — single assigned artist only, tight face-dominant " + framing +
          ", face turned visibly toward camera, unobstructed mouth clearly visible, lips fully inside frame, no group members, no wide/full-body composition. This close facial composition overrides any conflicting composition wording above."
        : "";
      const enforcedImagePrompt = String(item.imagePrompt || "").trim() + lipSyncCompositionLock +
        (enforcedCastLock ? " CAST IDENTITY AND WARDROBE LOCK — " + enforcedCastLock +
          ". Keep each named artist's face, hair, body, and outfit distinct and unchanged; never swap identities or wardrobe." : "");
      const motionText = String(item.motionPrompt || "").trim();
      const motionWithFraming = motionText.toLowerCase().includes(framing.toLowerCase())
        ? motionText
        : `${framing} framing — ${motionText}`;

      await prisma.scene.create({
        data: {
          projectId: id,
          orderIndex: nextOrderIndex++,
          startSec,
          endSec,
          // Use word timestamps for the actual shot window, not GPT's paraphrase
          // or an entire multi-minute Whisper segment.
          lyricSegment: plannedWindow?.lyricSegment || "Instrumental performance",
          shotType,
          imagePrompt: enforcedImagePrompt,
          motionPrompt: motionWithFraming,
          castArtistIds: JSON.stringify(assignedCastIds),
          status: "pending",
        },
      });
    }

    // Re-index the merged timeline chronologically so existing and new
    // section shots remain in a stable playback order.
    if (scopeMode === "section") {
      const mergedScenes = await prisma.scene.findMany({
        where: { projectId: id },
        orderBy: [{ startSec: "asc" }, { endSec: "asc" }],
      });
      for (let index = 0; index < mergedScenes.length; index++) {
        if (mergedScenes[index].orderIndex !== index) {
          await prisma.scene.update({
            where: { id: mergedScenes[index].id },
            data: { orderIndex: index },
          });
        }
      }
    }

    const updated = await prisma.project.update({
      where: { id },
      data: {
        status: "storyboarded",
      },
      include: {
        character: true,
        ...projectCastInclude,
        scenes: { orderBy: { orderIndex: "asc" } },
      },
    });

    res.json({ project: updated });
  } catch (err) {
    console.error("POST /api/projects/:id/generate-storyboard failed:", err);
    const message = err instanceof Error ? err.message : "Failed to generate OpenAI GPT-4o AI Director storyboard.";
    res.status(500).json({ error: message });
  }
});

async function generateSceneWithProjectCast(params: {
  projectId: string;
  orderIndex: number;
  aspectRatio: string;
  imagePrompt: string;
  lyricSegment: string;
  castMembers: Array<{
    artistId: string; role: string; appearanceNotes: string | null;
    artist: { id: string; name: string; visualPrompt: string; refImagePath: string };
  }>;
  castArtistIds: string;
  legacyArtist?: { id: string; name: string; visualPrompt: string; refImagePath: string } | null;
}): Promise<string> {
  const members = params.castMembers.length ? params.castMembers : params.legacyArtist ? [{
    artistId: params.legacyArtist.id, role: "Lead Vocalist", appearanceNotes: null, artist: params.legacyArtist,
  }] : [];
  let ids: string[] = [];
  try { ids = JSON.parse(params.castArtistIds || "[]"); } catch { ids = []; }
  if (!ids.length && members.length) ids = [members[0].artistId];
  const appearing = ids.map((id) => members.find((entry) => entry.artistId === id)).filter(Boolean) as typeof members;
  const primary = appearing[0] || members[0];
  const lockedVisuals = appearing.map((entry) =>
    entry.artist.name + " — " + entry.role + ". Physical identity: " + entry.artist.visualPrompt +
    ". Outfit lock: " + (entry.appearanceNotes || "preserve styling from this artist's reference portrait") +
    ". Keep this person visually distinct; never transfer their face, hair, or clothing to another cast member."
  ).join(" GROUP CAST LOCK: ");
  return generateSceneKeyframeWithFlux({
    projectId: params.projectId,
    orderIndex: params.orderIndex,
    aspectRatio: params.aspectRatio,
    imagePrompt: (lockedVisuals ? "GROUP CAST LOCK: " + lockedVisuals + ". " : "") + params.imagePrompt,
    lyricSegment: params.lyricSegment,
    characterName: primary?.artist.name || null,
    characterVisualPrompt: primary?.artist.visualPrompt || null,
    characterRefPath: primary?.artist.refImagePath || null,
  });
}

// ---------- Generate All Keyframes (Modal FLUX) ----------
app.post("/api/projects/:id/generate-keyframes", async (req: Request, res: Response) => {
  const id = String(req.params.id);

  try {
    const project = await prisma.project.findUnique({
      where: { id },
      include: {
        character: true,
        ...projectCastInclude,
        scenes: { orderBy: { orderIndex: "asc" } },
      },
    });
    if (!project) {
      res.status(404).json({ error: "Project not found." });
      return;
    }
    if (project.scenes.length === 0) {
      res.status(400).json({ error: "Generate or add storyboard scenes first." });
      return;
    }

    // FLUX runs on one A100 container; process one keyframe at a time.
    for (const scene of project.scenes) {
      await prisma.scene.update({ where: { id: scene.id }, data: { status: "generating" } });
      const imagePath = await generateSceneWithProjectCast({
        projectId: project.id,
        orderIndex: scene.orderIndex,
        aspectRatio: project.aspectRatio,
        imagePrompt: scene.imagePrompt + ". " + getVideoStyle(project.visualStyle).modifiers,
        lyricSegment: scene.lyricSegment,
        castMembers: project.castMembers || [],
        castArtistIds: scene.castArtistIds || "[]",
        legacyArtist: project.character,
      });
      await prisma.scene.update({
        where: { id: scene.id },
        data: { imagePath, status: "ready" },
      });
    }

    const updated = await prisma.project.update({
      where: { id },
      data: { status: "keyframes_ready" },
      include: {
        character: true,
        ...projectCastInclude,
        scenes: { orderBy: { orderIndex: "asc" } },
      },
    });
    res.json({ project: updated });
  } catch (err) {
    console.error("POST /api/projects/:id/generate-keyframes failed:", err);
    const failedScene = await prisma.scene.findFirst({ where: { projectId: id, status: "generating" }, orderBy: { orderIndex: "asc" } }).catch(() => null);
    if (failedScene) await prisma.scene.update({ where: { id: failedScene.id }, data: { status: "error" } }).catch(() => null);
    const message = err instanceof Error ? err.message : "Failed to generate all keyframes.";
    res.status(500).json({ error: message });
  }
});

// ---------- MV Studio: Scenes ----------
app.post("/api/projects/:id/scenes", async (req: Request, res: Response) => {
  try {
    const projectId = String(req.params.id);
    const project = await prisma.project.findUnique({
      where: { id: projectId },
      include: { character: true, scenes: { orderBy: { orderIndex: "asc" } } },
    });
    if (!project) {
      res.status(404).json({ error: "Project not found." });
      return;
    }

    const lastScene = project.scenes[project.scenes.length - 1];
    const nextIndex = lastScene ? lastScene.orderIndex + 1 : 0;
    const startSec = lastScene ? lastScene.endSec : 0;
    const endSec = Number((startSec + 4).toFixed(1));
    const artistPrefix = project.character ? `${project.character.name} (${project.character.visualPrompt})` : "Performing artist";

    const scene = await prisma.scene.create({
      data: {
        projectId,
        orderIndex: nextIndex,
        startSec,
        endSec,
        lyricSegment: String(req.body?.lyricSegment || ""),
        shotType: String(req.body?.shotType || SHOT_ROTATION[nextIndex % SHOT_ROTATION.length]),
        imagePrompt: String(req.body?.imagePrompt || `${artistPrefix}, ${project.concept || "cinematic stage atmosphere"}`),
        motionPrompt: String(req.body?.motionPrompt || MOTION_ROTATION[nextIndex % MOTION_ROTATION.length]),
        status: "pending",
      },
    });

    res.status(201).json({ scene });
  } catch (err) {
    console.error("POST /api/projects/:id/scenes failed:", err);
    res.status(500).json({ error: "Failed to add scene." });
  }
});

app.patch("/api/scenes/:id", async (req: Request, res: Response) => {
  try {
    const id = String(req.params.id);
    const data: Record<string, unknown> = {};
    if (req.body?.orderIndex !== undefined) data.orderIndex = Number(req.body.orderIndex);
    if (req.body?.startSec !== undefined) data.startSec = Number(req.body.startSec);
    if (req.body?.endSec !== undefined) data.endSec = Number(req.body.endSec);
    if (req.body?.lyricSegment !== undefined) data.lyricSegment = String(req.body.lyricSegment);
    if (req.body?.shotType !== undefined) data.shotType = String(req.body.shotType);
    if (req.body?.imagePrompt !== undefined) data.imagePrompt = String(req.body.imagePrompt);
    if (req.body?.motionPrompt !== undefined) data.motionPrompt = String(req.body.motionPrompt);
    if (req.body?.castArtistIds !== undefined) {
      const ids = Array.isArray(req.body.castArtistIds) ? req.body.castArtistIds : [];
      if (ids.length > 4) throw new Error("A shot can include up to 4 cast members.");
      data.castArtistIds = JSON.stringify([...new Set(ids.map((v: unknown) => String(v)))]);
    }
    if (req.body?.status !== undefined) data.status = String(req.body.status);

    const scene = await prisma.scene.update({ where: { id }, data });
    res.json({ scene });
  } catch (err) {
    console.error("PATCH /api/scenes/:id failed:", err);
    res.status(500).json({ error: "Failed to update scene." });
  }
});

app.delete("/api/scenes/:id", async (req: Request, res: Response) => {
  try {
    const id = String(req.params.id);
    const existing = await prisma.scene.findUnique({ where: { id } });
    if (!existing) {
      res.status(404).json({ error: "Scene not found." });
      return;
    }
    await prisma.scene.delete({ where: { id } });
    deletePublicAsset(existing.imagePath);
    deletePublicAsset(existing.videoPath);

    const remaining = await prisma.scene.findMany({
      where: { projectId: existing.projectId },
      orderBy: { orderIndex: "asc" },
    });
    for (let i = 0; i < remaining.length; i++) {
      if (remaining[i].orderIndex !== i) {
        await prisma.scene.update({
          where: { id: remaining[i].id },
          data: { orderIndex: i },
        });
      }
    }

    res.json({ ok: true });
  } catch (err) {
    console.error("DELETE /api/scenes/:id failed:", err);
    res.status(500).json({ error: "Failed to delete scene." });
  }
});

app.post("/api/scenes/:id/upload-image", uploadScenePhoto.single("photo"), async (req: Request, res: Response) => {
  try {
    const id = String(req.params.id);
    const file = req.file;
    if (!file) {
      res.status(400).json({ error: "Please select a scene image." });
      return;
    }
    const existing = await prisma.scene.findUnique({ where: { id } });
    if (!existing) {
      deletePublicAsset(`/scenes/${file.filename}`);
      res.status(404).json({ error: "Scene not found." });
      return;
    }
    const newImagePath = `/scenes/${file.filename}`;
    await mirrorPublicAssetToSupabase(newImagePath);
    deletePublicAsset(existing.imagePath);
    const scene = await prisma.scene.update({
      where: { id },
      data: {
        imagePath: newImagePath,
        status: "ready",
      },
    });
    res.json({ scene });
  } catch (err) {
    console.error("POST /api/scenes/:id/upload-image failed:", err);
    res.status(500).json({ error: "Failed to upload scene frame." });
  }
});

app.post("/api/scenes/:id/generate-image", async (req: Request, res: Response) => {
  try {
    const id = String(req.params.id);
    const scene = await prisma.scene.findUnique({
      where: { id },
      include: { project: { include: { character: true, ...projectCastInclude } } },
    });
    if (!scene) {
      res.status(404).json({ error: "Scene not found." });
      return;
    }

    await prisma.scene.update({ where: { id }, data: { status: "generating" } });
    const imagePath = await generateSceneWithProjectCast({
      projectId: scene.projectId,
      orderIndex: scene.orderIndex,
      aspectRatio: scene.project.aspectRatio,
      imagePrompt: scene.imagePrompt,
      lyricSegment: scene.lyricSegment,
      castMembers: scene.project.castMembers || [],
      castArtistIds: scene.castArtistIds || "[]",
      legacyArtist: scene.project.character,
    });

    const generatedImageAbsPath = path.resolve(PUBLIC_DIR, String(imagePath).replace(/^\/+/, ""));
    if (!generatedImageAbsPath.startsWith(path.resolve(PUBLIC_DIR) + path.sep)) {
      throw new Error("Generated keyframe path is outside the public media directory.");
    }
    const generatedImageStat = await fs.promises.stat(generatedImageAbsPath).catch(() => null);
    if (!generatedImageStat?.isFile() || generatedImageStat.size < 1024) {
      throw new Error(`FLUX keyframe for Shot ${scene.orderIndex + 1} is missing or incomplete after generation.`);
    }
    const updated = await prisma.scene.update({
      where: { id },
      data: { imagePath, status: "ready" },
    });
    res.json({ scene: updated });
  } catch (err) {
    console.error("POST /api/scenes/:id/generate-image failed:", err);
    const id = String(req.params.id);
    await prisma.scene.update({ where: { id }, data: { status: "error" } }).catch(() => null);
    const message = err instanceof Error ? err.message : "Failed to generate scene frame.";
    res.status(500).json({ error: message });
  }
});

// ---------- MV Studio: Render Final Music Video Pipeline ----------
interface RenderJobSceneStatus {
  orderIndex: number;
  shotType: string;
  state: "queued" | "rendering" | "done" | "error";
  label: string;
}

type RenderQualityMode = "budget" | "turbo" | "master";

interface RenderJob {
  projectId: string;
  status: "running" | "completed" | "failed";
  qualityMode?: RenderQualityMode;
  totalScenes: number;
  completedScenes: number;
  currentSceneIndex: number | null;
  currentStep: string;
  scenes: Record<string, RenderJobSceneStatus>;
  error: string | null;
  startedAt: number;
}

const renderJobs = new Map<string, RenderJob>();
let startingRender = false;


async function runRenderPipeline(
  projectId: string,
  job: RenderJob,
  qualityMode: RenderQualityMode = "turbo"
): Promise<void> {
  try {
    const project = await prisma.project.findUnique({
      where: { id: projectId },
      include: {
        character: true,
        ...projectCastInclude,
        scenes: { orderBy: { orderIndex: "asc" } },
      },
    });
    if (!project) {
      throw new Error("Project not found.");
    }

    const readyScenes = project.scenes;
    if (readyScenes.length === 0) {
      throw new Error("Add at least one storyboard scene before rendering.");
    }
    const missingStoryboardImages = await getMissingProjectKeyframes(readyScenes);
    if (missingStoryboardImages.length) {
      const missingShots = missingStoryboardImages.map((item) => `Shot ${item.shotNumber}`).join(", ");
      throw new Error(`Every storyboard scene needs its own generated or uploaded image before video rendering. Missing images: ${missingShots}.`);
    }

    const { width, height } = getDimensionsForAspectRatio(project.aspectRatio);
    const fps = 24;
    const projectDir = path.join(PROJECTS_DIR, project.id);
    fs.mkdirSync(projectDir, { recursive: true });

    const songAbs = fs.existsSync(path.join(projectDir, "song.mp3"))
      ? path.join(projectDir, "song.mp3")
      : project.audioPath
      ? path.join(PUBLIC_DIR, project.audioPath.replace(/^\/+/, ""))
      : null;

    let lipSyncAudio = songAbs;
    if (readyScenes.some((scene) => scene.shotType === "lipsync") && project.vocalStemPath) {
      await restorePublicAssetFromSupabase(project.vocalStemPath).catch((error) => {
        console.warn("Could not restore the saved vocal stem:", error);
      });
      const vocalStem = getLocalKeyframeAbsolutePath(project.vocalStemPath);
      if (vocalStem && fs.existsSync(vocalStem)) lipSyncAudio = vocalStem;
    }

    const orderedClipPaths: Array<string | null> = new Array(readyScenes.length).fill(null);
    const CONCURRENCY = 1;
    let nextQueueIdx = 0;
    const activeShotNumbers = new Set<number>();

    const updateParallelStep = () => {
      const activeList = Array.from(activeShotNumbers)
        .sort((a, b) => a - b)
        .map((n) => `#${n}`)
        .join(", ");
      job.currentStep = activeList
        ? `Rendering shots ${activeList} in parallel (${job.completedScenes}/${readyScenes.length} complete)`
        : `Processed ${job.completedScenes}/${readyScenes.length} scenes`;
    };

    const renderSingleScene = async (i: number): Promise<void> => {
      const s = readyScenes[i];
      const shotNum = s.orderIndex + 1;
      const duration = Math.max(1, Number((s.endSec - s.startSec).toFixed(2)) || 4.5);
      const rawClipAbs = path.join(projectDir, `raw_clip_${s.orderIndex}.mp4`);
      const finalClipAbs = path.join(projectDir, `clip_${s.orderIndex}.mp4`);

      activeShotNumbers.add(shotNum);
      job.currentSceneIndex = s.orderIndex;
      updateParallelStep();

      try {
        const lipSync = s.shotType === "lipsync";
        const stylePreset = getVideoStyle(project.visualStyle);
        const sceneCastIds = (() => {
          try {
            const parsed = JSON.parse(String(s.castArtistIds || "[]"));
            return Array.isArray(parsed) ? parsed.map(String) : [];
          } catch {
            return [];
          }
        })();
        const sceneCast = (project.castMembers || [])
          .filter((entry: any) => sceneCastIds.length === 0 || sceneCastIds.includes(entry.artistId))
          .map((entry: any) => {
            const artist = entry.artist;
            return [
              artist?.name,
              entry.role,
              artist?.visualPrompt,
              entry.appearanceNotes,
            ].filter(Boolean).join(" — ");
          })
          .filter(Boolean)
          .join("; ");
        const prompt = [
          "Generate one coherent, live-action image-to-video music-video clip. The first supplied image is the approved storyboard keyframe for this exact scene. Animate that image; preserve its subjects, identities, wardrobe, location, composition, lighting, and props. Do not replace it with a newly invented scene.",
          "The storyboard keyframe is the visual source of truth. Keep the same people and environment from the image while adding only the motion described below.",
          `PROJECT: ${project.title}.`,
          `OVERALL STORY CONCEPT — preserve this story and its world: ${project.concept || "Use the lyric-specific scene description as the story direction"}.`,
          `MUSIC VIDEO FORMAT: ${project.videoType || "narrative"}.`,
          `THIS EXACT STORYBOARD SCENE — reproduce these subjects, setting, props, and action: ${s.imagePrompt || "Cinematic music video scene"}.`,
          `LYRIC MEANING AND ACTION TO VISUALIZE: ${s.lyricSegment ? `"${s.lyricSegment}"` : "Instrumental passage"}.`,
          sceneCast ? `ONLY VISIBLE ARTISTS ALLOWED: ${sceneCast}. Do not add other people, couples, dancers, or background performers unless explicitly named in this scene.` : "Do not introduce any additional lead characters or couples; show only subjects explicitly described in this scene.",
          "The supplied opening keyframe is the exact storyboard frame to animate.",
          `SHOT CATEGORY: ${String(s.shotType || "broll").toUpperCase()}.`,
          `CAMERA AND SUBJECT MOVEMENT: ${s.motionPrompt || "Purposeful cinematic camera movement"}.`,
          `VISUAL STYLE: ${stylePreset.name}. ${stylePreset.modifiers}.`,
          "Preserve the race, skin tone, gender presentation, face, hairstyle, and outfit of the people in the approved opening frame.",
          "Show only the exact scene described. Do not invent a different plot, change the relationship or gender of characters, add unrelated people, montage random locations, or display captions, lyrics, logos, or written text.",
          "Create visible motion throughout the clip; this is a moving video scene, not a still photograph.",
        ].filter(Boolean).join("\n");
        const ratioArg: "9:16" | "1:1" | "16:9" =
          project.aspectRatio === "9:16" ? "9:16" : project.aspectRatio === "1:1" ? "1:1" : "16:9";
        job.scenes[s.id] = {
          orderIndex: s.orderIndex,
          shotType: s.shotType,
          state: "rendering",
          label: lipSync ? "Preparing LTX lip-sync…" : "Preparing Agnes image-to-video…",
        };
        const report = (label: string) => {
          job.currentStep = `Clip ${shotNum}: ${label}`;
          job.scenes[s.id].label = label;
        };
        if (lipSync) {
          const keyframe = getLocalKeyframeAbsolutePath(s.imagePath);
          if (!keyframe || !lipSyncAudio) throw new Error(`Shot ${shotNum} needs a storyboard image and project audio for lip-sync.`);
          const wavPath = path.join(projectDir, `lip-sync-${s.orderIndex}.wav`);
          try {
            report("Preparing the matching vocal segment…");
            await execFileAsync("ffmpeg", [
              "-y", "-ss", String(s.startSec), "-i", lipSyncAudio, "-t", String(s.endSec - s.startSec),
              "-vn", "-ac", "1", "-ar", "48000", "-c:a", "pcm_s16le", wavPath,
            ], { timeout: 30_000 });
            await runLtxA2VidWithModal(keyframe, wavPath,
              `${prompt} The performer sings or raps in time with the supplied vocals. Keep their mouth visible.`,
              ratioArg, rawClipAbs, shotNum, s, report);
          } finally {
            await fs.promises.rm(wavPath, { force: true });
          }
        } else {
          const storyboardImage = await getStoryboardImageReference(s.imagePath, shotNum);
          await generateVideoWithAgnes(prompt, ratioArg, duration, storyboardImage.url, rawClipAbs, s, storyboardImage.version, report);
        }

        // Trim/scale downloaded clip to exact (endSec - startSec) at 24fps (1920x1080 or 1080x1920)
        job.scenes[s.id] = {
          orderIndex: s.orderIndex,
          shotType: s.shotType,
          state: "rendering",
          label: `Scaling & trimming to ${duration}s @ 24fps...`,
        };

        await execFileAsync("ffmpeg", [
          "-y",
          "-i",
          rawClipAbs,
          "-vf",
          `scale=${width}:${height}:force_original_aspect_ratio=increase,crop=${width}:${height},fps=${fps},format=yuv420p${lipSync ? ",tpad=stop_mode=clone:stop_duration=1" : ""}`,
          "-t",
          String(duration),
          "-c:v",
          "libx264",
          "-preset",
          "veryfast",
          "-pix_fmt",
          "yuv420p",
          "-an",
          finalClipAbs,
        ]);

        if (fs.existsSync(rawClipAbs)) fs.unlinkSync(rawClipAbs);

        orderedClipPaths[i] = finalClipAbs;
        await mirrorPublicAssetToSupabase(`/projects/${project.id}/clip_${s.orderIndex}.mp4`);
        await prisma.scene.update({
          where: { id: s.id },
          data: {
            videoPath: `/projects/${project.id}/clip_${s.orderIndex}.mp4`,
            status: "rendered",
          },
        });

        job.completedScenes += 1;
        job.scenes[s.id] = {
          orderIndex: s.orderIndex,
          shotType: s.shotType,
          state: "done",
          label: `Clip ready (${duration}s)`,
        };
      } catch (sceneErr) {
        const msg = sceneErr instanceof Error ? sceneErr.message : "Scene render failed";
        job.scenes[s.id] = {
          orderIndex: s.orderIndex,
          shotType: s.shotType,
          state: "error",
          label: msg,
        };
        throw sceneErr;
      } finally {
        activeShotNumbers.delete(shotNum);
        updateParallelStep();
      }
    };

    const workers = Array.from({ length: CONCURRENCY }, async (_, workerIndex) => {
      if (workerIndex > 0) await sleep(workerIndex * 250);
      while (true) {
        const idx = nextQueueIdx;
        nextQueueIdx += 1;
        if (idx >= readyScenes.length) break;
        await renderSingleScene(idx);
        await sleep(250);
      }
    });

    await Promise.all(workers);

    const finalClipPaths = orderedClipPaths.filter((p): p is string => Boolean(p));
    if (finalClipPaths.length === 0) {
      throw new Error("No valid scene clips were produced.");
    }

    job.currentSceneIndex = null;
    job.currentStep = "Concatenating all clips & muxing song.mp3 into final.mp4...";

    const concatFileAbs = path.join(projectDir, "concat.txt");
    fs.writeFileSync(
      concatFileAbs,
      finalClipPaths.map((p) => `file '${p.replace(/'/g, "'\\''")}'`).join("\n")
    );

    const finalOutAbs = path.join(projectDir, "final.mp4");
    const hasSong = Boolean(songAbs && fs.existsSync(songAbs));
    const timelineStartSec = Math.max(0, Number(readyScenes[0]?.startSec) || 0);

    if (hasSong && songAbs) {
      await execFileAsync("ffmpeg", [
        "-y",
        "-f",
        "concat",
        "-safe",
        "0",
        "-i",
        concatFileAbs,
        ...(timelineStartSec > 0 ? ["-ss", String(timelineStartSec)] : []),
        "-i",
        songAbs,
        "-map",
        "0:v:0",
        "-map",
        "1:a:0",
        "-c:v",
        "libx264",
        "-preset",
        "veryfast",
        "-pix_fmt",
        "yuv420p",
        "-c:a",
        "aac",
        "-b:a",
        "192k",
        "-shortest",
        "-movflags",
        "+faststart",
        finalOutAbs,
      ]);
    } else {
      await execFileAsync("ffmpeg", [
        "-y",
        "-f",
        "concat",
        "-safe",
        "0",
        "-i",
        concatFileAbs,
        "-c:v",
        "libx264",
        "-preset",
        "veryfast",
        "-pix_fmt",
        "yuv420p",
        "-movflags",
        "+faststart",
        finalOutAbs,
      ]);
    }

    await mirrorPublicAssetToSupabase(`/projects/${project.id}/final.mp4`);
    await prisma.$transaction([prisma.project.update({
      where: { id: project.id },
      data: {
        finalVideoPath: `/projects/${project.id}/final.mp4`,
        status: "rendered",
      },
    }), prisma.scene.updateMany({
      where: { projectId: project.id },
      data: { agnesVideoId: null, agnesInputHash: null, ltxCallId: null, ltxInputHash: null },
    })]);

    job.status = "completed";
    job.currentStep = "Final music video rendered!";
  } catch (err) {
    console.error("Render pipeline failed:", err);
    job.status = "failed";
    job.error = err instanceof Error ? err.message : "Music video render failed.";
    job.currentStep = "Render failed";
  }
}

function getLocalKeyframeAbsolutePath(imagePath: string | null | undefined): string | null {
  if (!imagePath) return null;
  const normalized = String(imagePath).trim();
  if (/^https?:\/\//i.test(normalized)) return null;
  const relativePath = normalized.replace(/^\/+/, "").replace(/\\/g, "/");
  if (!relativePath || relativePath.split("/").includes("..")) return null;
  const absolutePath = path.resolve(PUBLIC_DIR, relativePath);
  return absolutePath.startsWith(path.resolve(PUBLIC_DIR) + path.sep) ? absolutePath : null;
}

async function getMissingProjectKeyframes(scenes: Array<{ id: string; orderIndex: number; imagePath: string | null; lyricSegment?: string }>) {
  const missing = [];
  for (const scene of scenes) {
    const absolutePath = getLocalKeyframeAbsolutePath(scene.imagePath);
    if (absolutePath && scene.imagePath) {
      try { await restorePublicAssetFromSupabase(scene.imagePath); }
      catch (error) { console.warn(`Could not restore keyframe for Shot ${scene.orderIndex + 1}:`, error instanceof Error ? error.message : error); }
      try {
        const stat = await fs.promises.stat(absolutePath);
        if (stat.isFile() && stat.size >= 1024) continue;
      } catch { /* missing/unreadable keyframe is reported below */ }
    }
    missing.push({ id: scene.id, shotNumber: scene.orderIndex + 1, label: scene.lyricSegment?.trim().slice(0, 100) || `Shot ${scene.orderIndex + 1}` });
  }
  return missing;
}

app.post("/api/projects/:id/render", async (req: Request, res: Response) => {
  const id = String(req.params.id);

  const existingJob = renderJobs.get(id);
  if (existingJob?.status === "running") {
    res.status(202).json({ job: existingJob });
    return;
  }
  if (startingRender || Array.from(renderJobs.values()).some((job) => job.status === "running")) {
    res.status(409).json({ error: "A video render is already running. Start this render after it finishes." });
    return;
  }
  startingRender = true;
  try {
    const project = await prisma.project.findUnique({
      where: { id },
      include: {
        character: true,
        ...projectCastInclude,
        scenes: { orderBy: { orderIndex: "asc" } },
      },
    });
    if (!project) {
      res.status(404).json({ error: "Project not found." });
      return;
    }

    if (project.scenes.length === 0) {
      res.status(400).json({ error: "There are no storyboard scenes to render. Generate the storyboard first." });
      return;
    }

    const readyScenes = project.scenes;
    if (project.audioPath) await restorePublicAssetFromSupabase(project.audioPath);
    const lipSyncScenes = readyScenes.filter((scene) => scene.shotType === "lipsync");
    if (lipSyncScenes.length) {
      if (!getModalLipsyncConfig() || !project.audioPath) {
        res.status(400).json({ error: !getModalLipsyncConfig()
          ? "Lip-sync shots require MODAL_LTX_A2V_URL and MODAL_LTX_A2V_API_TOKEN in Render."
          : "Upload the project song before rendering lip-sync shots." });
        return;
      }
      const invalidTiming = lipSyncScenes.filter((scene) => {
        const duration = scene.endSec - scene.startSec;
        return !Number.isFinite(duration) || scene.startSec < 0 || duration < 1 || duration > 12;
      });
      if (invalidTiming.length) {
        res.status(400).json({ error: `Lip-sync shots must be 1–12 seconds long. Check shots ${invalidTiming.map((scene) => scene.orderIndex + 1).join(", ")}.` });
        return;
      }
    }
    if (lipSyncScenes.length < readyScenes.length && !getAgnesVideoConfig()) {
      res.status(400).json({ error: "Storyboard B-roll requires AGNES_API_KEY in Render." });
      return;
    }
    const missingStoryboardImages = await getMissingProjectKeyframes(readyScenes);
    if (missingStoryboardImages.length) {
      const missingShots = missingStoryboardImages.map((item) => `Shot ${item.shotNumber}`).join(", ");
      res.status(400).json({ error: `Generate or upload an image for every storyboard scene before rendering. Missing images: ${missingShots}.` });
      return;
    }

    const sceneMap: Record<string, RenderJobSceneStatus> = {};
    for (const s of readyScenes) {
      sceneMap[s.id] = {
        orderIndex: s.orderIndex,
        shotType: s.shotType,
        state: "queued",
        label: "Queued",
      };
    }

    const requestedMode = req.body?.qualityMode;
    const qualityMode: RenderQualityMode =
      requestedMode === "budget" || requestedMode === "master" || requestedMode === "turbo"
        ? requestedMode
        : "turbo";

    const job: RenderJob = {
      projectId: id,
      status: "running",
      qualityMode,
      totalScenes: readyScenes.length,
      completedScenes: 0,
      currentSceneIndex: readyScenes[0].orderIndex,
      currentStep: `Starting storyboard image-to-video render for ${readyScenes.length} scenes, one clip at a time…`,
      scenes: sceneMap,
      error: null,
      startedAt: Date.now(),
    };

    renderJobs.set(id, job);

    // Fire background render without blocking HTTP response
    void runRenderPipeline(id, job, qualityMode);

    res.status(202).json({ job });
  } catch (err) {
    console.error("POST /api/projects/:id/render failed:", err);
    const message = err instanceof Error ? err.message : "Failed to start render pipeline.";
    res.status(500).json({ error: message });
  } finally {
    startingRender = false;
  }
});

app.get("/api/projects/:id/render-status", async (req: Request, res: Response) => {
  const id = String(req.params.id);
  try {
    const project = await prisma.project.findUnique({
      where: { id },
      include: {
        character: true,
        ...projectCastInclude,
        scenes: { orderBy: { orderIndex: "asc" } },
      },
    });
    if (!project) {
      res.status(404).json({ error: "Project not found." });
      return;
    }
    const job = renderJobs.get(id) || null;
    res.json({ job, project });
  } catch (err) {
    console.error("GET /api/projects/:id/render-status failed:", err);
    res.status(500).json({ error: "Failed to check render status." });
  }
});

// ---------- Auto-Initialize Local SQLite Tables ----------
async function ensureSqliteSchema() {
  await prisma.$executeRawUnsafe(`PRAGMA foreign_keys = ON;`);
  await prisma.$executeRawUnsafe(`
    CREATE TABLE IF NOT EXISTS "Character" (
      "id" TEXT NOT NULL PRIMARY KEY,
      "name" TEXT NOT NULL,
      "visualPrompt" TEXT NOT NULL,
      "refImagePath" TEXT NOT NULL,
      "createdAt" DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
      "updatedAt" DATETIME NOT NULL
    );
  `);
  await prisma.$executeRawUnsafe(`
    CREATE TABLE IF NOT EXISTS "Project" (
      "id" TEXT NOT NULL PRIMARY KEY,
      "title" TEXT NOT NULL,
      "concept" TEXT NOT NULL DEFAULT '',
      "aspectRatio" TEXT NOT NULL DEFAULT '16:9',
      "videoType" TEXT NOT NULL DEFAULT 'narrative',
      "rawLyrics" TEXT NOT NULL DEFAULT '',
      "lyricsJson" TEXT NOT NULL DEFAULT '[]',
      "audioPath" TEXT,
      "vocalStemPath" TEXT,
      "characterId" TEXT,
      "finalVideoPath" TEXT,
      "status" TEXT NOT NULL DEFAULT 'draft',
      "createdAt" DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
      "updatedAt" DATETIME NOT NULL,
      CONSTRAINT "Project_characterId_fkey" FOREIGN KEY ("characterId") REFERENCES "Character" ("id") ON DELETE SET NULL ON UPDATE CASCADE
    );
  `);
  const projectCols = (await prisma.$queryRawUnsafe(`PRAGMA table_info("Project");`)) as Array<{ name: string }>;
  if (!projectCols.some((c) => c.name === "videoType")) {
    await prisma.$executeRawUnsafe(`ALTER TABLE "Project" ADD COLUMN "videoType" TEXT NOT NULL DEFAULT 'narrative';`);
  }
  await prisma.$executeRawUnsafe(`
    CREATE TABLE IF NOT EXISTS "Scene" (
      "id" TEXT NOT NULL PRIMARY KEY,
      "projectId" TEXT NOT NULL,
      "orderIndex" INTEGER NOT NULL,
      "startSec" REAL NOT NULL DEFAULT 0,
      "endSec" REAL NOT NULL DEFAULT 4,
      "lyricSegment" TEXT NOT NULL DEFAULT '',
      "shotType" TEXT NOT NULL DEFAULT 'Medium Close-Up',
      "imagePrompt" TEXT NOT NULL DEFAULT '',
      "motionPrompt" TEXT NOT NULL DEFAULT '',
      "castArtistIds" TEXT NOT NULL DEFAULT '[]',
      "imagePath" TEXT,
      "videoPath" TEXT,
      "status" TEXT NOT NULL DEFAULT 'pending',
      "createdAt" DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
      "updatedAt" DATETIME NOT NULL,
      CONSTRAINT "Scene_projectId_fkey" FOREIGN KEY ("projectId") REFERENCES "Project" ("id") ON DELETE CASCADE ON UPDATE CASCADE
    );
  `);
  const sceneCols = (await prisma.$queryRawUnsafe(`PRAGMA table_info("Scene");`)) as Array<{ name: string }>;
  if (!sceneCols.some((c) => c.name === "castArtistIds")) {
    await prisma.$executeRawUnsafe(`ALTER TABLE "Scene" ADD COLUMN "castArtistIds" TEXT NOT NULL DEFAULT '[]';`);
  }
  await prisma.$executeRawUnsafe(`
    CREATE TABLE IF NOT EXISTS "ProjectCast" (
      "id" TEXT NOT NULL PRIMARY KEY,
      "projectId" TEXT NOT NULL,
      "artistId" TEXT NOT NULL,
      "role" TEXT NOT NULL DEFAULT 'Lead Vocalist',
      "appearanceNotes" TEXT,
      "sortOrder" INTEGER NOT NULL DEFAULT 1,
      "createdAt" DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
      "updatedAt" DATETIME NOT NULL,
      CONSTRAINT "ProjectCast_projectId_fkey" FOREIGN KEY ("projectId") REFERENCES "Project" ("id") ON DELETE CASCADE ON UPDATE CASCADE,
      CONSTRAINT "ProjectCast_artistId_fkey" FOREIGN KEY ("artistId") REFERENCES "Character" ("id") ON DELETE CASCADE ON UPDATE CASCADE
    );
  `);
  await prisma.$executeRawUnsafe(`CREATE UNIQUE INDEX IF NOT EXISTS "ProjectCast_projectId_artistId_key" ON "ProjectCast"("projectId", "artistId");`);
  await prisma.$executeRawUnsafe(`CREATE UNIQUE INDEX IF NOT EXISTS "ProjectCast_projectId_sortOrder_key" ON "ProjectCast"("projectId", "sortOrder");`);
  await prisma.$executeRawUnsafe(`CREATE INDEX IF NOT EXISTS "ProjectCast_artistId_idx" ON "ProjectCast"("artistId");`);
}

// Keep malformed JSON and oversized API payload errors readable for frontend forms.
app.use((err: unknown, _req: Request, res: Response, next: (error?: unknown) => void) => {
  const parseError = err as { status?: number; type?: string; message?: string };
  if (parseError?.type === "entity.parse.failed" || parseError instanceof SyntaxError) {
    res.status(400).json({ error: "Request body contains invalid JSON. Please check the form submission and try again." });
    return;
  }
  if (parseError?.type === "entity.too.large") {
    res.status(413).json({ error: "Request body is too large. Shorten the portrait description and try again." });
    return;
  }
  next(err);
});

// ---------- Vite Dev Middleware or Static Prod Serving ----------
async function startServer() {
  if (!process.env.DATABASE_URL) throw new Error("DATABASE_URL is required. Configure the Nocturne Supabase PostgreSQL connection in Render.");
  await prisma.$connect();
  const databaseState = await prisma.$queryRaw<Array<{
    schema: string;
    applicationTableCount: number;
    hasMigrationHistory: boolean;
  }>>`
    SELECT
      current_schema() AS schema,
      (
        SELECT COUNT(*)::int
        FROM information_schema.tables
        WHERE table_schema = 'nocturne'
          AND table_name IN ('Character', 'Project', 'Scene', 'ProjectCast')
      ) AS "applicationTableCount",
      EXISTS (
        SELECT 1
        FROM information_schema.tables
        WHERE table_schema = 'nocturne'
          AND table_name = '_prisma_migrations'
      ) AS "hasMigrationHistory"
  `;
  const state = databaseState[0];
  if (state?.schema !== "nocturne") {
    throw new Error(`Nocturne database connection resolved to schema ${state?.schema || "unknown"}, not nocturne. Refusing to start.`);
  }

  // Existing installations were originally provisioned with prisma db push.
  // Adopt their four existing Nocturne tables into migration history exactly once.
  // A fresh database has no application tables and runs the baseline normally.
  if (!state.hasMigrationHistory && state.applicationTableCount === 4) {
    const baseline = await execFileAsync("npx", [
      "prisma", "migrate", "resolve", "--applied", "20261204080000_baseline_nocturne",
    ], { cwd: ROOT_DIR, env: process.env, maxBuffer: 10 * 1024 * 1024 });
    if (baseline.stdout.trim()) console.log(baseline.stdout.trim());
    if (baseline.stderr.trim()) console.log(baseline.stderr.trim());
  } else if (!state.hasMigrationHistory && state.applicationTableCount !== 0) {
    throw new Error(
      `Nocturne database has an incomplete schema (${state.applicationTableCount}/4 expected tables) and no Prisma migration history. Refusing to modify it automatically.`
    );
  }

  // Apply only checked-in, ordered migrations. Any migration failure stops startup.
  const migration = await execFileAsync("npx", ["prisma", "migrate", "deploy"], {
    cwd: ROOT_DIR,
    env: process.env,
    maxBuffer: 10 * 1024 * 1024,
  });
  if (migration.stdout.trim()) console.log(migration.stdout.trim());
  if (migration.stderr.trim()) console.log(migration.stderr.trim());

  const settingsColumn = await prisma.$queryRaw<Array<{ exists: boolean }>>`
    SELECT EXISTS (
      SELECT 1 FROM information_schema.columns
      WHERE table_schema = 'nocturne'
        AND table_name = 'Project'
        AND column_name = 'workflowSettings'
    ) AS exists
  `;
  if (!settingsColumn[0]?.exists) {
    throw new Error("Nocturne database migrations completed without the required Project.workflowSettings column.");
  }
  console.log("Nocturne Prisma migrations applied and verified successfully.");
  console.log("Nocturne connected to its isolated Supabase PostgreSQL schema.");

  const httpServer = http.createServer(app);

  if (process.env.NODE_ENV === "production") {
    const distDir = path.join(ROOT_DIR, "dist");
    app.use(express.static(distDir));
    app.get("/{*path}", (_req: Request, res: Response) => {
      res.sendFile(path.join(distDir, "index.html"));
    });
  } else {
    const disableHmr = process.env.DISABLE_HMR === "true";
    if (disableHmr) {
      app.get("/@vite/client", (_req: Request, res: Response) => {
        res.type("application/javascript").send(
          `export const createHotContext = () => ({ accept() {}, dispose() {}, prune() {}, invalidate() {}, on() {}, off() {}, send() {} });
export const updateStyle = (id, content) => {
  let el = document.querySelector("style[data-vite-dev-id=\"" + id + "\"]");
  if (!el) { el = document.createElement("style"); el.setAttribute("data-vite-dev-id", id); document.head.appendChild(el); }
  el.textContent = content;
};
export const removeStyle = (id) => {
  const el = document.querySelector("style[data-vite-dev-id=\"" + id + "\"]");
  if (el) el.remove();
};
export const injectQuery = (url) => url;`
        );
      });
    }

    const { createServer: createViteServer } = await import("vite");
    const vite = await createViteServer({
      server: {
        middlewareMode: true,
        hmr: disableHmr ? false : { server: httpServer },
      },
      appType: "spa",
    });
    app.use(vite.middlewares);
  }

  httpServer.listen(PORT, "0.0.0.0", () => {
    console.log(`Nocturne MV Studio running on http://0.0.0.0:${PORT}`);
  });
}

startServer().catch((err) => {
  console.error("Fatal server startup error:", err);
  process.exit(1);
});