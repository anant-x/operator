// Who the Chrome bridge talks to. The copy of the extension installed into the owner's everyday
// Chrome carries this public key in its manifest, so Chrome gives it the same ID on every computer
// and wherever its folder is; the native-messaging host manifest allows only that ID. (Only the
// public half exists: an unpacked extension needs no private key, and nothing here is secret.)
// The extension bundled for Operator's own background browser has no key: its ID comes from its
// path, which the updater checks across updates, so that one must not change.
import { createHash } from 'node:crypto';

export const HOST_NAME = 'dev.anant_x.operator';
export const ENDPOINT = 'chrome';
export const CHROME_KEY = 'MIIBIjANBgkqhkiG9w0BAQEFAAOCAQ8AMIIBCgKCAQEAyYHk/Kck/lrJnppodiIHrndnmU8DYgU/92gZ589dmgIQlmrztC5YrZohx1H77N+oQ4io8eDDoXYKoYM0hneYXrztHJDScp92cVw6h/BloXz39nSmOCBThee2O/r+Bmj1MO8QGG7bIcVCMDNmrxzghJasIuFIn2wYZBODWF0RTqohZ5CJ+4dHOBWxGcCEOydwmVu/Bg/x6SQURtgLAzFbfWo2HCZoTT+mGl7hn9NUDapmSmbvYQR5ZrBhUl/o/oHK5QKVQLmUan1y2sVuIPgX3LnuLmzJr7s0tM8cKy3yfXURVpIivldHq2jBciPtQharFMzOrG5G5dNd208uJWW8SwIDAQAB';

/** Chrome's extension ID for a manifest key: the first 128 bits of SHA-256 of the key, as a–p. */
export function extensionIdFromKey(key) {
  const hex = createHash('sha256').update(Buffer.from(key, 'base64')).digest().subarray(0, 16).toString('hex');
  return [...hex].map((c) => String.fromCharCode(97 + parseInt(c, 16))).join('');
}

export const EXTENSION_ID = extensionIdFromKey(CHROME_KEY);
export const ORIGIN = `chrome-extension://${EXTENSION_ID}/`;
