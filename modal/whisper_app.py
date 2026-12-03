import base64
import os
import re
import secrets
import subprocess
import tempfile
from pathlib import Path
from typing import Any

import modal
from fastapi import FastAPI, HTTPException, Request

MODEL_ID = "openai/whisper-large-v3"
app = modal.App("ai-music-creater-whisper")
hf_secret = modal.Secret.from_name("huggingface-secret")
model_cache = modal.Volume.from_name("whisper-model-cache", create_if_missing=True)

image = (
    modal.Image.debian_slim(python_version="3.11")
    .apt_install("ffmpeg")
    .pip_install("torch", "transformers", "accelerate", "safetensors", "soundfile", "fastapi",)
)

web = FastAPI()


@app.cls(
    image=image,
    gpu="A10G",
    memory=32768,
    timeout=1800,
    scaledown_window=120,
    max_containers=1,
    secrets=[hf_secret],
    volumes={"/root/.cache/huggingface": model_cache},
)
class WhisperWorker:
    @modal.enter()
    def load_model(self):
        import torch
        from transformers import pipeline

        self.transcriber = pipeline(
            "automatic-speech-recognition",
            model=MODEL_ID,
            torch_dtype=torch.float16,
            device=0,
            model_kwargs={"low_cpu_mem_usage": True},
        )
        model_cache.commit()

    @modal.method()
    def transcribe(self, audio_b64: str, filename: str = "song.mp3") -> dict[str, Any]:
        raw = base64.b64decode(audio_b64)
        if not raw:
            raise ValueError("The uploaded song is empty.")

        suffix = Path(filename).suffix.lower()
        if suffix not in {".mp3", ".wav", ".m4a", ".aac", ".ogg", ".flac"}:
            suffix = ".mp3"

        with tempfile.TemporaryDirectory() as temp_dir:
            source = Path(temp_dir) / f"input{suffix}"
            converted = Path(temp_dir) / "audio-16khz.wav"
            source.write_bytes(raw)
            converted_result = subprocess.run(
                ["ffmpeg", "-y", "-i", str(source), "-vn", "-ac", "1", "-ar", "16000", "-c:a", "pcm_s16le", str(converted)],
                capture_output=True,
                text=True,
                timeout=300,
            )
            if converted_result.returncode != 0:
                raise RuntimeError((converted_result.stderr or "Could not decode audio.")[-2000:])

            # Word timestamps are essential: segment-level Whisper timestamps can
            # span minutes and cannot be matched accurately to 4-5 second shots.
            result = self.transcriber(
                str(converted),
                chunk_length_s=30,
                batch_size=1,
                return_timestamps="word",
                generate_kwargs={"task": "transcribe"},
            )

        raw_occurrences = []
        phrase_ranges = []
        current_indices = []
        # Hugging Face's chunked Whisper output can expose timestamps relative to
        # each 30-second chunk on some pipeline/model versions. Track chunk resets
        # and translate those local times onto the full-file audio timeline.
        chunk_offset_s = 0.0
        previous_local_start = None
        chunk_length_s = 30.0

        # Keep every Whisper occurrence, including identical repeated words.
        # A hyphenated repeated syllable inside one Whisper token (for example,
        # "ha-ha-ha") is expanded into separate occurrences within that token's
        # original time window.
        for source_index, item in enumerate(result.get("chunks", []) or []):
            text = str(item.get("text") or "").strip()
            if not text:
                continue
            timestamp = item.get("timestamp") or (None, None)
            start, end = timestamp[0], timestamp[1]
            if start is None or end is None:
                raise RuntimeError(
                    f"Whisper returned no word-level time boundary for '{text}'. "
                    "Timestamped transcription is required; no estimated phrase timing was substituted."
                )
            local_start = max(0.0, float(start))
            local_end = float(end)
            if previous_local_start is not None and local_start < previous_local_start - 1.0:
                # A genuine chunk boundary restarts near zero after the previous
                # chunk reached its final seconds. Apply the known 30s chunk offset;
                # never sort/reset arbitrary out-of-order words into a fake timeline.
                if previous_local_start >= chunk_length_s * 0.65 and local_start <= chunk_length_s * 0.35:
                    chunk_offset_s += chunk_length_s
                else:
                    raise RuntimeError(
                        f"Whisper returned out-of-order word timestamps near '{text}' "
                        f"({local_start:.3f}s after {previous_local_start:.3f}s within a chunk)."
                    )
            previous_local_start = local_start
            raw_start = local_start + chunk_offset_s
            raw_end = local_end + chunk_offset_s
            if raw_end <= raw_start:
                # Whisper can quantize a very short word to a zero-width window
                # (for example, a fast "for") even though the token is valid.
                # Keep the occurrence and give it a minimal provisional duration;
                # the contiguous timeline allocator below will assign its final,
                # unique window alongside every other word. Only repair tiny
                # rounding/quantization errors; reject materially reversed ranges.
                timestamp_error = raw_start - raw_end
                if timestamp_error > 0.05:
                    raise RuntimeError(
                        f"Whisper returned a reversed time window for '{text}' "
                        f"({raw_start:.3f}s to {raw_end:.3f}s)."
                    )
                raw_end = raw_start + 0.01

            repeated = re.fullmatch(
                r"([A-Za-zÀ-ÿ]{1,4})(?:[-–—]\1){1,}([.,!?;:]?)",
                text,
                flags=re.IGNORECASE,
            )
            pieces = [repeated.group(1)] * (len(re.findall(r"[-–—]", text)) + 1) if repeated else [text]
            if repeated and repeated.group(2):
                pieces[-1] += repeated.group(2)
            elif not repeated:
                # Some rapid ad-libs are emitted as one unhyphenated token
                # ("hahaha", "ohohoh"). Split only exact repeated 1-4 letter
                # syllable patterns; ordinary words remain untouched.
                punctuation_match = re.search(r"([.,!?;:]+)$", text)
                punctuation = punctuation_match.group(1) if punctuation_match else ""
                core = text[:-len(punctuation)] if punctuation else text
                for syllable_width in (1, 2, 3, 4):
                    if len(core) >= syllable_width * 2 and len(core) % syllable_width == 0:
                        syllable = core[:syllable_width]
                        if all(
                            core[offset:offset + syllable_width].lower() == syllable.lower()
                            for offset in range(0, len(core), syllable_width)
                        ):
                            pieces = [syllable] * (len(core) // syllable_width)
                            if punctuation:
                                pieces[-1] += punctuation
                            break

            piece_duration = (raw_end - raw_start) / len(pieces)
            for piece_index, piece in enumerate(pieces):
                piece_start = raw_start + piece_index * piece_duration
                piece_end = raw_end if piece_index == len(pieces) - 1 else raw_start + (piece_index + 1) * piece_duration
                raw_occurrences.append({
                    "text": piece,
                    "raw_start": piece_start,
                    "raw_end": piece_end,
                    "source_index": source_index,
                })

        if not raw_occurrences:
            raise RuntimeError(
                "Whisper did not return usable word-level timestamps. "
                "The audio was not assigned fabricated phrase-level timestamps; retry transcription."
            )

        # Verify that chunk offsets produced a chronological full-file timeline.
        # Small timestamp ties are allowed; each occurrence is still assigned its
        # own positive-duration final window by the allocator below.
        for previous, current in zip(raw_occurrences, raw_occurrences[1:]):
            if current["raw_start"] < previous["raw_start"] - 0.001:
                raise RuntimeError(
                    "Whisper timestamps remain out of order after 30-second chunk-offset correction. "
                    "The transcript was not saved to avoid a scrambled lyric timeline."
                )

        # Group phrases after stable chronological ordering, using original acoustic gaps.
        # Allocate the complete transcript span into contiguous, millisecond
        # windows. This removes overlaps and timing gaps while preserving each
        # occurrence's relative duration. Stable input order breaks exact ties,
        # so "yeah yeah yeah" can never collapse into one timestamp.
        raw_occurrences.sort(key=lambda word: (word["raw_start"], word["source_index"]))
        # Rebuild phrase ranges after sorting, using the original acoustic pauses.
        phrase_ranges = []
        current_indices = []
        for index, word in enumerate(raw_occurrences):
            if current_indices:
                previous = raw_occurrences[current_indices[-1]]
                phrase_start = raw_occurrences[current_indices[0]]["raw_start"]
                pause = word["raw_start"] - previous["raw_end"]
                phrase_duration = word["raw_end"] - phrase_start
                if pause >= 0.60 or phrase_duration >= 4.5 or len(current_indices) >= 9:
                    phrase_ranges.append((current_indices[0], current_indices[-1] + 1))
                    current_indices = []
            current_indices.append(index)
        if current_indices:
            phrase_ranges.append((current_indices[0], current_indices[-1] + 1))

        timeline_start_ms = round(min(word["raw_start"] for word in raw_occurrences) * 1000)
        timeline_end_ms = round(max(word["raw_end"] for word in raw_occurrences) * 1000)
        occurrence_count = len(raw_occurrences)
        span_ms = timeline_end_ms - timeline_start_ms
        minimum_window_ms = 10 if span_ms >= occurrence_count * 10 else 1
        if span_ms < occurrence_count * minimum_window_ms:
            raise RuntimeError(
                "Whisper returned too many repeated word occurrences for the available timestamp precision. "
                "Retry transcription with a clearer vocal track."
            )

        weights = [max(0.001, word["raw_end"] - word["raw_start"]) for word in raw_occurrences]
        total_weight = sum(weights)
        words = []
        cursor_ms = timeline_start_ms
        cumulative_weight = 0.0
        for index, (word, weight) in enumerate(zip(raw_occurrences, weights)):
            cumulative_weight += weight
            if index == occurrence_count - 1:
                boundary_ms = timeline_end_ms
            else:
                proposed_ms = timeline_start_ms + round(
                    (timeline_end_ms - timeline_start_ms) * cumulative_weight / total_weight
                )
                latest_allowed_ms = timeline_end_ms - (occurrence_count - index - 1) * minimum_window_ms
                boundary_ms = max(cursor_ms + minimum_window_ms, min(proposed_ms, latest_allowed_ms))
            words.append({
                "text": word["text"],
                "start": round(cursor_ms / 1000, 3),
                "end": round(boundary_ms / 1000, 3),
            })
            cursor_ms = boundary_ms

        # Enforce the final public contract after millisecond rounding: every
        # occurrence gets a positive-duration window, adjacent windows touch
        # exactly, and repeated text is never deduplicated.
        for index, word in enumerate(words):
            if word["end"] <= word["start"]:
                raise RuntimeError(
                    f"Whisper produced a zero-length timestamp for occurrence {index + 1} ('{word['text']}')."
                )
            if index and word["start"] != words[index - 1]["end"]:
                raise RuntimeError(
                    f"Whisper timeline is not contiguous between occurrences {index} and {index + 1}."
                )
        if words[-1]["end"] != round(timeline_end_ms / 1000, 3):
            raise RuntimeError("Whisper timeline did not reach the final audio word boundary.")

        # Phrase timestamps are derived from their own word occurrences. Since
        # the word timeline is contiguous, phrase windows are also sequential
        # and cannot overlap or duplicate a boundary occurrence.
        phrase_chunks = []
        for first_index, after_last_index in phrase_ranges:
            phrase_words = words[first_index:after_last_index]
            if not phrase_words:
                continue
            phrase_chunks.append({
                "text": " ".join(word["text"] for word in phrase_words).strip(),
                "timestamp": [phrase_words[0]["start"], phrase_words[-1]["end"]],
                "words": phrase_words,
            })

        return {
            "text": str(result.get("text") or "").strip(),
            "chunks": phrase_chunks,
            "words": words,
        }


worker = WhisperWorker()


def authorize(request: Request):
    expected = os.environ.get("APP_API_TOKEN", "")
    supplied = request.headers.get("authorization", "")
    if not expected or not secrets.compare_digest(supplied, f"Bearer {expected}"):
        raise HTTPException(status_code=401, detail="Unauthorized.")


@web.post("/submit")
async def submit(request: Request):
    authorize(request)
    payload = await request.json()
    audio_b64 = str(payload.get("audio_base64") or "")
    filename = str(payload.get("filename") or "song.mp3")
    if not audio_b64:
        raise HTTPException(status_code=400, detail="An audio file is required.")
    if len(audio_b64) > 140_000_000:
        raise HTTPException(status_code=413, detail="Audio file is too large for this endpoint.")
    call = worker.transcribe.spawn(audio_b64, filename)
    return {"call_id": call.object_id, "status": "queued"}


@web.get("/result/{call_id}")
async def result(call_id: str, request: Request):
    authorize(request)
    try:
        output = modal.FunctionCall.from_id(call_id).get(timeout=0)
    except TimeoutError:
        return {"call_id": call_id, "status": "running"}
    except Exception as exc:
        raise HTTPException(status_code=500, detail=f"Whisper transcription failed: {exc}") from exc
    return {"status": "completed", **output}


@app.function(image=image, secrets=[hf_secret], scaledown_window=60)
@modal.asgi_app()
def web_app():
    return web
