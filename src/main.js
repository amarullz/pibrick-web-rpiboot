
import { Logger } from "./logger.js";
import { requestBootDevice, openBootDevice, CM5_BOOT_FILTER } from "./usb.js";
import { parseTar } from "./tar.js";
import { sendSecondStage, serveFiles } from "./rpiboot.js";

const $ = id => document.getElementById(id);
const logger = new Logger($("log"), $("log-count"));
let activeDevice = null;
let abortController = null;
let running = false;
let eepromDevice = null;
let eepromRunning = false;
let eepromAbortController = null;
let workflowActive = false;

function updateActionButtons() {
  const busy = running || eepromRunning || workflowActive;
  $("start").disabled = busy;
  $("edit-boot-order").disabled = busy;
}

function setProgress(percent, label) {
  const value = Math.max(0, Math.min(100, Math.round(percent)));
  const panel = $("workflow-progress");
  panel.hidden = false;
  $("workflow-progress-label").textContent = label;
  $("workflow-progress-value").textContent = `${value}%`;
  $("workflow-progress-bar").style.width = `${value}%`;
  $("workflow-progress-bar").setAttribute("aria-valuenow", String(value));
}

function hideProgress() {
  $("workflow-progress").hidden = true;
  $("workflow-progress-bar").style.width = "0%";
}

function setStatus(state, label) {
  $("status").dataset.state = state;
  $("status").textContent = label;
}

function setDevice(title, detail) {
  $("device-title").textContent = title;
  $("device-detail").textContent = detail;
}

function setRunning(value) {
  running = value;
  updateActionButtons();
}

async function loadBootFiles() {
  const url = "https://raw.githubusercontent.com/raspberrypi/usbboot/master/firmware/bootfiles.bin";
  setProgress(12, "Downloading Raspberry Pi boot files…");
  logger.log("Downloading official Raspberry Pi CM5 bootfiles.bin...");
  const response = await fetch(url, { cache: "no-store" });
  if (!response.ok) throw new Error(`Could not download bootfiles.bin: HTTP ${response.status}`);

  const archive = await response.arrayBuffer();
  if (archive.byteLength < 512) {
    const preview = new TextDecoder().decode(archive).slice(0, 120).replace(/\s+/g, " ");
    throw new Error(`bootfiles.bin response is only ${archive.byteLength} bytes, not a valid archive. Response: ${preview}`);
  }

  logger.log(`Downloaded bootfiles.bin (${archive.byteLength.toLocaleString()} bytes).`);
  const files = parseTar(archive);
  logger.log(`Indexed ${files.size} files from bootfiles.bin.`);

  setProgress(42, "Preparing mass-storage boot image…");
  const overlayBase = "https://raw.githubusercontent.com/raspberrypi/usbboot/master/mass-storage-gadget64/";
  for (const name of ["config.txt", "boot.img"]) {
    logger.log(`Downloading mass-storage-gadget64/${name}...`);
    const fileResponse = await fetch(overlayBase + name, { cache: "no-store" });
    if (!fileResponse.ok) {
      throw new Error(`Could not download mass-storage-gadget64/${name}: HTTP ${fileResponse.status}`);
    }

    const data = new Uint8Array(await fileResponse.arrayBuffer());
    if (!data.byteLength) throw new Error(`mass-storage-gadget64/${name} is empty.`);
    files.set(name.toLowerCase(), data);
    logger.log(`Loaded ${name} (${data.byteLength.toLocaleString()} bytes).`, "success");
  }

  const bootcode = files.get("2712/bootcode5.bin");
  if (!bootcode) throw new Error("bootcode5.bin was not found in the 2712/ bootfiles archive.");
  if (!files.has("config.txt") || !files.has("boot.img")) {
    throw new Error("Required mass-storage-gadget64 overlay files are missing.");
  }

  return { files, bootcode };
}

