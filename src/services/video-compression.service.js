import { spawn } from "node:child_process";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { createRequire } from 'node:module';
import { HttpError } from "../lib/http-error.js";

const require = createRequire(import.meta.url);
function executable(name) {
  const explicit = process.env[name === 'ffmpeg' ? 'FFMPEG_PATH' : 'FFPROBE_PATH'];
  if (explicit) return explicit;
  try { return require(name === 'ffmpeg' ? '@ffmpeg-installer/ffmpeg' : '@ffprobe-installer/ffprobe').path; }
  catch { return name; }
}

const MAX_INPUT_BYTES = 256 * 1024 * 1024;
const MAX_OUTPUT_BYTES = 100 * 1024 * 1024;

async function run(command, args, timeoutMs = 120_000) {
  let executablePath = command;
  let temporaryDirectory = '';
  if (command.includes(`${path.sep}@ffprobe-installer${path.sep}`)) {
    try { await fs.chmod(command, 0o755); }
    catch {
      temporaryDirectory = await fs.mkdtemp(path.join(os.tmpdir(), 'gleenc-ffprobe-'));
      executablePath = path.join(temporaryDirectory, 'ffprobe');
      await fs.copyFile(command, executablePath);
      await fs.chmod(executablePath, 0o700);
    }
  }
  try { return await new Promise((resolve, reject) => {
    const child = spawn(executablePath, args, { stdio: ["ignore", "pipe", "pipe"] });
    let stdout = "";
    let stderr = "";
    const timeout = setTimeout(() => child.kill("SIGKILL"), timeoutMs);
    child.stdout.setEncoding("utf8").on("data", (chunk) => {
      stdout = (stdout + chunk).slice(-4000);
    });
    child.stderr.setEncoding("utf8").on("data", (chunk) => {
      stderr = (stderr + chunk).slice(-4000);
    });
    child.once("error", (error) => {
      clearTimeout(timeout);
      reject(error);
    });
    child.once("close", (code) => {
      clearTimeout(timeout);
      if (code === 0) resolve(stdout.trim());
      else reject(new Error(stderr.trim() || `${command} exited with code ${code}`));
    });
  }); } finally { if (temporaryDirectory) await fs.rm(temporaryDirectory, { recursive: true, force: true }); }
}

