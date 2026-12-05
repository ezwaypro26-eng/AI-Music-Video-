import base64
import os
import secrets
import subprocess
import tempfile
from pathlib import Path

import modal
from fastapi import FastAPI, HTTPException, Request
from fastapi.responses import Response

MODEL_ID = "Lightricks/LTX-2.5"
CACHE_DIR = Path("/cache/ltx25-a2vid")
REPO_DIR = Path("/opt/LTX-2")
MODEL_FILES = {
    "transformer": "diffusion_models/ltx-2.5-22b-dev-transformer-bf16.safetensors",
    "text_encoder": "text_encoders/gemma4-12b-with-proj-ltx-2.5-bf16.safetensors",
    "video_vae": "vae/ltx-2.5-video-vae-bf16.safetensors",
    "audio_vae": "vae/ltx-2.5-audio-vae-bf16.safetensors",
    "distilled_lora": "loras/ltx-2.5-22b-distilled-lora-450-bf16.safetensors",
    "spatial_upsampler": "latent_upscale_models/ltx-2.5-latent-spatial-upscaler-x2-bf16-1.0.safetensors",
}

app = modal.App("ai-music-creater-ltx-a2vid-v2")
cache = modal.Volume.from_name("ltx25-a2vid-model-cache", create_if_missing=True)
hf_secret = modal.Secret.from_name("huggingface-secret")

image = (
    modal.Image.debian_slim(python_version="3.12")
    .apt_install("ffmpeg", "git")
    .pip_install("uv")
    .run_commands(
        "git clone --depth 1 https://github.com/Lightricks/LTX-2.git /opt/LTX-2",
        "cd /opt/LTX-2 && uv sync --no-dev",
    )
    # Modal imports this module in its own Python runtime before the
    # project .venv is invoked. Install the web and model download dependencies there.
    .pip_install("fastapi", "huggingface_hub")
    .env({
        "HF_HOME": str(CACHE_DIR / "hf"),
        "PYTORCH_CUDA_ALLOC_CONF": "expandable_segments:True",
        "PYTHONUNBUFFERED": "1",
    })
)

web = FastAPI()


def _authorize(request: Request) -> None:
    expected = os.environ.get("APP_API_TOKEN", "")
    supplied = request.headers.get("authorization", "")
    if not expected or not secrets.compare_digest(supplied, f"Bearer {expected}"):
        raise HTTPException(status_code=401, detail="Unauthorized.")


def _model_paths():
    from huggingface_hub import hf_hub_download

    token = os.environ.get("HF_TOKEN")
    if not token:
        raise RuntimeError("HF_TOKEN is missing from the huggingface-secret Modal Secret.")
    paths = {}
    for key, filename in MODEL_FILES.items():
        paths[key] = hf_hub_download(
            repo_id=MODEL_ID,
            filename=filename,
            token=token,
            cache_dir=str(CACHE_DIR / "hf"),
        )
    cache.commit()
    return paths


