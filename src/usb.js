export const CM5_BOOT_FILTER = { vendorId: 0x0a5c, productId: 0x2712 };

export async function requestBootDevice() {
  if (!("usb" in navigator)) throw new Error("WebUSB is unavailable. Use a recent Chromium-based browser over HTTPS.");
  return navigator.usb.requestDevice({ filters: [CM5_BOOT_FILTER] });
}

export async function openBootDevice(device, logger) {
  await device.open();
  if (!device.configuration) await device.selectConfiguration(1);

  const config = device.configuration;
  const interfaces = config.interfaces;
  // usbboot uses interface 0 / endpoints 1 OUT and 2 IN for a single-interface
  // device. If multiple interfaces are exposed, it uses interface 1 / 3 OUT / 4 IN.
  const iface = interfaces.length === 1 ? interfaces[0] : interfaces.find(i => i.interfaceNumber === 1);
  if (!iface) throw new Error("Could not find the RPIBOOT vendor interface.");
  const alternate = iface.alternates[0];
  const out = alternate.endpoints.find(e => e.direction === "out" && e.type === "bulk");
  const input = alternate.endpoints.find(e => e.direction === "in" && e.type === "bulk");
  if (!out || !input) throw new Error("RPIBOOT bulk endpoints were not found.");
  await device.claimInterface(iface.interfaceNumber);
  logger.log(`USB opened: VID ${device.vendorId.toString(16).padStart(4,"0")} PID ${device.productId.toString(16).padStart(4,"0")}`);
  logger.log(`Claimed interface ${iface.interfaceNumber}; bulk OUT ${out.endpointNumber}, IN ${input.endpointNumber}`);
  return { device, interfaceNumber: iface.interfaceNumber, outEndpoint: out.endpointNumber, inEndpoint: input.endpointNumber };
}

export async function controlWriteLength(device, length) {
  return device.controlTransferOut({
    requestType: "vendor", recipient: "device", request: 0,
    value: length & 0xffff, index: (length >>> 16) & 0xffff
  });
}

export async function controlRead(device, length) {
  return device.controlTransferIn({
    requestType: "vendor", recipient: "device", request: 0,
    value: length & 0xffff, index: (length >>> 16) & 0xffff
  }, length);
}

export async function bulkWrite(ctx, bytes, onProgress) {
  const { device, outEndpoint } = ctx;
  const ready = await controlWriteLength(device, bytes.byteLength);
  if (ready.status !== "ok") throw new Error(`RPIBOOT length setup failed: ${ready.status}`);
  let offset = 0;
  onProgress?.(offset, bytes.byteLength);
  while (offset < bytes.byteLength) {
    const chunk = bytes.subarray(offset, Math.min(offset + 16 * 1024, bytes.byteLength));
    const result = await device.transferOut(outEndpoint, chunk);
    if (result.status !== "ok" || result.bytesWritten !== chunk.byteLength) {
      throw new Error(`USB bulk write failed at ${offset}: ${result.status}`);
    }
    offset += result.bytesWritten;
    onProgress?.(offset, bytes.byteLength);
  }
  return offset;
}

export async function bulkReadControl(device, length) {
  const result = await controlRead(device, length);
  if (result.status !== "ok" || !result.data) throw new Error(`RPIBOOT control read failed: ${result.status}`);
  return new Uint8Array(result.data.buffer, result.data.byteOffset, result.data.byteLength);
}