export async function compressVideoBuffer(buffer, extension, options = {}) {
  if (!Buffer.isBuffer(buffer) || !buffer.length || buffer.length > MAX_INPUT_BYTES)
    throw new HttpError(413, "Video uploads must be 256 MB or smaller.");
  if (!["mp4", "webm"].includes(extension))
    throw new HttpError(415, "Choose a supported MP4 or WebM video.");

  const directory = await fs.mkdtemp(path.join(os.tmpdir(), "gleenc-video-"));
  const input = path.join(directory, `source.${extension}`);
  const output = path.join(directory, "compressed.mp4");
  try {
    await fs.writeFile(input, buffer, { mode: 0o600 });
    const durationText = await run(
      executable('ffprobe'),
      ["-v", "error", "-show_entries", "format=duration", "-of", "default=noprint_wrappers=1:nokey=1", input],
      30_000,
    );
    const sourceDuration = Number(durationText);
    if (!Number.isFinite(sourceDuration) || sourceDuration <= 0)
      throw new Error("Video duration could not be read.");
    const trimStart = options.trimStart === undefined ? 0 : Number(options.trimStart);
    const trimDuration = options.trimDuration === undefined ? null : Number(options.trimDuration);
    if (!Number.isFinite(trimStart) || trimStart < 0 || trimStart >= sourceDuration || (trimDuration !== null && (!Number.isFinite(trimDuration) || trimDuration <= 0 || trimStart + trimDuration > sourceDuration + 0.5)))
      throw new HttpError(422, "Choose a valid video segment.");
    const duration = trimDuration ?? sourceDuration;
    if (Number.isFinite(options.maxDuration) && duration > options.maxDuration)
      throw new HttpError(422, `Videos must be ${options.maxDuration} seconds or shorter.`);

    const maxOutputBytes = Math.min(MAX_OUTPUT_BYTES, Number(options.maxBytes) || MAX_OUTPUT_BYTES);
    const targetBytes = Math.min(maxOutputBytes, Math.floor(buffer.length * 0.8));
    let videoRate = Math.max(96_000, Math.floor((targetBytes * 8 / duration) * 0.88) - 96_000);
    for (let attempt = 0; attempt < 3; attempt += 1) {
      await fs.rm(output, { force: true });
      await run(executable('ffmpeg'), [
        "-y", "-loglevel", "error", "-filter_threads", "1", ...(trimStart ? ["-ss", String(trimStart)] : []), "-i", input, ...(trimDuration !== null ? ["-t", String(trimDuration)] : []),
        "-map", "0:v:0", "-map", "0:a?",
        "-vf", options.fastMobile ? "scale=w='max(2,trunc(iw*min(1,min(960/iw,960/ih))/2)*2)':h='max(2,trunc(ih*min(1,min(960/iw,960/ih))/2)*2)'" : "scale=w='min(1280,iw)':h=-2",
        "-c:v", "libx264", "-preset", options.fastMobile ? "superfast" : "veryfast", "-threads", "2",
        "-b:v", String(videoRate), "-maxrate", String(videoRate), "-bufsize", String(videoRate * 2),
        "-c:a", "aac", "-b:a", "96k", "-movflags", "+faststart", output,
      ]);
      const stat = await fs.stat(output);
      if (stat.size <= maxOutputBytes)
        return await fs.readFile(output);
      videoRate = Math.max(64_000, Math.floor(videoRate * Math.min(0.72, targetBytes / stat.size * 0.92)));
    }
    const finalStat = await fs.stat(output).catch(() => null);
    if (finalStat?.size && finalStat.size <= maxOutputBytes) {
      if (extension === "webm" || finalStat.size < buffer.length)
        return await fs.readFile(output);
      if (extension === "mp4") return buffer;
    }
    throw new HttpError(422, "This video could not be compressed to the supported size.");
  } catch (error) {
    if (error instanceof HttpError) throw error;
    if (error?.code === "ENOENT")
      throw new HttpError(503, "Video compression is unavailable. Run npm ci in Backend to install the FFmpeg and FFprobe binaries.");
    throw new HttpError(422, "Video could not be compressed. Choose a playable MP4 or WebM file.");
  } finally {
    await fs.rm(directory, { recursive: true, force: true });
  }
}

export async function transcodeVoiceBuffer(buffer) {
  if (!Buffer.isBuffer(buffer) || !buffer.length || buffer.length > MAX_INPUT_BYTES)
    throw new HttpError(413, "Voice recording is too large to upload.");
  const directory = await fs.mkdtemp(path.join(os.tmpdir(), "gleenc-voice-"));
  const input = path.join(directory, "recording.webm");
  const output = path.join(directory, "recording.m4a");
  try {
    await fs.writeFile(input, buffer, { mode: 0o600 });
    const streams = await run(executable('ffprobe'), ["-v", "error", "-show_entries", "stream=codec_type", "-of", "csv=p=0", input], 30_000);
    const kinds = streams.split(/\s+/);
    if (!kinds.includes('audio') || kinds.includes('video')) throw new HttpError(415, "Choose an audio-only voice recording.");
    await run(executable('ffmpeg'), ["-y", "-loglevel", "error", "-i", input, "-vn", "-c:a", "aac", "-b:a", "64k", "-movflags", "+faststart", output], 10 * 60_000);
    const result = await fs.readFile(output);
    if (!result.length || result.length > MAX_INPUT_BYTES) throw new HttpError(413, "Voice recording is too large to upload.");
    return result;
  } catch (error) {
    if (error instanceof HttpError) throw error;
    if (error?.code === 'ENOENT') throw new HttpError(503, "Audio conversion is unavailable. Install FFmpeg and FFprobe on the backend.");
    throw new HttpError(422, "The voice recording could not be processed.");
  } finally {
    await fs.rm(directory, { recursive: true, force: true });
  }
}