@app.function(
    image=image,
    gpu="A100-80GB",
    memory=196608,
    timeout=3600,
    startup_timeout=2400,
    scaledown_window=180,
    max_containers=1,
    secrets=[hf_secret],
    volumes={"/cache": cache},
)
@modal.concurrent(max_inputs=1)
def generate_a2vid(image_b64: str, audio_b64: str, prompt: str, aspect_ratio: str = "16:9", seed: int = 42) -> bytes:
    import gc

    if not image_b64 or not audio_b64 or not prompt.strip():
        raise ValueError("Reference image, vocal audio, and prompt are required.")

    paths = _model_paths()
    with tempfile.TemporaryDirectory(prefix="ltx-a2vid-") as work:
        workdir = Path(work)
        image_path = workdir / "reference.png"
        audio_path = workdir / "vocal.wav"
        output_path = workdir / "a2vid.mp4"
        image_path.write_bytes(base64.b64decode(image_b64))
        audio_path.write_bytes(base64.b64decode(audio_b64))

        probe = subprocess.run(["ffprobe", "-v", "error", "-show_entries", "format=duration", "-of", "default=noprint_wrappers=1:nokey=1", str(audio_path)], check=True, capture_output=True, text=True)
        audio_duration = float(probe.stdout.strip())
        if audio_duration <= 0 or audio_duration > 12:
            raise ValueError(f"LTX A2Vid supports vocal slices up to 12 seconds; received {audio_duration:.2f}s. Split this performance into shorter shots.")
        width, height = (576, 960) if aspect_ratio == "9:16" else ((768, 768) if aspect_ratio == "1:1" else (960, 576))
        cmd = [
            "uv", "run", "--project", str(REPO_DIR), "python", "-m", "ltx_pipelines.a2vid_two_stage",
            "--transformer-path", paths["transformer"],
            "--text-encoder-path", paths["text_encoder"],
            "--video-vae-path", paths["video_vae"],
            "--audio-vae-path", paths["audio_vae"],
            "--distilled-lora", paths["distilled_lora"], "1.0",
            "--spatial-upsampler-path", paths["spatial_upsampler"],
            "--image", str(image_path), "0", "0.85",
            "--audio-path", str(audio_path),
            "--audio-max-duration", str(audio_duration),
            "--prompt", prompt,
            "--negative-prompt", "blurry, distorted face, deformed mouth, extra teeth, duplicate features, low quality",
            "--width", str(width),
            "--height", str(height),
            "--frame-rate", "24",
            "--seed", str(seed),
            "--offload", "cpu",
            "--output-path", str(output_path),
        ]
        try:
            subprocess.run(cmd, cwd=str(REPO_DIR), check=True, timeout=3300)
            if not output_path.exists() or output_path.stat().st_size < 1024:
                raise RuntimeError("LTX A2Vid completed without producing a valid MP4.")
            return output_path.read_bytes()
        finally:
            gc.collect()


@web.get("/health")
async def health():
    return {"ok": True, "model": MODEL_ID, "pipeline": "A2VidPipelineTwoStage", "provider": "Modal"}


@web.post("/warmup")
async def warmup(request: Request):
    _authorize(request)
    return {"status": "ready", "pipeline": "A2VidPipelineTwoStage"}


@web.post("/submit")
async def submit(request: Request):
    _authorize(request)
    payload = await request.json()
    image_b64 = str(payload.get("image_base64") or "")
    audio_b64 = str(payload.get("audio_base64") or "")
    prompt = str(payload.get("prompt") or "").strip()
    aspect_ratio = str(payload.get("aspect_ratio") or "16:9")
    seed = int(payload.get("seed") or 42)
    if not image_b64 or not audio_b64 or not prompt:
        raise HTTPException(status_code=400, detail="Image, audio, and prompt are required.")
    if aspect_ratio not in ("16:9", "9:16", "1:1"):
        aspect_ratio = "16:9"
    call = generate_a2vid.spawn(image_b64, audio_b64, prompt, aspect_ratio, seed)
    return {"call_id": call.object_id, "status": "queued"}


@web.get("/result/{call_id}")
async def result(call_id: str, request: Request):
    _authorize(request)
    try:
        video_bytes = modal.FunctionCall.from_id(call_id).get(timeout=0)
    except TimeoutError:
        return {"call_id": call_id, "status": "running"}
    except Exception as exc:
        return {"call_id": call_id, "status": "failed", "detail": str(exc)}
    if not isinstance(video_bytes, (bytes, bytearray)) or not video_bytes:
        return {"call_id": call_id, "status": "failed", "detail": "A2Vid returned no MP4."}
    return Response(content=bytes(video_bytes), media_type="video/mp4")


@app.function(image=image, secrets=[hf_secret], scaledown_window=60)
@modal.asgi_app()
def web_app():
    return web