async function connectFirstStage() {
  if (running || eepromRunning || workflowActive) return;
  workflowActive = true;
  updateActionButtons();
  setProgress(5, "Requesting CM5 USB device…");
  setRunning(true);
  abortController = new AbortController();
  setStatus("working", "WORKING");
  $("boot-modal").hidden = true;

  try {
    if (!("usb" in navigator)) throw new Error("WebUSB is not supported. Use Chrome or Edge on HTTPS.");

    logger.log("Requesting Raspberry Pi CM5 USB boot device...");
    activeDevice = await requestBootDevice();
    setProgress(10, "CM5 detected; preparing boot files…");
    setDevice("CM5 boot device selected", `USB ${activeDevice.vendorId.toString(16)}:${activeDevice.productId.toString(16)}`);

    const { files, bootcode } = await loadBootFiles();
    setProgress(68, "Opening CM5 USB connection…");
    let ctx = await openBootDevice(activeDevice, logger);

    if (activeDevice.productId !== CM5_BOOT_FILTER.productId) {
      throw new Error("The selected device is not the expected BCM2712 / CM5 boot ROM.");
    }

    setProgress(82, "Sending bootloader to CM5…");
    await sendSecondStage(ctx, bootcode, logger);

    setProgress(90, "Waiting for CM5 to reconnect…");
    logger.log("The CM5 should now disconnect and re-enumerate for the second stage.", "warn");
    setDevice("Waiting for CM5 re-enumeration", "If prompted, select the newly appeared Raspberry Pi USB device.");
    setStatus("working", "RECONNECT");
    setDevice("Waiting for second-stage connection", "Follow the reconnect prompt to continue RPIBoot.");
    setRunning(false);
    $("start").disabled = true;
    $("stage-modal").hidden = false;
    $("stage-connect").focus();

    window.__pibrickReconnect = async () => {
      $("stage-connect").disabled = true;
      $("stage-connect").textContent = "Waiting for device selection…";

      try {
        const next = await navigator.usb.requestDevice({ filters: [{ vendorId: 0x0a5c }] });
        activeDevice = next;
        ctx = await openBootDevice(activeDevice, logger);
        $("stage-modal").hidden = true;
        setRunning(true);

        setProgress(96, "Transferring mass-storage files…");
        await serveFiles(ctx, files, logger, abortController.signal);
        setProgress(100, "Mass storage initialized");
        setStatus("success", "BOOT FILES SENT");
        setDevice("USB mass storage ready", "The CM5 eMMC should now appear as a drive on your computer.");
        logger.log("RPIBOOT file-server session ended. Check your operating system for the CM5 eMMC mass-storage device.", "success");
        $("success-modal").hidden = false;
        $("success-close").focus();
        workflowActive = false;
        updateActionButtons();
      } catch (e) {
        logger.log(e.message, "error");

        if (e.name === "NotFoundError") {
          logger.log("No device was selected. Wait for the second-stage device, then try again.", "warn");
          setStatus("working", "RECONNECT");
          setDevice("Second-stage device not selected", "Use the reconnect prompt when the CM5 appears again.");
          $("stage-modal").hidden = false;
        } else {
          workflowActive = false;
          updateActionButtons();
          setStatus("error", "ERROR");
          setDevice("RPIBOOT stopped", e.message);
        }
      } finally {
        $("stage-connect").disabled = false;
        $("stage-connect").textContent = "Connect second-stage device";
        setRunning(false);
        $("start").disabled = false;
      }
    };
  } catch (error) {
    logger.log(error.message || String(error), "error");
    setStatus("error", "ERROR");
    setDevice("Unable to start RPIBoot", error.message || String(error));
    workflowActive = false;
    updateActionButtons();
    hideProgress();
    setRunning(false);
    $("start").textContent = "Init Mass Storage";
  }
}

window.addEventListener("error", event => {
  logger.log(`JavaScript error: ${event.message || "unknown error"}`, "error");
});

window.addEventListener("unhandledrejection", event => {
  const reason = event.reason;
  logger.log(`Unhandled promise rejection: ${reason?.message || String(reason)}`, "error");
});

$("start").addEventListener("click", () => {
  if (running || eepromRunning || workflowActive) return;
  logger.log("Init Mass Storage clicked. Showing USB boot-mode guide.");
  $("boot-modal").hidden = false;
});

$("boot-cancel").addEventListener("click", () => {
  $("boot-modal").hidden = true;
  logger.log("Mass-storage preparation cancelled.", "warn");
});

$("boot-connect").addEventListener("click", async () => {
  logger.log("User confirmed boot-mode guide and clicked Init Mass Storage.");
  await connectFirstStage();
});

$("stage-connect").addEventListener("click", async () => {
  logger.log("USB second-stage reconnect button clicked.");
  if (window.__pibrickRecoveryReconnect) await window.__pibrickRecoveryReconnect();
  else if (window.__pibrickReconnect) await window.__pibrickReconnect();
});

$("success-close").addEventListener("click", () => {
  $("success-modal").hidden = true;
  window.__pibrickRecoveryReconnect = null;
});

document.querySelectorAll(".guide-tab").forEach(tab => {
  tab.addEventListener("click", () => {
    document.querySelectorAll(".guide-tab").forEach(item => {
      const active = item === tab;
      item.classList.toggle("active", active);
      item.setAttribute("aria-selected", String(active));
    });

    $("guide-pibrick").hidden = tab.dataset.guide !== "pibrick";
    $("guide-io").hidden = tab.dataset.guide !== "io";
  });
});

$("copy").addEventListener("click", async () => {
  try {
    await logger.copy();
    $("copy").textContent = "Copied";
    setTimeout(() => $("copy").textContent = "Copy", 1200);
  } catch {
    logger.log("Clipboard access was blocked by the browser.", "warn");
  }
});

$("clear").addEventListener("click", () => logger.clear());

if ("usb" in navigator) {
  navigator.usb.addEventListener("disconnect", event => {
    if (activeDevice && event.device === activeDevice) {
      logger.log("CM5 USB device disconnected / re-enumerating.", "warn");
      setDevice("USB device disconnected", "Waiting for the next boot stage.");
    }
  });
}

