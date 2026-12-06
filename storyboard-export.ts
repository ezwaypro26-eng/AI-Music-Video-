import { execFile } from "node:child_process";
import { writeFile } from "node:fs/promises";
import { promisify } from "node:util";

const run = promisify(execFile);
const fps = 30;

export async function encodeStoryboard(options: {
  shots: Array<{ image: string; startSec: number; endSec: number }>;
  song: string;
  width: number;
  height: number;
  title: string;
  tagline: string;
  cwd: string;
  onShot: (index: number, complete: boolean) => void;
}) {
  const { shots, song, width, height, title, tagline, cwd, onShot } = options;
  const start = shots[0].startSec;
  const boundary = (seconds: number) => Math.round((seconds - start) * fps);
  const duration = boundary(shots.at(-1)!.endSec) / fps;
  const ffmpeg = (args: string[]) => run("ffmpeg", ["-nostdin", "-v", "error", "-y", ...args], { cwd, timeout: 180_000 });

  if (title) await writeFile(`${cwd}/title.txt`, title);
  if (tagline) await writeFile(`${cwd}/tagline.txt`, tagline);
  const clips: string[] = [];
  for (const [index, shot] of shots.entries()) {
    onShot(index, false);
    const frames = boundary(shots[index + 1]?.startSec ?? shot.endSec) - boundary(shot.startSec);
    // Cut at the next shot's song timestamp. Hold the previous image through gaps.
    // Oversample before the move to reduce visible one-pixel steps on slow pushes.
    const progress = `on/${Math.max(1, frames - 1)}`;
    const move = index % 2 === 0 ? progress : `1-${progress}`;
    const filters = [
      `scale=${width}:${height}:force_original_aspect_ratio=decrease:force_divisible_by=2`,
      `pad=${width}:${height}:(ow-iw)/2:(oh-ih)/2:black`,
      "scale=iw*2:ih*2",
      `zoompan=z='1+0.045*(${move})':x='(iw-iw/zoom)/2':y='(ih-ih/zoom)/2':d=${frames}:s=${width}x${height}:fps=${fps}`,
      "setsar=1", "format=yuv420p",
    ];
    if (index === 0 && (title || tagline)) {
      filters.push("drawbox=x=0:y=ih*0.70:w=iw:h=ih*0.30:color=black@0.66:t=fill");
      if (title) filters.push(`drawtext=textfile=title.txt:expansion=none:fontcolor=0xFFD481:fontsize=${Math.floor(Math.min(height * 0.065, width * 0.88 / title.length))}:x=(w-tw)/2:y=h*0.75`);
      if (tagline) filters.push(`drawtext=textfile=tagline.txt:expansion=none:fontcolor=white:fontsize=${Math.floor(Math.min(height * 0.033, width * 0.88 / tagline.length))}:x=(w-tw)/2:y=h*0.85`);
    }
    const clip = `shot-${index}.mp4`;
    await ffmpeg(["-i", shot.image, "-filter_threads", "1",
      "-vf", filters.join(","), "-frames:v", String(frames), "-an", "-c:v", "libx264",
      "-threads", "2", "-preset", "veryfast", "-crf", "19", clip]);
    clips.push(`file '${clip}'`);
    onShot(index, true);
  }

  await writeFile(`${cwd}/shots.txt`, clips.join("\n") + "\n");
  await ffmpeg(["-f", "concat", "-safe", "1", "-i", "shots.txt", "-ss", String(start), "-i", song,
    "-map", "0:v", "-map", "1:a", "-t", String(duration), "-c:v", "copy", "-af", "apad",
    "-c:a", "aac", "-b:a", "320k", "-movflags", "+faststart", "storyboard.mp4"]);
}
