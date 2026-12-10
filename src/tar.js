// Minimal reader for the uncompressed POSIX tar archive used by usbboot/bootfiles.bin.
export function parseTar(buffer) {
  const bytes = new Uint8Array(buffer);
  const files = new Map();
  const decoder = new TextDecoder();

  const readString = field => decoder.decode(field).replace(/\0.*$/, "").trim();
  let offset = 0;

  while (offset + 512 <= bytes.length) {
    const header = bytes.subarray(offset, offset + 512);
    if (header.every(v => v === 0)) break;

    const name = readString(header.subarray(0, 100));
    const prefix = readString(header.subarray(345, 500));
    const path = (prefix ? `${prefix}/${name}` : name)
      .replace(/^\.\//, "")
      .replaceAll("\\", "/");

    const sizeText = readString(header.subarray(124, 136));
    const size = Number.parseInt(sizeText || "0", 8);
    if (!Number.isFinite(size) || size < 0 || offset + 512 + size > bytes.length) {
      throw new Error("Invalid or truncated bootfiles.tar archive.");
    }

    const type = header[156];
    if (path && (type === 0 || type === 48)) {
      files.set(path.toLowerCase(), bytes.slice(offset + 512, offset + 512 + size));
    }
    offset += 512 + Math.ceil(size / 512) * 512;
  }
  return files;
}
