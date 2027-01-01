import { mediaAdmissionPolicy } from "./media-admission.js";
import fs from "node:fs/promises";
import path from "node:path";
import net from "node:net";
import os from 'node:os';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import sharp from "sharp";
import zlib from "node:zlib";
import { db, transaction } from "../db/database.js";
import { env } from "../config/env.js";
import { HttpError } from "../lib/http-error.js";
import { compressVideoBuffer, transcodeVoiceBuffer } from "../services/video-compression.service.js";
import {
  isCloudinaryEnabled,
  uploadCloudinaryBuffer,
} from "../services/cloudinary.service.js";
import { id, now } from "./core.js";
import { assertSafeFilename } from "./content-policy.js";
import { inspectImageProvenance } from "../services/image-provenance.service.js";
import { privateRoot, databaseMediaStorage, saveMediaPayload, cloudMediaUrl } from './media-file-storage.js';
import { MAX_PRIVATE_MEDIA_BYTES } from './media-payload-crypto.js';
export { privateRoot } from './media-file-storage.js';
const execFileAsync = promisify(execFile);
async function scanWithCli(buffer) {
  const candidates = [process.env.CLAMSCAN_PATH, '/usr/local/clamav/bin/clamscan', '/usr/local/bin/clamscan', 'clamscan'].filter(Boolean);
  const directory = await fs.mkdtemp(path.join(os.tmpdir(), 'gleenc-scan-'));
  const file = path.join(directory, 'upload');
  try {
    await fs.writeFile(file, buffer, { mode: 0o600 });
    const signatureDirectory = process.env.CLAMAV_DATABASE_PATH || path.join(os.homedir(), '.gleenc', 'clamav');
    const signatures = await fs.readdir(signatureDirectory).then(files => files.some(name => /^(main|daily|bytecode)\.(cvd|cld)$/.test(name))).catch(() => false);
    const scanArguments = ['--no-summary', '--stdout', ...(signatures ? [`--database=${signatureDirectory}`] : []), file];
    for (const command of candidates) {
      try { await execFileAsync(command, scanArguments, { timeout: 120000, maxBuffer: 1024 * 1024 }); return; }
      catch (error) {
        if (error?.code === 'ENOENT') continue;
        if (error?.code === 1) throw new HttpError(422, 'This file did not pass the safety scan.');
        throw new HttpError(503, 'File scanner is unavailable or its virus definitions need updating.');
      }
    }
    throw new HttpError(503, 'File scanning is unavailable. Install ClamAV or start clamd.');
  } finally { await fs.rm(directory, { recursive: true, force: true }); }
}
async function scan(buffer) {
  if (env.nodeEnv === "test") return;
  const host = process.env.CLAMAV_HOST;
  if (!host) return scanWithCli(buffer);
  try { await new Promise((resolve, reject) => {
    const socket = net.createConnection({
      host,
      port: Number(process.env.CLAMAV_PORT || 3310),
    });
    let response = "";
    socket.setTimeout(30000, () =>
      socket.destroy(new Error("File scanner timeout.")),
    );
    socket.on("error", () =>
      reject(new HttpError(503, "File scanning is unavailable.")),
    );
    socket.on("data", (chunk) => {
      response += chunk.toString();
      if (response.length > 4096)
        socket.destroy(new Error("Invalid scanner response."));
      if (response.includes("\0")) {
        socket.end();
        if (/: OK\0/.test(response)) resolve();
        else
          reject(new HttpError(422, "This file did not pass the safety scan."));
      }
    });
    socket.on("end", () => {
      if (!response.includes("\0"))
        reject(new HttpError(503, "Incomplete file scan."));
    });
    socket.on("connect", () => {
      socket.write("zINSTREAM\0");
      for (let offset = 0; offset < buffer.length; offset += 65536) {
        const chunk = buffer.subarray(offset, offset + 65536),
          size = Buffer.alloc(4);
        size.writeUInt32BE(chunk.length);
        socket.write(size);
        socket.write(chunk);
      }
      socket.write(Buffer.alloc(4));
    });
  }); } catch (error) {
    if (error instanceof HttpError && error.status === 422) throw error;
    return scanWithCli(buffer);
  }
}
function detect(buffer, kind) {
  if (kind === "document" || kind === "digital") {
    if (buffer.subarray(0, 4).equals(Buffer.from([80, 75, 3, 4]))) {
      validateArchive(buffer);
      return { extension: "zip", mime: "application/zip" };
    }
    if (buffer.subarray(0, 5).toString() === "%PDF-")
      return { extension: "pdf", mime: "application/pdf" };
    // Keep the first production release narrow: no executable archives or macro Office files.
    if (
      buffer.length &&
      !buffer.includes(0) &&
      !buffer.toString("utf8").includes("\uFFFD") &&
      !/<(?:script|html|iframe)\b/i.test(buffer.toString("utf8"))
    )
      return { extension: "txt", mime: "text/plain" };
    throw new HttpError(
      415,
      "Use a PDF, plain text or ZIP/Office template archive.",
    );
  }
  if (buffer.length >= 16 && buffer.subarray(4, 8).toString() === "ftyp")
    return {
      extension: kind === "voice" ? "m4a" : "mp4",
      mime: kind === "voice" ? "audio/mp4" : "video/mp4",
    };
  if (["video", "chat_video", "delivery_video", "voice"].includes(kind) && buffer.length >= 4 && buffer.subarray(0, 4).equals(Buffer.from([0x1a, 0x45, 0xdf, 0xa3])))
    return { extension: "webm", mime: kind === "voice" ? "audio/webm" : "video/webm" };
  if (
    kind === "voice" &&
    buffer.subarray(0, 4).toString() === "RIFF" &&
    buffer.subarray(8, 12).toString() === "WAVE"
  )
    return { extension: "wav", mime: "audio/wav" };
  throw new HttpError(
    415,
    "Choose a supported MP4 video or M4A/WAV recording.",
  );
}
export async function storeMedia(userId, file, kind, scope = "product", trim = {}) {
  if (!file?.buffer?.length) throw new HttpError(422, "Choose a file.");
  if (!['product', 'social', 'story', 'chat', 'delivery'].includes(scope)) throw new HttpError(422, "Invalid upload purpose.");
  if (scope === 'story' && !['image','video'].includes(kind)) throw new HttpError(422, 'Choose an image or video for a story.');
  if (scope === 'chat' && !['chat_image','chat_video','voice','document'].includes(kind)) throw new HttpError(422, 'Choose a private chat attachment.');
  if ((['delivery_photo','delivery_video'].includes(kind)) !== (scope==='delivery')) throw new HttpError(422,'Choose private delivery evidence as the upload purpose.');
  if ((kind === 'chat_video' || kind === 'chat_image') && scope !== 'chat') throw new HttpError(422, "Choose chat upload purpose.");
  if (file.buffer.length > 256 * 1024 * 1024) throw new HttpError(413, "The selected file is too large to process.");
  assertSafeFilename(file.originalname);
  const admission = mediaAdmissionPolicy(env);
  if (admission.blockedInLive) throw new HttpError(503, "Antivirus scanning must be configured for live payments.");
  const betaMediaMode = admission.limitedBeta;

  if (betaMediaMode) {
    const allowedKinds = [
      "image", "review", "avatar", "cover",
      "receipt", "chat_image", "evidence",
      "video", "chat_video", "delivery_photo", "delivery_video"
    ];

    if (!allowedKinds.includes(kind)) {
      throw new HttpError(
        503,
        "This upload requires antivirus scanning."
      );
    }

    if (!isCloudinaryEnabled()) {
      throw new HttpError(
        503,
        "Cloud media storage is unavailable."
      );
    }

    const betaLimit =
      ["video", "chat_video", "delivery_video"].includes(kind)
        ? 25 * 1024 * 1024
        : 8 * 1024 * 1024;

    if (file.buffer.length > betaLimit) {
      throw new HttpError(
        413,
        "File exceeds the beta upload size limit."
      );
    }
  } else {
    await scan(file.buffer);
  }
  let buffer = file.buffer,
    detected;
  let provenance = { use: 'none', source: 'none' };
  const imageHeader=(buffer[0]===255&&buffer[1]===216) || buffer.subarray(0,8).equals(Buffer.from([137,80,78,71,13,10,26,10])) || (buffer.subarray(0,4).toString()==='RIFF' && buffer.subarray(8,12).toString()==='WEBP');
  if(kind==='digital'&&imageHeader){const meta=await sharp(buffer,{limitInputPixels:24000000}).metadata();if(!['jpeg','png','webp'].includes(meta.format))throw new HttpError(415,'Choose a supported image.');detected={extension:meta.format==='jpeg'?'jpg':meta.format,mime:'image/'+meta.format};}
  else if ((kind==='document'&&imageHeader) ||
    [
      "image",
      "review",
      "avatar",
      "cover",
      "receipt",
      "chat_image",
      "evidence",
      "delivery_photo",
    ].includes(kind)
  ) {
    try {
      const image = sharp(buffer, { limitInputPixels: 24000000 });
      const meta = await image.metadata();
      if (!["jpeg", "png", "webp"].includes(meta.format)) throw new Error();
      if (scope === 'product' && kind === 'image') provenance = await inspectImageProvenance(buffer, `image/${meta.format}`);
      const maximum = (scope === 'product' ? 4 : 3) * 1024 * 1024;
      let quality = 88;
      for (let attempt = 0; attempt < 5; attempt += 1) {
        buffer = await image.clone().rotate().resize({ width: 2400, height: 2400, fit: "inside", withoutEnlargement: true }).webp({ quality }).toBuffer();
        if (buffer.length <= maximum) break;
        quality = Math.max(45, quality - 10);
      }
      if (buffer.length > maximum) throw new HttpError(422, `This image could not be compressed below ${(maximum / 1024 / 1024).toFixed(0)} MB.`);
      detected = { extension: "webp", mime: "image/webp" };
    } catch (error) {
      if (error instanceof HttpError) throw error;
      throw new HttpError(415, "Choose a valid JPEG, PNG or WebP image.");
    }
  } else {
    detected = detect(buffer, kind);
    if (kind === "video" || kind === "chat_video" || kind === "delivery_video") {
      buffer = await compressVideoBuffer(buffer, detected.extension, {
        maxBytes: (scope === 'product' ? 20 : 10) * 1024 * 1024,
        fastMobile: scope === 'story' || scope === 'social' || scope==='delivery',
        maxDuration: scope==='delivery' ? 25 : scope === 'product' || scope === 'chat' ? undefined : scope === 'story' ? 90 : 120,
        ...(scope === 'story' ? { trimStart: trim.startSeconds, trimDuration: trim.durationSeconds } : {}),
      });
      detected = { extension: "mp4", mime: "video/mp4" };
      if (!betaMediaMode) await scan(buffer);
    } else if (kind === "voice" && detected.extension === "webm") {
      buffer = await transcodeVoiceBuffer(buffer);
      detected = { extension: "m4a", mime: "audio/mp4" };
      if (!betaMediaMode) await scan(buffer);
    }
  }
  const finalMaximum = ['video','chat_video','delivery_video'].includes(kind) ? (scope === 'product' ? 20 : 10) * 1024 * 1024 : (scope === 'product' ? 4 : 3) * 1024 * 1024;
  if ((['video','chat_video','delivery_video'].includes(kind) || ['image','review','avatar','cover','chat_image','evidence','delivery_photo'].includes(kind)) && buffer.length > finalMaximum)
    throw new HttpError(413, `The selected ${['video','chat_video','delivery_video'].includes(kind) ? 'video' : 'image'} could not be compressed to its size limit.`);
  const mediaId = id("media");
  let publicUrl = "";
  const publicKind = ["image", "video", "avatar", "cover", "review"].includes(
    kind,
  );
  const durable = databaseMediaStorage;
  const publiclyShareable = publicKind && scope !== "story";
  const cloudPublic = publiclyShareable && isCloudinaryEnabled();
  if (durable && !cloudPublic && buffer.length > MAX_PRIVATE_MEDIA_BYTES) {
    throw new HttpError(413, 'Private file exceeds the hosted 16 MB limit.');
  }
  const target = durable ? '' : path.join(privateRoot, mediaId + "." + detected.extension);
  if (target) {
    await fs.mkdir(privateRoot, { recursive: true, mode: 0o700 });
    await fs.writeFile(target, buffer, { flag: "wx", mode: 0o600 });
  }
  try {
    if (cloudPublic) {
      const result = await uploadCloudinaryBuffer(buffer, {
        folder: env.cloudinaryFolder + "/shared",
        publicId: mediaId,
        resourceType: kind === "video" ? "video" : "image",
      });
      publicUrl = result.secure_url;
      if (durable && !cloudMediaUrl(publicUrl)) throw new HttpError(503, 'Unexpected cloud storage response.');
    } else if (publiclyShareable) publicUrl = "/api/v2/media/" + mediaId + "/public";
    transaction(() => {
      db.prepare(
        "INSERT INTO shared_media(id,owner_id,kind,mime_type,name,bytes,private_path,public_url,scan_status,provenance_json,access_scope,created_at) VALUES(?,?,?,?,?,?,?,?,?,?,?,?)",
      ).run(
        mediaId, userId, kind, detected.mime,
        path.basename(file.originalname || "file").replace(/[^a-zA-Z0-9 ._-]/g, "").slice(0, 120) || "file",
        buffer.length, target, publicUrl, "clean", JSON.stringify(provenance), scope, now(),
      );
      if (durable && !cloudPublic) saveMediaPayload(mediaId, buffer);
    });
  } catch (error) {
    if (target) await fs.rm(target, { force: true });
    throw error;
  }
  return {
    id: mediaId,
    kind,
    mimeType: detected.mime,
    bytes: buffer.length,
    url: publicUrl || null,
  };
}
export function ownedMedia(userId, ids, kinds, {story = false} = {}) {
  return ids.map((mediaId) => {
    const row = db
      .prepare(
        "SELECT * FROM shared_media WHERE id=? AND owner_id=? AND scan_status=?",
      )
      .get(mediaId, userId, "clean");
    if (!row || !kinds.includes(row.kind) || (story ? row.access_scope !== "story" : ["story","legacy_story"].includes(row.access_scope)))
      throw new HttpError(
        422,
        "A selected file is unavailable or does not belong to you.",
      );
    return row;
  });
}

