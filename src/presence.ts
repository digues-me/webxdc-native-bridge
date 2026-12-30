export {
  VALID_PRESENCE_KINDS,
  buildPresenceEvent,
  sanitizeSingleLine,
  type PresenceEvent,
  type PresenceKind,
} from "chat-primitives/primitives";

export {
  FRAME_TYPE_CONTROL,
  MAX_AVATAR_ARCHIVE_BYTES,
  MAX_AVATAR_IMAGE_SIDE,
  MAX_AVATAR_JSON_BYTES,
  MAX_AVATAR_LOTTIE_BYTES,
  MAX_AVATAR_POSTER_BYTES,
  MAX_AVATAR_STATE_FRAMES,
  MAX_AVATAR_STATES,
  MAX_AVATAR_VIDEO_ARCHIVE_BYTES,
  MAX_AVATAR_VIDEO_BYTES,
  REALTIME_HEADER_BYTES,
  REALTIME_MAX_BYTES,
  encodeControlFrame,
  getPresenceXdcBuffer,
  validateBotAvatarXdcFile,
  type ValidatedBotAvatarPack,
} from "chat-primitives/webxdc";