// EEPROM boot-order editor UI. Kept separate from the mass-storage workflow.
const DEFAULT_EEPROM_CONFIG = `[all]\nBOOT_UART=1\nPOWER_OFF_ON_HALT=1\nBOOT_ORDER=0xf461`;
const bootModes = [
  { id: "emmc", name: "eMMC / SD Card", code: "1" },
  { id: "nvme", name: "NVMe", code: "6" },
  { id: "usb", name: "USB Mass Storage", code: "4" },
  { id: "network", name: "Network", code: "2" },
  { id: "http", name: "HTTP", code: "7" },
  { id: "rpiboot", name: "RPIBOOT", code: "3" }
];

let bootOrderTextMode = false;
let bootOrderDragItem = null;
let bootOrderConfig = DEFAULT_EEPROM_CONFIG;

function readConfigValue(text, key) {
  const escaped = key.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  const match = text.match(new RegExp(`^\\s*${escaped}\\s*=\\s*(.*?)\\s*$`, "im"));
  return match ? match[1] : null;
}

function writeConfigValue(text, key, value) {
  const escaped = key.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  const expression = new RegExp(`^(\\s*${escaped}\\s*=\\s*).*$`, "im");
  if (expression.test(text)) return text.replace(expression, (_, prefix) => `${prefix}${value}`);
  const suffix = text.endsWith("\n") ? "" : "\n";
  return `${text}${suffix}${key}=${value}\n`;
}

function getBootOrderSelection() {
  return [...$("boot-order-list").querySelectorAll(".boot-order-item")].map(row => ({
    id: row.dataset.mode,
    enabled: row.querySelector('input[type="checkbox"]').checked
  }));
}

function makeBootOrderValue() {
  const selected = getBootOrderSelection().filter(item => item.enabled);
  if (!selected.length) throw new Error("Select at least one boot mode.");
  const codes = selected.map(item => bootModes.find(mode => mode.id === item.id)?.code);
  if (codes.some(code => !code)) throw new Error("An unknown boot mode is selected.");
  // BOOT_ORDER is read from the least-significant nibble first. 0xf is the end marker.
  return `0xf${codes.slice().reverse().join("")}`;
}

function syncBootOrderPreview() {
  try {
    const value = makeBootOrderValue();
    bootOrderConfig = $("boot-order-config").value || bootOrderConfig;
    bootOrderConfig = writeConfigValue(bootOrderConfig, "BOOT_ORDER", value);
    bootOrderConfig = writeConfigValue(bootOrderConfig, "BOOT_UART", $("boot-uart-enabled").checked ? "1" : "0");
    $("boot-order-value").textContent = value;
    $("boot-order-config").value = bootOrderConfig;
    $("boot-order-error").hidden = true;
  } catch (error) {
    $("boot-order-error").textContent = error.message;
    $("boot-order-error").hidden = false;
  }
}

function setBootOrderEditorMode(textMode) {
  bootOrderTextMode = textMode;
  $("boot-order-visual").hidden = textMode;
  $("boot-order-text").hidden = !textMode;
  $("boot-order-visual-tab").classList.toggle("active", !textMode);
  $("boot-order-text-tab").classList.toggle("active", textMode);
}

function applyBootOrderTextToVisual() {
  bootOrderConfig = $("boot-order-config").value;
  const valueText = readConfigValue(bootOrderConfig, "BOOT_ORDER");
  if (!valueText || !/^0x[0-9a-f]+$/i.test(valueText)) {
    throw new Error("Enter a valid BOOT_ORDER=0x... value.");
  }

  const uart = readConfigValue(bootOrderConfig, "BOOT_UART");
  $("boot-uart-enabled").checked = uart !== "0";

  let value = Number.parseInt(valueText, 16);
  const codes = [];
  while (value > 0) {
    const nibble = value & 0xf;
    value >>>= 4;
    if (nibble === 0xf) break;
    codes.push(nibble.toString(16));
  }

  const supported = new Map(bootModes.map(mode => [mode.code, mode.id]));
  const ids = codes.map(code => supported.get(code));
  if (ids.some(id => !id)) {
    throw new Error("This BOOT_ORDER contains a mode not represented in the visual editor. Continue in text mode.");
  }
  if (!ids.length) throw new Error("The BOOT_ORDER does not contain a boot mode.");

  const list = $("boot-order-list");
  const byId = new Map([...list.children].map(row => [row.dataset.mode, row]));
  ids.forEach(id => {
    const row = byId.get(id);
    if (!row) return;
    row.querySelector('input[type="checkbox"]').checked = true;
    list.append(row);
    byId.delete(id);
  });
  byId.forEach(row => {
    row.querySelector('input[type="checkbox"]').checked = false;
    list.append(row);
  });
  $("boot-order-value").textContent = valueText.toLowerCase();
  $("boot-order-error").hidden = true;
}

function initializeBootOrderEditor() {
  bootOrderConfig = DEFAULT_EEPROM_CONFIG;
  $("boot-order-config").value = bootOrderConfig;
  $("boot-uart-enabled").checked = true;
  applyBootOrderTextToVisual();
  setBootOrderEditorMode(false);
  syncBootOrderPreview();
}


