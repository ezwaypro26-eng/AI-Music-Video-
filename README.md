# AI Music Creator

This repository contains the existing AI music-video app. The provider migration keeps the current screens, scene workflow, inputs, outputs, and FFmpeg assembly unchanged while running model services on Modal.

## Model and provider map

| App function | Model / provider target | Current integration status |
|---|---|---|
| Artist portraits and regular scene images | Hugging Face `black-forest-labs/FLUX.1-dev`, hosted on Modal | `modal/flux_image_app.py`; deployment and live test must be confirmed. |
| Character-consistent scene images | Hugging Face `black-forest-labs/FLUX.1-Kontext-dev`, hosted on Modal | Uses the same Modal FLUX service; deployment and live test must be confirmed. |
| Song transcription and timestamped lyrics | Hugging Face `openai/whisper-large-v3`, hosted on Modal | `modal/whisper_app.py`; deployment and live test must be confirmed. |
| Vocal separation | Demucs v4 `htdemucs`, hosted on Modal | `modal/demucs_app.py`; deployment and live test must be confirmed. |
| B-roll image-to-video | Hugging Face `Lightricks/LTX-2.5-Diffusers`, hosted on Modal | Existing `modal/ltx_app.py`; this path is unchanged. |
| Audio-conditioned performance / lip-sync shots | Lightricks LTX-2.5 `A2VidPipelineTwoStage`, hosted on Modal | New worker: `modal/ltx_a2vid_app.py`. Deployment and a real render are still required. MuseTalk files remain temporarily as rollback only; the app render path no longer calls them. |
| Storyboard / AI Director | OpenAI `gpt-4o` and Gemini | Existing integrations; not part of this Modal deployment workflow. |

**Important:** A file in the repository does not mean its Modal service is deployed or working. LTX A2Vid is a separate two-stage pipeline and needs access to the gated LTX-2.5 weights. Audio-conditioned generation does not guarantee phoneme-perfect lip-sync.

## Modal secrets

In the Modal workspace, create or keep a Secret named `huggingface-secret` with:

- `HF_TOKEN` — Hugging Face token with access to the LTX-2.5 model repository.
- `APP_API_TOKEN` — long random shared token protecting the app-facing Modal endpoints.

Use the same `APP_API_TOKEN` value in Render variables whose names end in `_API_TOKEN`. Do not commit either secret.

For GitHub Actions deployment, add `MODAL_TOKEN_ID` and `MODAL_TOKEN_SECRET` under repository **Settings → Secrets and variables → Actions**.

## Deploy the existing services

The single workflow `.github/workflows/deploy-modal-ltx.yml` deploys Demucs, Whisper, B-roll LTX, LTX-2.5 A2Vid performance generation, and FLUX together. This keeps the LTX family in one deployment workflow while preserving separate B-roll and audio-conditioned endpoints.

The unified deployment prints both `MODAL_LTX_URL` (B-roll) and `MODAL_LTX_A2V_URL` (audio-conditioned performance) for Render configuration.

The worker downloads the official split LTX-2.5 assets into its persistent Modal Volume on first inference. The full 22B development transformer and related assets require substantial download time, storage, system RAM, and GPU time. The worker currently limits each vocal slice to 12 seconds; longer performances must be divided into shorter shots.

## Connect services in Render

Add the appropriate deployed URLs and the shared Modal `APP_API_TOKEN`:

| Render variable | Value |
|---|---|
| `MODAL_DEMUCS_URL` | Deployed Demucs web URL |
| `MODAL_DEMUCS_API_TOKEN` | Modal `APP_API_TOKEN` |
| `MODAL_WHISPER_URL` | Deployed Whisper web URL |
| `MODAL_WHISPER_API_TOKEN` | Modal `APP_API_TOKEN` |
| `MODAL_LTX_URL` | Existing B-roll LTX web URL |
| `MODAL_LTX_API_TOKEN` | Modal `APP_API_TOKEN` |
| `MODAL_FLUX_URL` | Deployed FLUX web URL |
| `MODAL_FLUX_API_TOKEN` | Modal `APP_API_TOKEN` |
| `MODAL_LTX_A2V_URL` | Deployed A2Vid web URL |
| `MODAL_LTX_A2V_API_TOKEN` | Modal `APP_API_TOKEN` |

Save the Render environment changes and restart the app. Do not treat A2Vid as live until a real close-up performance render passes.

## Cost and runtime notes

- GPU work runs on Modal; Hugging Face is the model source, not the GPU host.
- Modal GPU usage can incur charges while jobs run. Scale-down settings reduce idle runtime but do not make inference free.
- Model caches are stored in Modal Volumes to reduce repeated downloads.
- The A2Vid service uses an A100 80 GB and CPU offload; its first model download and inference can take considerable time.
- Deployment and health checks are not substitutes for real image generation, transcription, vocal separation, B-roll, and performance-render tests.

## App workflow preservation

The provider migration changes model connections only. Keep the existing UI, app flow, scene organization, storyboard process, timing data, B-roll path, and FFmpeg final assembly intact. The final soundtrack continues to use the project's original audio assembly.
