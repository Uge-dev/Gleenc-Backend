import fs from "node:fs/promises";
import { execFile } from "node:child_process";
import { createRequire } from "node:module";
import { promisify } from "node:util";
import sharp from "sharp";
import { withMediaFile } from "./media-file-storage.js";

const require = createRequire(import.meta.url);
const run = promisify(execFile);

// A small snapshot belongs to the private chat message, so it remains visible
// after the original 24-hour story media has been removed.
export async function storyReplyPreview(media) {
  if (!media || !["image", "video"].includes(media.kind)) return null;
  return withMediaFile(media, async target => {
    let source;
    if (media.kind === "video") {
      let binary = process.env.FFMPEG_PATH;
      if (!binary) {
        try { binary = require("@ffmpeg-installer/ffmpeg").path; }
        catch { binary = "ffmpeg"; }
      }
      const result = await run(binary, ["-hide_banner", "-loglevel", "error", "-ss", "0", "-i", target, "-frames:v", "1", "-vf", "scale=120:-1", "-f", "image2pipe", "-vcodec", "mjpeg", "pipe:1"], { timeout: 7000, maxBuffer: 512 * 1024, encoding: "buffer" });
      source = result.stdout;
    } else if (media.kind === "image") {
      source = await fs.readFile(target);
    } else return null;
    const thumbnail = await sharp(source, { limitInputPixels: 24_000_000 }).resize({ width: 120, height: 120, fit: "inside", withoutEnlargement: true }).jpeg({ quality: 55 }).toBuffer();
    return thumbnail.length <= 24_000 ? `data:image/jpeg;base64,${thumbnail.toString("base64")}` : null;
  }, { allowPublicCloud: true });
}