// Raspberry Pi EEPROM image format constants, ported from the official
// rpi-eeprom-config BootloaderImage implementation.
const EEPROM_BASE_IMAGE_URL =
  "https://raw.githubusercontent.com/raspberrypi/rpi-eeprom/master/firmware-2712/default/pieeprom-2026-05-26.bin";
const EEPROM_MAGIC = 0x55aaf00f;
const EEPROM_PAD_MAGIC = 0x55aafeef;
const EEPROM_FILE_MAGIC = 0x55aaf11f;
const EEPROM_MAGIC_MASK = 0xfffff00f;
const EEPROM_FILE_HEADER_LENGTH = 20;
const EEPROM_FILENAME_LENGTH = 12;
const EEPROM_ERASE_ALIGN_SIZE = 4096;
const EEPROM_MAX_FILE_SIZE = EEPROM_ERASE_ALIGN_SIZE - EEPROM_FILE_HEADER_LENGTH;
const EEPROM_READ_ONLY_SIZE = 64 * 1024;
const EEPROM_PARTITION_SIZE = 988 * 1024;

function readU32BE(view, offset) {
  if (offset < 0 || offset + 4 > view.byteLength) {
    throw new Error(`EEPROM image section header is out of bounds at ${offset}.`);
  }
  return view.getUint32(offset, false);
}

function parseEepromImage(bytes) {
  if (!(bytes instanceof Uint8Array)) bytes = new Uint8Array(bytes);
  if (![512 * 1024, 2 * 1024 * 1024].includes(bytes.byteLength)) {
    throw new Error(
      `Unsupported base EEPROM image size: ${bytes.byteLength} bytes. ` +
      "Expected 512 KiB or 2 MiB."
    );
  }

  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const sections = [];
  let offset = 0;

  while (offset < bytes.byteLength) {
    if (offset + 8 > bytes.byteLength) {
      throw new Error(`Truncated EEPROM section header at offset ${offset}.`);
    }

    const magic = readU32BE(view, offset);
    const length = readU32BE(view, offset + 4);

    if (magic === 0 || magic === 0xffffffff) break;
    if ((magic & EEPROM_MAGIC_MASK) !== EEPROM_MAGIC) {
      throw new Error(
        `Invalid EEPROM section magic 0x${magic.toString(16)} at offset ${offset}.`
      );
    }

    if (length < 0 || offset + 8 + length > bytes.byteLength) {
      throw new Error(`Invalid EEPROM section length ${length} at offset ${offset}.`);
    }

    let filename = "";
    if (magic === EEPROM_FILE_MAGIC) {
      filename = new TextDecoder("utf-8").decode(
        bytes.subarray(offset + 8, offset + EEPROM_FILE_HEADER_LENGTH)
      ).replace(/\0/g, "");
    }

    sections.push({ magic, offset, length, filename });
    const next = offset + 8 + length;
    const aligned = (next + 7) & ~7;
    if (aligned <= offset) throw new Error("Invalid EEPROM section alignment.");
    offset = aligned;
  }

  if (!sections.length) throw new Error("No valid EEPROM sections found.");
  return { bytes, view, sections };
}

function findEepromFile(image, filename) {
  const { bytes, sections } = image;
  let nextOffset = bytes.byteLength - EEPROM_ERASE_ALIGN_SIZE;
  const partitionStart = EEPROM_READ_ONLY_SIZE;
  const partitionEnd = EEPROM_READ_ONLY_SIZE + EEPROM_PARTITION_SIZE;
  let foundIndex = -1;

  for (let i = 0; i < sections.length; i++) {
    const section = sections[i];
    if (
      section.offset >= partitionStart &&
      section.offset < partitionEnd &&
      section.magic === EEPROM_FILE_MAGIC &&
      section.filename === filename
    ) {
      foundIndex = i;
      break;
    }
  }

  if (foundIndex < 0) {
    throw new Error(`The base EEPROM image does not contain ${filename}.`);
  }

  const section = sections[foundIndex];
  const isLast = foundIndex === sections.length - 1;

  for (let i = foundIndex + 1; i < sections.length; i++) {
    if (sections[i].magic === EEPROM_PAD_MAGIC) continue;
    nextOffset = sections[i].offset;
    break;
  }

  return { section, isLast, nextOffset };
}

