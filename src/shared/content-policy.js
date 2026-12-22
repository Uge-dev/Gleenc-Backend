import { HttpError } from "../lib/http-error.js";

// Keep this list deliberately conservative. It is a first upload gate; a production
// deployment should also connect the media moderation adapter before publishing.
const sexualPattern = /\b(?:porn|porno|pornography|xxx|sex|sexual|nude|nudity|naked|onlyfans|blowjob|fuck|fucking|dick|penis|pussy|vagina|boobs|breasts|erotic|escort|prostitut(?:e|ion))\b/i;

export function assertSafeText(value, label = "Content") {
  const text = String(value || "");
  if (sexualPattern.test(text))
    throw new HttpError(422, `${label} contains prohibited sexual content.`);
  return text;
}

export function assertSafeFilename(value) {
  if (sexualPattern.test(String(value || "")))
    throw new HttpError(422, "The selected file name contains prohibited content.");
}

export function containsBlockedContent(value) {
  return sexualPattern.test(String(value || ""));
}
