import { logOperationalError } from "../lib/operational-log.js";
import { v2 as cloudinary } from "cloudinary";
import { env } from "../config/env.js";

let configured = false;

export function isCloudinaryEnabled() {
  return env.storageProvider === "cloudinary";
}

export function configureCloudinary() {
  if (!isCloudinaryEnabled() || configured) return;

  cloudinary.config({
    cloud_name: env.cloudinaryCloudName,
    api_key: env.cloudinaryApiKey,
    api_secret: env.cloudinaryApiSecret,
    secure: true,
  });

  configured = true;
}

function uploadOnce(buffer, options) {
  return new Promise((resolve, reject) => {
    const upload = cloudinary.uploader.upload_stream(
      {
        folder: options.folder || env.cloudinaryFolder,
        public_id: options.publicId,
        resource_type: options.resourceType || "image",
        overwrite: false,
        use_filename: false,
        unique_filename: !options.publicId,
        timeout: 300_000,
        format: options.format,
        tags: ["gleenc", options.tag].filter(Boolean),
      },
      (error, result) => {
        if (error) {
          reject(error);
          return;
        }

        resolve(result);
      },
    );

    upload.end(buffer);
  });
}

async function uploadedResource(options) {
  if (!options.publicId) return null;
  try {
    return await cloudinary.api.resource(`${options.folder || env.cloudinaryFolder}/${options.publicId}`, {
      resource_type: options.resourceType || 'image',
    });
  } catch (error) {
    if (error?.http_code === 404) return null;
    return null;
  }
}

export async function uploadCloudinaryBuffer(buffer, options = {}) {
  configureCloudinary();
  try {
    return await uploadOnce(buffer, options);
  } catch (error) {
    const status = Number(error?.http_code || error?.status || 0);
    if (![408, 429, 499, 500, 502, 503, 504].includes(status) && !/timeout|socket|network/i.test(error?.message || '')) throw error;
    const previous = await uploadedResource(options);
    if (previous) return previous;
    await new Promise(resolve => setTimeout(resolve, 800));
    try {
      return await uploadOnce(buffer, options);
    } catch (retryError) {
      const recovered = await uploadedResource(options);
      if (recovered) return recovered;
      throw retryError;
    }
  }
}

export function destroyCloudinaryAsset(publicId, resourceType = 'image') {
  if (!isCloudinaryEnabled() || !publicId) return;

  configureCloudinary();

  cloudinary.uploader.destroy(publicId, { resource_type: resourceType }).catch((error) => {
    logOperationalError("cloudinary-delete-failed", error);
  });
}

export async function deleteCloudinaryAsset(publicId, resourceType = 'image') {
  if (!isCloudinaryEnabled() || !publicId) return;
  configureCloudinary();
  const result = await cloudinary.uploader.destroy(publicId, { resource_type: resourceType });
  if (!['ok', 'not found'].includes(result?.result)) throw new Error('Cloudinary did not confirm media deletion.');
}

export function extractCloudinaryPublicId(value) {
  if (!value || typeof value !== "string") return "";

  if (!value.includes("res.cloudinary.com") && !value.includes(env.cloudinaryFolder)) {
    return "";
  }

  try {
    const url = value.startsWith("http") ? new URL(value) : null;
    const pathname = url ? url.pathname : value;
    const uploadMarker = "/upload/";
    const markerIndex = pathname.indexOf(uploadMarker);
    const afterUpload =
      markerIndex >= 0
        ? pathname.slice(markerIndex + uploadMarker.length)
        : pathname.replace(/^\/+/, "");
    const withoutTransform = afterUpload.replace(/^v\d+\//, "");
    const withoutExtension = withoutTransform.replace(/\.[a-z0-9]+$/i, "");

    return decodeURIComponent(withoutExtension);
  } catch {
    return "";
  }
}