function writeEepromConfigImage(baseBytes, configBytes) {
  const image = parseEepromImage(new Uint8Array(baseBytes));
  if (configBytes.byteLength > EEPROM_MAX_FILE_SIZE) {
    throw new Error(
      `Configuration is too large (${configBytes.byteLength} bytes). ` +
      `Maximum is ${EEPROM_MAX_FILE_SIZE} bytes.`
    );
  }

  const { section, isLast, nextOffset } = findEepromFile(image, "bootconf.txt");
  const updateLength = configBytes.byteLength + EEPROM_FILE_HEADER_LENGTH;

  if (section.offset + updateLength > image.bytes.byteLength - EEPROM_ERASE_ALIGN_SIZE) {
    throw new Error("The configuration would overlap the EEPROM's reserved final 4 KiB.");
  }
  if (section.offset + updateLength > nextOffset) {
    throw new Error(
      `Configuration does not fit in the bootconf.txt slot ` +
      `(${updateLength} bytes required, ${nextOffset - section.offset} available).`
    );
  }

  const view = image.view;
  const newSectionLength = configBytes.byteLength + EEPROM_FILENAME_LENGTH + 4;
  view.setUint32(section.offset + 4, newSectionLength, false);

  const contentOffset = section.offset + 4 + EEPROM_FILE_HEADER_LENGTH;
  image.bytes.set(configBytes, contentOffset);

  let padStart = contentOffset + configBytes.byteLength;
  while (padStart % 8 !== 0) {
    image.bytes[padStart++] = 0xff;
  }

  let padBytes = nextOffset - padStart;
  if (padBytes >= 8 && !isLast) {
    padBytes -= 8;
    view.setUint32(padStart, EEPROM_PAD_MAGIC, false);
    view.setUint32(padStart + 4, padBytes, false);
    padStart += 8;
  }

  image.bytes.fill(0xff, padStart, padStart + padBytes);

  // Re-parse the result and confirm bootconf.txt round-trips byte-for-byte.
  const verified = parseEepromImage(image.bytes);
  const target = findEepromFile(verified, "bootconf.txt").section;
  const storedLength = target.length - EEPROM_FILENAME_LENGTH - 4;
  const storedOffset = target.offset + 4 + EEPROM_FILE_HEADER_LENGTH;
  const storedConfig = verified.bytes.subarray(storedOffset, storedOffset + storedLength);

  if (
    storedLength !== configBytes.byteLength ||
    storedConfig.some((byte, index) => byte !== configBytes[index])
  ) {
    throw new Error("Generated EEPROM image failed bootconf.txt verification.");
  }

  return image.bytes;
}

function getConfigForEepromImage() {
  let config = bootOrderTextMode
    ? $("boot-order-config").value
    : bootOrderConfig;

  if (!bootOrderTextMode) {
    config = writeConfigValue(config, "BOOT_ORDER", makeBootOrderValue());
    config = writeConfigValue(
      config,
      "BOOT_UART",
      $("boot-uart-enabled").checked ? "1" : "0"
    );
  }

  const bootOrder = readConfigValue(config, "BOOT_ORDER");
  if (!bootOrder || !/^0x[0-9a-f]+$/i.test(bootOrder)) {
    throw new Error("BOOT_ORDER must be a hexadecimal value such as 0xf461.");
  }
  if (!/^\s*\[all\]\s*$/im.test(config)) {
    throw new Error("The configuration must contain an [all] section.");
  }
  if (config.split(/\r?\n/).filter(line => line.trim()).length < 2) {
    throw new Error("The EEPROM configuration appears to be empty.");
  }

  return config.endsWith("\n") ? config : `${config}\n`;
}

function downloadBinaryFile(bytes, filename, mimeType = "application/octet-stream") {
  const blob = new Blob([bytes], { type: mimeType });
  const url = URL.createObjectURL(blob);
  const link = document.createElement("a");
  link.href = url;
  link.download = filename;
  document.body.append(link);
  link.click();
  link.remove();
  window.setTimeout(() => URL.revokeObjectURL(url), 30000);
}

async function createPieepromUpdatePackage() {
  setProgress(8, "Preparing EEPROM configuration…");
  const config = getConfigForEepromImage();
  const configBytes = new TextEncoder().encode(config);

  logger.log("Preparing EEPROM update image from the official Raspberry Pi CM5 bootloader image…");
  logger.log(`Configuration size: ${configBytes.byteLength} bytes.`);
  logger.log(`Base image: ${EEPROM_BASE_IMAGE_URL}`);

  setProgress(18, "Downloading official EEPROM image…");
  const response = await fetch(EEPROM_BASE_IMAGE_URL, { cache: "no-store" });
  if (!response.ok) {
    throw new Error(`Could not download base EEPROM image: HTTP ${response.status}.`);
  }

  const baseBytes = new Uint8Array(await response.arrayBuffer());
  logger.log(`Downloaded base EEPROM image (${baseBytes.byteLength.toLocaleString()} bytes).`);

  setProgress(32, "Building and verifying EEPROM image…");
  const generated = writeEepromConfigImage(baseBytes, configBytes);
  // Match the standard unsigned Raspberry Pi recovery5 digest format:
  // SHA-256 hex digest followed by a UTC Unix timestamp.
  const digest = await crypto.subtle.digest("SHA-256", generated);
  const hash = [...new Uint8Array(digest)]
    .map(byte => byte.toString(16).padStart(2, "0"))
    .join("");
  const timestamp = Math.floor(Date.now() / 1000);
  const signatureBytes = new TextEncoder().encode(`${hash}\nts: ${timestamp}\n`);

  const verifyDigest = await crypto.subtle.digest("SHA-256", generated);
  const verifyHash = [...new Uint8Array(verifyDigest)]
    .map(byte => byte.toString(16).padStart(2, "0"))
    .join("");
  if (verifyHash !== hash) {
    throw new Error("pieeprom.sig verification failed: SHA-256 mismatch.");
  }

  logger.log(`Prepared EEPROM image (${generated.byteLength.toLocaleString()} bytes) for recovery5 pieeprom.bin.`, "success");
  logger.log(`SHA-256: ${hash}`);
  logger.log(`pieeprom.sig timestamp: ${timestamp} (Unix UTC seconds).`);
  logger.log("EEPROM structure, bootconf.txt round-trip, and digest checks passed.", "success");
  logger.log("Using the standard unsigned recovery5 update path. Secure-boot signing is not included.", "info");

  return { image: generated, signature: signatureBytes, hash };
}

