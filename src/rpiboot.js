import { bulkWrite, bulkReadControl } from "./usb.js";

const MAX_PATH = 256;
const encoder = new TextEncoder();
const decoder = new TextDecoder();

function cString(bytes) {
  const end = bytes.indexOf(0);
  return decoder.decode(end < 0 ? bytes : bytes.subarray(0, end));
}
function makeBootMessage(length) {
  const message = new Uint8Array(24);
  new DataView(message.buffer).setInt32(0, length, true);
  return message; // 20-byte signature remains zero for unsigned boot.
}
function makeFileMessage(command, filename = "") {
  const message = new Uint8Array(4 + MAX_PATH);
  new DataView(message.buffer).setInt32(0, command, true);
  message.set(encoder.encode(filename).subarray(0, MAX_PATH - 1), 4);
  return message;
}
function findFile(files, filename) {
  const safe = filename.replaceAll("\\", "/").replace(/^\/+/, "").toLowerCase();
  if (safe.includes("..")) return null;
  return files.get(`2712/${safe}`) || files.get(safe) || null;
}

async function waitForUsbOperation(label, operation, logger, timeoutMs = 15000) {
  logger.log(`${label}: started.`);
  let timeoutId;
  try {
    const result = await Promise.race([
      operation,
      new Promise((_, reject) => {
        timeoutId = setTimeout(() => reject(new Error(`${label} timed out after ${timeoutMs} ms; USB operation may still be pending.`)), timeoutMs);
      })
    ]);
    logger.log(`${label}: completed.`, "success");
    return result;
  } finally {
    clearTimeout(timeoutId);
  }
}

async function diagnosticBulkWrite(ctx, bytes, logger, label) {
  const { device, outEndpoint } = ctx;
  logger.log(`${label}: setting RPIBOOT transfer length to ${bytes.byteLength.toLocaleString()} bytes.`);
  const ready = await waitForUsbOperation(
    `${label} controlTransferOut(length=${bytes.byteLength})`,
    device.controlTransferOut({
      requestType: "vendor", recipient: "device", request: 0,
      value: bytes.byteLength & 0xffff, index: (bytes.byteLength >>> 16) & 0xffff
    }),
    logger
  );
  if (ready.status !== "ok") throw new Error(`${label}: RPIBOOT length setup failed: ${ready.status}`);

  let offset = 0;
  const chunkSize = 16 * 1024;
  while (offset < bytes.byteLength) {
    const chunk = bytes.subarray(offset, Math.min(offset + chunkSize, bytes.byteLength));
    const chunkLabel = `${label} bulk OUT ${offset.toLocaleString()}-${(offset + chunk.byteLength).toLocaleString()}`;
    const result = await waitForUsbOperation(
      chunkLabel,
      device.transferOut(outEndpoint, chunk),
      logger
    );
    if (result.status !== "ok" || result.bytesWritten !== chunk.byteLength) {
      throw new Error(`${chunkLabel} failed: status=${result.status}, bytesWritten=${result.bytesWritten}`);
    }
    offset += result.bytesWritten;
    logger.log(`${label}: ${offset.toLocaleString()}/${bytes.byteLength.toLocaleString()} bytes transferred.`);
  }
  return offset;
}

export async function sendSecondStage(ctx, bootcode, logger) {
  logger.log(`Preparing CM5 second stage (${bootcode.byteLength.toLocaleString()} bytes).`);
  await diagnosticBulkWrite(ctx, makeBootMessage(bootcode.byteLength), logger, "Boot message (24 bytes)");
  await diagnosticBulkWrite(ctx, bootcode, logger, "Recovery binary");
  logger.log("bootcode5.bin transferred; waiting for ROM response.", "success");
  try {
    const response = await bulkReadControl(ctx.device, 4);
    const status = new DataView(response.buffer, response.byteOffset, 4).getInt32(0, true);
    if (status !== 0) throw new Error(`Boot ROM returned status 0x${status.toString(16)}.`);
    logger.log("Boot ROM accepted second-stage bootloader.", "success");
  } catch (error) {
    // The ROM is allowed to disconnect before returning the status.
    if (ctx.device.open) logger.log(`No final ROM status (${error.message}); device may be re-enumerating.`, "warn");
  }
}

export async function serveFiles(ctx, files, logger, signal) {
  logger.log("Second-stage file server started.");
  let lastSizeReply = null;

  while (!signal.aborted) {
    let raw;
    try { raw = await bulkReadControl(ctx.device, 4 + MAX_PATH); }
    catch (e) { logger.log(`USB device disconnected or file-server read ended: ${e.message}`, "warn"); break; }

    if (raw.byteLength !== 4 + MAX_PATH) throw new Error(`Unexpected file-server message size: ${raw.byteLength}`);
    const view = new DataView(raw.buffer, raw.byteOffset, raw.byteLength);
    const command = view.getInt32(0, true);
    const filename = cString(raw.subarray(4));
    const names = ["GetFileSize", "ReadFile", "Done"];
    if (command < 0 || command > 2) throw new Error(`Unknown RPIBOOT file-server command ${command}`);

    logger.log(`${names[command]}: ${filename || "(empty)"}`);
    if (lastSizeReply && command !== 1) {
      logger.log(
        `Protocol trace: previous size reply was for ${lastSizeReply.filename}; next request is ${names[command]} ${filename || "(empty)"}.`,
        "info"
      );
    }

    if (!filename) {
      await bulkWrite(ctx, new Uint8Array());
      break;
    }
    if (filename.startsWith("*")) {
      logger.log(`Device metadata: ${filename}`, "info");
      await bulkWrite(ctx, new Uint8Array());
      continue;
    }
    if (command === 2) break;

    const file = findFile(files, filename);
    if (!file) {
      lastSizeReply = null;
      logger.log(`Requested file not found in bootfiles.bin: ${filename}`, "error");
      await bulkWrite(ctx, new Uint8Array());
      continue;
    }

    if (command === 0) {
      const size = file.byteLength;
      const value = size & 0xffff;
      const index = (size >>> 16) & 0xffff;

      logger.log(
        `Size response for ${filename}: ${size} bytes (0x${size.toString(16)}; wValue=0x${value.toString(16).padStart(4, "0")}, wIndex=0x${index.toString(16).padStart(4, "0")}).`
      );

      const ready = await ctx.device.controlTransferOut({
        requestType: "vendor", recipient: "device", request: 0,
        value, index
      });

      logger.log(
        `Size response USB result for ${filename}: status=${ready.status}, bytesWritten=${ready.bytesWritten ?? "n/a"}.`,
        ready.status === "ok" ? "success" : "error"
      );
      if (ready.status !== "ok") throw new Error(`Could not return size for ${filename}: ${ready.status}`);

      lastSizeReply = { filename, size };
    } else if (command === 1) {
      logger.log(
        `Read request ${filename}; previous size reply: ${lastSizeReply ? `${lastSizeReply.filename} (${lastSizeReply.size} bytes)` : "none"}.`
      );
      if (lastSizeReply && lastSizeReply.filename.toLowerCase() !== filename.toLowerCase()) {
        logger.log(`Protocol warning: ReadFile ${filename} does not match previous GetFileSize ${lastSizeReply.filename}.`, "warn");
      }
      await bulkWrite(ctx, file);
      logger.log(`Sent ${filename} (${file.byteLength.toLocaleString()} bytes).`, "success");
      lastSizeReply = null;
    }
  }

  logger.log("RPIBOOT file server stopped.");
}