function validateArchive(buffer) {
  let end = -1;
  for (let i = buffer.length - 22; i >= Math.max(0, buffer.length - 65557); i--)
    if (buffer.readUInt32LE(i) === 0x06054b50) {
      end = i;
      break;
    }
  if (end < 0 || buffer.readUInt16LE(end + 4) || buffer.readUInt16LE(end + 6))
    throw new HttpError(415, "Use a standard single-volume archive.");
  const entries = buffer.readUInt16LE(end + 10),
    central = buffer.readUInt32LE(end + 16);
  if (entries > 500 || !entries || central >= end)
    throw new HttpError(415, "Archive has too many entries or is invalid.");
  let cursor = central,
    total = 0;
  for (let i = 0; i < entries; i++) {
    if (cursor + 46 > end || buffer.readUInt32LE(cursor) !== 0x02014b50)
      throw new HttpError(415, "Invalid archive directory.");
    const flags = buffer.readUInt16LE(cursor + 8),
      method = buffer.readUInt16LE(cursor + 10),
      compressed = buffer.readUInt32LE(cursor + 20),
      expanded = buffer.readUInt32LE(cursor + 24),
      nameLength = buffer.readUInt16LE(cursor + 28),
      extra = buffer.readUInt16LE(cursor + 30),
      comment = buffer.readUInt16LE(cursor + 32),
      offset = buffer.readUInt32LE(cursor + 42),
      name = buffer
        .subarray(cursor + 46, cursor + 46 + nameLength)
        .toString("utf8")
        .replaceAll("\\", "/");
    if (
      flags & 1 ||
      ![0, 8].includes(method) ||
      name.startsWith("/") ||
      name.split("/").includes("..") ||
      name.includes("\0") ||
      /^[A-Za-z]:/.test(name) ||
      /\.(exe|dll|scr|com|bat|cmd|ps1|msi|docm|xlsm|pptm)$/i.test(name) ||
      ((buffer.readUInt32LE(cursor + 38) >>> 16) & 0xf000) === 0xa000
    )
      throw new HttpError(
        415,
        "Archive contains an unsupported or unsafe entry.",
      );
    total += expanded;
    if (
      total > 100 * 1024 * 1024 ||
      expanded > 16 * 1024 * 1024 ||
      expanded > Math.max(1024 * 1024, compressed * 200)
    )
      throw new HttpError(413, "Archive expansion exceeds the limit.");
    if (offset + 30 >= central || buffer.readUInt32LE(offset) !== 0x04034b50)
      throw new HttpError(415, "Invalid archive entry.");
    const start =
      offset +
      30 +
      buffer.readUInt16LE(offset + 26) +
      buffer.readUInt16LE(offset + 28);
    if (start + compressed > central)
      throw new HttpError(415, "Invalid archive size.");
    try {
      const output =
        method === 8
          ? zlib.inflateRawSync(buffer.subarray(start, start + compressed), {
              maxOutputLength: Math.max(1, expanded),
            })
          : buffer.subarray(start, start + compressed);
      if (output.length !== expanded) throw new Error();
    } catch {
      throw new HttpError(415, "Archive contents could not be validated.");
    }
    cursor += 46 + nameLength + extra + comment;
  }
  if (cursor > end) throw new HttpError(415, "Invalid archive directory.");
}