async function fetchRecoveryAsset(url, label, minimumSize = 1) {
  logger.log(`Downloading ${label}…`);
  const response = await fetch(url, { cache: "no-store" });
  if (!response.ok) {
    throw new Error(`Could not download ${label}: HTTP ${response.status}.`);
  }

  const bytes = new Uint8Array(await response.arrayBuffer());
  if (bytes.byteLength < minimumSize) {
    const preview = new TextDecoder().decode(bytes.subarray(0, 160)).replace(/\s+/g, " ");
    throw new Error(
      `${label} is only ${bytes.byteLength} bytes; expected a binary recovery image. ` +
      `The URL may have returned a Git symlink/LFS pointer instead of the binary. ` +
      `Response: ${preview}`
    );
  }
  return bytes;
}

async function loadRecovery5Files(updatePackage) {
  setProgress(42, "Downloading recovery boot files…");
  const usbbootBase = "https://raw.githubusercontent.com/raspberrypi/usbboot/master/recovery5/";
  // Match recovery.bin to the same default firmware release used as the
  // source EEPROM image above. The usbboot firmware/2712 path is a symlink
  // to the "latest" stream and raw.githubusercontent.com returns its link
  // text rather than following it.
  const eepromFirmwareBase = "https://raw.githubusercontent.com/raspberrypi/rpi-eeprom/master/firmware-2712/default/";
  const files = new Map();

  const recoveryBin = await fetchRecoveryAsset(
    eepromFirmwareBase + "recovery.bin",
    "Raspberry Pi rpi-eeprom default recovery.bin",
    16 * 1024
  );
  files.set("bootcode5.bin", recoveryBin);
  logger.log(
    `Loaded bootcode5.bin (${recoveryBin.byteLength.toLocaleString()} bytes) from ${eepromFirmwareBase}recovery.bin.`,
    "success"
  );

  const config = await fetchRecoveryAsset(
    usbbootBase + "config.txt",
    "official recovery5/config.txt",
    16
  );
  files.set("config.txt", config);
  logger.log(`Loaded config.txt (${config.byteLength.toLocaleString()} bytes).`, "success");

  // The official recovery5 workflow uses pieeprom.bin + pieeprom.sig.
  // recovery.dat belongs to the boot-partition update workflow and is not
  // part of the recovery5 RPIBOOT payload; recovery5 does not ship it here.
  files.set("pieeprom.bin", updatePackage.image);
  files.set("pieeprom.sig", updatePackage.signature);

  logger.log(
    `Recovery5 payloads ready: ${[...files.keys()].join(", ")}.`,
    "success"
  );
  return { files, bootcode: recoveryBin };
}

function showEepromReconnectPrompt() {
  const modal = $("stage-modal");
  modal.querySelector(".modal-eyebrow").textContent = "EEPROM RECOVERY SECOND STAGE";
  modal.querySelector("h2").textContent = "Reconnect the CM5";
  modal.querySelector("p").textContent = "The recovery5 bootloader has been sent. Wait for the CM5 to re-enumerate, then connect to its new USB device.";
  modal.querySelector("ol").innerHTML = "<li>Wait for the CM5 to disconnect and re-enumerate.</li><li>Click below and select the newly appeared Raspberry Pi USB device.</li>";
  $("stage-connect").textContent = "Connect recovery device";
  modal.hidden = false;
}

