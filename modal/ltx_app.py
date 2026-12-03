import base64
import gc
import os
import secrets
import tempfile

import modal
from fastapi import FastAPI, HTTPException, Request
from fastapi.responses import Response

MODEL_ID = "Lightricks/LTX-2.5-Diffusers"
CACHE_DIR = "/cache/huggingface"

app = modal.App("ai-music-creater-ltx")
model_cache = modal.Volume.from_name("ltx25-model-cache", create_if_missing=True)
hf_secret = modal.Secret.from_name("huggingface-secret")

image = (
    modal.Image.debian_slim(python_version="3.11")
    .apt_install("ffmpeg", "git")
    .pip_install(
        "fastapi", "torch", "torchvision", "av", "pillow", "numpy",
        "transformers", "accelerate", "sentencepiece", "protobuf",
        "safetensors", "imageio[ffmpeg]",
    )
    .pip_install("git+https://github.com/huggingface/diffusers")
    .env({"HF_HOME": CACHE_DIR, "PYTORCH_CUDA_ALLOC_CONF": "expandable_segments:True"})
)

web = FastAPI()
_pipeline = None


def _load_pipeline():
    global _pipeline
    if _pipeline is not None:
        return _pipeline

    import torch
    from diffusers import LTX2Pipeline

    token = os.environ.get("HF_TOKEN")
    if not token:
        raise RuntimeError("HF_TOKEN is missing from the huggingface-secret Modal Secret.")

    _pipeline = LTX2Pipeline.from_pretrained(
        MODEL_ID,
        token=token,
        cache_dir=CACHE_DIR,
        dtype=torch.bfloat16,
    )
    _pipeline.enable_model_cpu_offload()
    vae = getattr(_pipeline, "vae", None)
    if vae is not None:
        # LTX-2.5 documents tiled VAE decoding. Some VAE implementations do
        # not expose enable_slicing(), so treat it as an optional capability.
        enable_slicing = getattr(vae, "enable_slicing", None)
        if callable(enable_slicing):
            enable_slicing()
        enable_tiling = getattr(vae, "enable_tiling", None)
        if callable(enable_tiling):
            enable_tiling()
    model_cache.commit()
    return _pipeline


@app.function(
    image=image,
    gpu="A100-80GB",
    memory=131072,
    timeout=3600,
    startup_timeout=1800,
    scaledown_window=300,
    max_containers=1,
    secrets=[hf_secret],
    volumes={"/cache": model_cache},
)
@modal.concurrent(max_inputs=1)
def generate_video(prompt: str, aspect_ratio: str = "16:9", seed: int = 42, warmup_only: bool = False) -> bytes:
    import torch
    from diffusers.pipelines.ltx2.utils import DISTILLED_SIGMA_VALUES
    from diffusers.utils import encode_video

    video = None
    generated_audio = None
    generator = None
    try:
        if warmup_only:
            _load_pipeline()
            torch.cuda.empty_cache()
            return b""

        if not prompt or not prompt.strip():
            raise ValueError("A scene prompt is required.")

        if aspect_ratio == "9:16":
            width, height = 544, 960
        elif aspect_ratio == "1:1":
            width, height = 512, 512
        else:
            width, height = 960, 544

        pipe = _load_pipeline()
        generator = torch.Generator(device="cuda").manual_seed(seed)
        with torch.inference_mode():
            video, generated_audio = pipe(
                prompt=prompt,
                width=width,
                height=height,
                num_frames=121,
                frame_rate=24.0,
                sigmas=DISTILLED_SIGMA_VALUES,
                guidance_scale=1.0,
                audio_guidance_scale=1.0,
                generator=generator,
                output_type="np",
                return_dict=False,
            )

        with tempfile.NamedTemporaryFile(suffix=".mp4") as output_file:
            encode_video(
                video[0],
                fps=24.0,
                audio=generated_audio[0].float().cpu(),
                audio_sample_rate=pipe.vocoder.config.output_sampling_rate,
                output_path=output_file.name,
            )
            output_file.seek(0)
            result = output_file.read()
            if len(result) < 1024:
                raise RuntimeError("LTX text-to-video returned an empty MP4.")
            return result
    finally:
        del video
        del generated_audio
        del generator
        gc.collect()
        if torch.cuda.is_available():
            torch.cuda.empty_cache()


@web.post("/warmup")
async def warmup(request: Request):
    _authorize(request)
    call = generate_video.spawn("warmup", "16:9", 42, True)
    return {"call_id": call.object_id, "status": "warming"}


@web.get("/health")
async def health():
    return {"ok": True, "model": MODEL_ID, "pipeline": "LTX2Pipeline-text-to-video", "provider": "Modal"}


@web.post("/submit")
async def submit(request: Request):
    _authorize(request)
    payload = await request.json()
    prompt = str(payload.get("prompt") or "").strip()
    aspect_ratio = str(payload.get("aspect_ratio") or "16:9")
    seed = int(payload.get("seed") or 42)

    if not prompt:
        raise HTTPException(status_code=400, detail="A scene text prompt is required.")
    if aspect_ratio not in ("16:9", "9:16", "1:1"):
        aspect_ratio = "16:9"

    call = generate_video.spawn(prompt, aspect_ratio, seed, False)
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
        return {"call_id": call_id, "status": "failed", "detail": "LTX completed without returning an MP4."}
    return Response(
        content=bytes(video_bytes),
        media_type="video/mp4",
        headers={"Content-Disposition": 'attachment; filename="ltx-text-to-video.mp4"'},
    )


def _authorize(request: Request):
    expected = os.environ.get("APP_API_TOKEN", "")
    supplied = request.headers.get("authorization", "")
    if not expected or not secrets.compare_digest(supplied, f"Bearer {expected}"):
        raise HTTPException(status_code=401, detail="Unauthorized.")


@app.function(image=image, secrets=[hf_secret], scaledown_window=60)
@modal.asgi_app()
def web_app():
    return web