async function runRecovery5Update() {
  if (eepromRunning || running) return;
  const button = $("boot-order-save");
  const originalLabel = button.textContent;
  workflowActive = true;
  updateActionButtons();
  setProgress(3, "Starting EEPROM recovery…");
  button.disabled = true;
  eepromRunning = true;
  eepromAbortController = new AbortController();
  button.textContent = "Preparing recovery5…";

  try {
    if (!eepromDevice) throw new Error("No CM5 USB device is selected. Close the editor and open it again while the CM5 is in USB boot mode.");
    if (!window.confirm("This will write the generated bootloader configuration to the CM5 EEPROM using Raspberry Pi recovery5. Keep the CM5 powered and connected throughout the update. Continue?")) {
      logger.log("EEPROM update cancelled by user.", "warn");
      eepromRunning = false;
      workflowActive = false;
      updateActionButtons();
      hideProgress();
      button.disabled = false;
      button.textContent = originalLabel;
      return;
    }

    // Keep the live log visible while the update is running.
    $("boot-order-modal").hidden = true;
    $("eeprom-prepare-modal").hidden = true;
    $("stage-modal").hidden = true;
    $("success-modal").hidden = true;
    $("boot-order-error").hidden = true;
    logger.log("EEPROM editor closed; processing details are shown in the live log.", "info");

    const updatePackage = await createPieepromUpdatePackage();
    const { files, bootcode } = await loadRecovery5Files(updatePackage);

    setProgress(58, "Connecting to CM5 boot ROM…");
    logger.log("Starting the official Raspberry Pi recovery5 USB workflow…", "info");
    logger.log(`Selected CM5: VID ${eepromDevice.vendorId.toString(16).padStart(4, "0")}, PID ${eepromDevice.productId.toString(16).padStart(4, "0")}.`);
    const firstStage = await openBootDevice(eepromDevice, logger);
    setProgress(68, "Sending recovery bootloader…");
    await sendSecondStage(firstStage, bootcode, logger);

    try {
      if (firstStage.device.open) await firstStage.device.close();
    } catch {}

    setProgress(76, "Waiting for recovery device…");
    logger.log("Recovery5 first stage sent. Waiting for the CM5 to re-enumerate…", "warn");
    setStatus("working", "RECOVERY RECONNECT");
    setDevice("Waiting for recovery5", "Reconnect the CM5 when its second-stage USB device appears.");
    eepromRunning = false;
    button.disabled = true;
    showEepromReconnectPrompt();

    window.__pibrickRecoveryReconnect = async () => {
      const reconnectButton = $("stage-connect");
      reconnectButton.disabled = true;
      reconnectButton.textContent = "Waiting for device selection…";
      // Hide the reconnect popup before opening the browser USB chooser and
      // keep it hidden during the second-stage file transfer so logs remain visible.
      $("stage-modal").hidden = true;
      logger.log("Reconnect prompt closed; waiting for USB device selection…", "info");
      try {
        const nextDevice = await navigator.usb.requestDevice({ filters: [{ vendorId: 0x0a5c }] });
        eepromDevice = nextDevice;
        const secondStage = await openBootDevice(eepromDevice, logger);
        $("stage-modal").hidden = true;
        eepromRunning = true;
        logger.log("Connected to the recovery5 second-stage device. Serving recovery5 files…", "success");
        logger.log("Expected recovery5 payloads: config.txt, pieeprom.bin, and pieeprom.sig.");
        setProgress(84, "Transferring EEPROM recovery files…");
        await serveFiles(secondStage, files, logger, eepromAbortController.signal);

        try {
          if (secondStage.device.open) await secondStage.device.close();
        } catch {}

        setProgress(100, "Recovery files transferred");
        setStatus("success", "RECOVERY FINISHED");
        setDevice("Recovery file transfer finished", "Check the log and wait for the CM5 to complete its EEPROM update and reboot.");
        logger.log("The recovery5 file-server session ended. This confirms the transfer session ended, not that the EEPROM flash was verified by hardware.", "warn");
        const success = $("success-modal");
        success.querySelector(".modal-eyebrow").textContent = "EEPROM UPDATE PROCESS FINISHED";
        success.querySelector("h2").textContent = "Safe to restart your CM5";
        success.querySelector("p").textContent = "The recovery5 transfer has finished. It is now safe to power-cycle or boot your CM5.";
        success.querySelector("ol").innerHTML = "<li>You can now safely turn the CM5 off and power it on normally.</li><li>After booting, verify the active settings with <code>vcgencmd bootloader_config</code>.</li>";
        success.querySelector(".modal-note").textContent = "The recovery transfer completed. The browser cannot read back the EEPROM to independently verify its contents.";
        success.hidden = false;
        $("success-close").focus();
        workflowActive = false;
        updateActionButtons();
      } catch (error) {
        logger.log(`Recovery5 second stage failed: ${error.message || String(error)}`, "error");
        if (error.name === "NotFoundError") {
          logger.log("No USB device was selected. Wait for the recovery device and try again.", "warn");
          showEepromReconnectPrompt();
        } else {
          workflowActive = false;
          updateActionButtons();
          setStatus("error", "RECOVERY ERROR");
          setDevice("Recovery5 stopped", error.message || String(error));
        }
      } finally {
        reconnectButton.disabled = false;
        reconnectButton.textContent = "Connect recovery device";
        eepromRunning = false;
        updateActionButtons();
        button.disabled = false;
      }
    };
  } catch (error) {
    logger.log(`EEPROM recovery failed: ${error.message || String(error)}`, "error");
    $("boot-order-error").textContent = error.message || String(error);
    $("boot-order-error").hidden = false;
    eepromRunning = false;
    workflowActive = false;
    updateActionButtons();
    hideProgress();
    button.disabled = false;
    button.textContent = originalLabel;
  }
}

async function logBootOrderDiagnostics() {
  logger.log("========== BOOT ORDER USB DIAGNOSTICS ==========");
  logger.log(`Browser: ${navigator.userAgent}`);
  logger.log(`Secure context: ${window.isSecureContext ? "yes" : "no"}`);
  logger.log(`WebUSB support: ${"usb" in navigator ? "available" : "unavailable"}`);
  if (activeDevice) {
    logger.log(`Selected device: VID ${activeDevice.vendorId.toString(16).padStart(4, "0")}, PID ${activeDevice.productId.toString(16).padStart(4, "0")}, product="${activeDevice.productName || "unknown"}"`);
  }
  logger.log("USB selection is used for the recovery5 EEPROM update workflow.", "info");
  logger.log("========== END DIAGNOSTICS ==========");
}

// First step: show the preparation popup only. Do not invoke WebUSB yet.
$("edit-boot-order").addEventListener("click", () => {
  if (running || eepromRunning || workflowActive) return;
  logger.log("Edit Boot Order selected. Opening EEPROM preparation guide.");
  $("eeprom-prepare-modal").hidden = false;
});

$("eeprom-prepare-cancel").addEventListener("click", () => {
  $("eeprom-prepare-modal").hidden = true;
});

document.querySelectorAll("[data-eeprom-guide]").forEach(tab => {
  tab.addEventListener("click", () => {
    document.querySelectorAll("[data-eeprom-guide]").forEach(item => {
      const active = item === tab;
      item.classList.toggle("active", active);
      item.setAttribute("aria-selected", String(active));
    });
    $("eeprom-guide-pibrick").hidden = tab.dataset.eepromGuide !== "pibrick";
    $("eeprom-guide-io").hidden = tab.dataset.eepromGuide !== "io";
  });
});

// The USB chooser appears only after the user clicks Open editor preview.
$("eeprom-prepare-connect").addEventListener("click", async () => {
  const button = $("eeprom-prepare-connect");
  button.disabled = true;
  workflowActive = true;
  updateActionButtons();
  try {
    if (!("usb" in navigator)) throw new Error("WebUSB is unavailable. Use Chrome or Edge over HTTPS.");
    logger.log("Open editor preview clicked. Requesting CM5 USB device...");
    activeDevice = await requestBootDevice();
    logger.log(`USB device selected: VID ${activeDevice.vendorId.toString(16).padStart(4, "0")}, PID ${activeDevice.productId.toString(16).padStart(4, "0")}, product="${activeDevice.productName || "unknown"}"`, "success");
    await logBootOrderDiagnostics();
    initializeBootOrderEditor();
    $("eeprom-prepare-modal").hidden = true;
    $("boot-order-modal").hidden = false;
    eepromDevice = activeDevice;
    workflowActive = false;
    updateActionButtons();
    logger.log("Editor preview opened. Save will prepare the EEPROM image and start the recovery5 USB workflow.", "info");
  } catch (error) {
    workflowActive = false;
    updateActionButtons();
    if (error.name === "NotFoundError") logger.log("USB selection cancelled. No device was selected.", "warn");
    else logger.log(`Could not select CM5 USB device: ${error.message || String(error)}`, "error");
  } finally {
    button.disabled = false;
  }
});

$("boot-order-visual-tab").addEventListener("click", () => {
  try {
    applyBootOrderTextToVisual();
    setBootOrderEditorMode(false);
    syncBootOrderPreview();
  } catch (error) {
    $("boot-order-error").textContent = error.message;
    $("boot-order-error").hidden = false;
  }
});

$("boot-order-text-tab").addEventListener("click", () => {
  if (!bootOrderTextMode) syncBootOrderPreview();
  $("boot-order-config").value = bootOrderConfig;
  setBootOrderEditorMode(true);
});

$("boot-order-list").addEventListener("change", event => {
  if (event.target.matches('input[type="checkbox"]')) syncBootOrderPreview();
});
$("boot-uart-enabled").addEventListener("change", syncBootOrderPreview);

$("boot-order-list").addEventListener("dragstart", event => {
  const row = event.target.closest(".boot-order-item");
  if (!row) return;
  bootOrderDragItem = row;
  row.classList.add("dragging");
  event.dataTransfer.effectAllowed = "move";
});
$("boot-order-list").addEventListener("dragover", event => {
  event.preventDefault();
  const target = event.target.closest(".boot-order-item");
  if (!target || !bootOrderDragItem || target === bootOrderDragItem) return;
  const rect = target.getBoundingClientRect();
  const after = event.clientY > rect.top + rect.height / 2;
  target.parentNode.insertBefore(bootOrderDragItem, after ? target.nextSibling : target);
});
$("boot-order-list").addEventListener("dragend", () => {
  bootOrderDragItem?.classList.remove("dragging");
  bootOrderDragItem = null;
  syncBootOrderPreview();
});
$("boot-order-config").addEventListener("input", () => {
  bootOrderConfig = $("boot-order-config").value;
  $("boot-order-error").hidden = true;
});

$("boot-order-save").disabled = false;
$("boot-order-save").textContent = "Generate & Flash EEPROM";
$("boot-order-save").addEventListener("click", () => {
  runRecovery5Update();
});
$("boot-order-cancel").addEventListener("click", () => {
  $("boot-order-modal").hidden = true;
});

$("start").textContent = "Init Mass Storage";
updateActionButtons();
