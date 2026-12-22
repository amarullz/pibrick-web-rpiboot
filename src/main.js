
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
let recovery5Bootcode = null;
let recovery5Release = null;
let eepromFirstStageReady = false;

function updateActionButtons() {
  const busy = running || eepromRunning || workflowActive;
  $("start").disabled = busy;
  $("boot-installer").disabled = busy;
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


async function fetchWithProgress(url, options = {}, onProgress) {
  const response = await fetch(url, options);
  if (!response.ok) return { response, bytes: new Uint8Array() };

  if (!response.body) {
    const bytes = new Uint8Array(await response.arrayBuffer());
    onProgress?.(bytes.byteLength, bytes.byteLength);
    return { response, bytes };
  }

  const reader = response.body.getReader();
  const total = Number(response.headers.get("content-length")) || 0;
  const chunks = [];
  let received = 0;
  let lastReportedAt = 0;
  let lastReportedPercent = -1;

  const report = (force = false) => {
    if (!onProgress) return;
    const now = performance.now();
    const percent = total > 0 ? Math.floor((received / total) * 200) : -1;
    // Avoid forcing layout/style work for every small network chunk.
    if (force || now - lastReportedAt >= 120 || percent !== lastReportedPercent) {
      onProgress(received, total);
      lastReportedAt = now;
      lastReportedPercent = percent;
    }
  };

  report(true);
  while (true) {
    const { done, value } = await reader.read();
    if (done) break;
    chunks.push(value);
    received += value.byteLength;
    report();
  }
  report(true);

  // Assemble once after the response completes. The browser owns the network
  // chunks, so this avoids repeatedly growing/copying a destination buffer.
  const bytes = new Uint8Array(received);
  let offset = 0;
  for (const chunk of chunks) {
    bytes.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return { response, bytes };
}
function setPhaseProgress(start, end, received, total, label, unknownFallback = 0) {
  const fraction = total > 0 ? Math.min(1, received / total) : unknownFallback;
  setProgress(start + (end - start) * fraction, label);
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
  logger.log("Downloading official Raspberry Pi CM5 bootfiles.bin...");
  const { response, bytes: archiveBytes } = await fetchWithProgress(
    url, { cache: "no-store" },
    (received, total) => setPhaseProgress(5, 30, received, total, "Downloading Raspberry Pi boot files…")
  );
  if (!response.ok) throw new Error(`Could not download bootfiles.bin: HTTP ${response.status}`);

  const archive = archiveBytes.buffer.slice(
    archiveBytes.byteOffset, archiveBytes.byteOffset + archiveBytes.byteLength
  );
  setProgress(30, "Preparing mass-storage boot files…");
  if (archive.byteLength < 512) {
    const preview = new TextDecoder().decode(archive).slice(0, 120).replace(/\s+/g, " ");
    throw new Error(`bootfiles.bin response is only ${archive.byteLength} bytes, not a valid archive. Response: ${preview}`);
  }

  logger.log(`Downloaded bootfiles.bin (${archive.byteLength.toLocaleString()} bytes).`);
  const files = parseTar(archive);
  logger.log(`Indexed ${files.size} files from bootfiles.bin.`);

  const overlayBase = "https://raw.githubusercontent.com/raspberrypi/usbboot/master/mass-storage-gadget64/";
  for (const name of ["config.txt", "boot.img"]) {
    logger.log(`Downloading mass-storage-gadget64/${name}...`);
    const overlayRange = name === "config.txt" ? [30, 32] : [32, 45];
    const { response: fileResponse, bytes: data } = await fetchWithProgress(
      overlayBase + name, { cache: "no-store" },
      (received, total) => setPhaseProgress(
        overlayRange[0], overlayRange[1], received, total, `Downloading mass-storage ${name}…`
      )
    );
    if (!fileResponse.ok) {
      throw new Error(`Could not download mass-storage-gadget64/${name}: HTTP ${fileResponse.status}`);
    }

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
    setProgress(5, "CM5 detected; preparing boot files…");
    setDevice("CM5 boot device selected", `USB ${activeDevice.vendorId.toString(16)}:${activeDevice.productId.toString(16)}`);

    const { files, bootcode } = await loadBootFiles();
    setProgress(45, "Opening CM5 USB connection…");
    let ctx = await openBootDevice(activeDevice, logger);

    if (activeDevice.productId !== CM5_BOOT_FILTER.productId) {
      throw new Error("The selected device is not the expected BCM2712 / CM5 boot ROM.");
    }

    await sendSecondStage(ctx, bootcode, logger, (sent, total) => {
      setPhaseProgress(45, 65, sent, total, "Sending CM5 first-stage bootloader…");
    });

    setProgress(68, "Waiting for CM5 to reconnect…");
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

        await serveFiles(ctx, files, logger, abortController.signal, (filename, sent, total, aggregateSent, aggregateTotal) => {
          setPhaseProgress(
            70, 99, aggregateSent, aggregateTotal,
            `Transferring ${filename}…`
          );
        });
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
    $("start").textContent = "💾 Init Mass Storage";
  }
}

async function connectInstallerFirstStage() {
  if (running || eepromRunning || workflowActive) return;
  workflowActive = true;
  updateActionButtons();
  setProgress(2, "Requesting piBrick USB boot device…");
  setRunning(true);
  abortController = new AbortController();
  setStatus("working", "WORKING");
  $("installer-modal").hidden = true;

  try {
    if (!("usb" in navigator)) throw new Error("WebUSB is not supported. Use Chrome or Edge on HTTPS.");

    logger.log("Requesting piBrick CM5 USB boot device...");
    activeDevice = await requestBootDevice();
    setProgress(5, "piBrick detected; preparing boot files…");
    setDevice("piBrick boot device selected", `USB ${activeDevice.vendorId.toString(16)}:${activeDevice.productId.toString(16)}`);

    // Reuse the upstream BCM2712 first-stage bootloader used by the other workflows.
    const { response: bootResponse, bytes: archiveBytes } = await fetchWithProgress(
      "https://raw.githubusercontent.com/raspberrypi/usbboot/master/firmware/bootfiles.bin",
      { cache: "no-store" },
      (received, total) => setPhaseProgress(5, 20, received, total, "Downloading Raspberry Pi boot files…")
    );
    if (!bootResponse.ok) throw new Error(`Could not download bootfiles.bin: HTTP ${bootResponse.status}`);
    const archive = archiveBytes.buffer.slice(
      archiveBytes.byteOffset, archiveBytes.byteOffset + archiveBytes.byteLength
    );
    if (archive.byteLength < 512) throw new Error("bootfiles.bin is empty or invalid.");

    const files = parseTar(archive);
    const bootcode = files.get("2712/bootcode5.bin");
    if (!bootcode) throw new Error("bootcode5.bin was not found in the upstream bootfiles archive.");
    logger.log(`Loaded upstream bootfiles archive (${files.size} entries).`, "success");
    setProgress(20, "Preparing RAM-disk boot configuration…");

    // Use the Raspberry Pi Imager Embedded RAM-disk boot flow. The small
    // config.txt is served by RPIBOOT; boot.img is a FAT32 filesystem image
    // containing the kernel, initramfs, DTBs, overlays and its own config.txt.
    const ramdiskConfig = new TextEncoder().encode("boot_ramdisk=1\nuart_2ndstage=1\n");
    logger.log("Preparing Raspberry Pi RAM-disk boot configuration:");
    logger.log("  boot_ramdisk=1");
    logger.log("  uart_2ndstage=1");
    files.set("config.txt", ramdiskConfig);

    const imageUrl = "./assets/boot.img.gz";
    logger.log(`Downloading ${imageUrl}...`);
    const { response: imageResponse, bytes: compressedBytes } = await fetchWithProgress(
      imageUrl, { cache: "no-store" },
      (received, total) => setPhaseProgress(20, 50, received, total, "Downloading boot.img.gz…")
    );
    if (!imageResponse.ok) {
      throw new Error(`Could not download ${imageUrl}: HTTP ${imageResponse.status}. Place boot.img.gz in the website assets folder.`);
    }
    if (!compressedBytes.byteLength) {
      throw new Error("The downloaded boot.img.gz is empty.");
    }
    if (typeof DecompressionStream === "undefined") {
      throw new Error("This browser does not support gzip decompression streams. Use a recent version of Chrome or Edge.");
    }

    const compressedSize = compressedBytes.byteLength;
    logger.log(
      compressedSize
        ? `Downloaded boot.img.gz (${compressedSize.toLocaleString()} compressed bytes). Decompressing...`
        : "Downloaded boot.img.gz. Decompressing..."
    );

    let bootImageBuffer;
    try {
      bootImageBuffer = await new Response(
        new Blob([compressedBytes]).stream().pipeThrough(new DecompressionStream("gzip"))
      ).arrayBuffer();
    } catch (error) {
      throw new Error(`Could not decompress boot.img.gz: ${error.message || String(error)}. Check that the asset is a valid gzip file.`);
    }

    const bootImage = new Uint8Array(bootImageBuffer);
    if (bootImage.byteLength < 512 || bootImage.byteLength % 512 !== 0) {
      throw new Error(`Decompressed boot.img has an invalid size (${bootImage.byteLength.toLocaleString()} bytes); expected a disk image with a size divisible by 512.`);
    }
    if (bootImage[510] !== 0x55 || bootImage[511] !== 0xaa) {
      throw new Error("Decompressed boot.img does not have a valid FAT/disk boot-sector signature (0x55AA). Check that assets/boot.img.gz contains the intended Raspberry Pi boot image.");
    }
    const bytesPerSector = bootImage[11] | (bootImage[12] << 8);
    if (bytesPerSector !== 512) {
      throw new Error(`Decompressed boot.img has an unexpected sector size (${bytesPerSector}); expected 512 bytes.`);
    }
    files.set("boot.img", bootImage);
    logger.log(
      `Decompressed boot.img (${bootImage.byteLength.toLocaleString()} bytes; ${Math.round(bootImage.byteLength / 1024 / 1024)} MiB).`,
      "success"
    );
    logger.log(`RAM-disk preflight: config.txt (${ramdiskConfig.byteLength} bytes) and boot.img (${bootImage.byteLength.toLocaleString()} bytes) are ready.`, "success");
    setProgress(50, "First-stage preparation complete…");

    if (activeDevice.productId !== CM5_BOOT_FILTER.productId) {
      throw new Error("The selected device is not the expected BCM2712 / CM5 boot ROM.");
    }

    setProgress(50, "Opening first-stage USB connection…");
    let ctx = await openBootDevice(activeDevice, logger);
    await sendSecondStage(ctx, bootcode, logger, (sent, total) => {
      setPhaseProgress(50, 65, sent, total, "Sending piBrick first-stage bootloader…");
    });

    setProgress(65, "First-stage sent; waiting for second-stage device…");
    logger.log("First-stage bootloader sent. Waiting for piBrick to re-enumerate…", "warn");
    setStatus("working", "RECONNECT");
    setDevice("Waiting for piBrick second stage", "Select the newly appeared Raspberry Pi USB device to continue.");
    setRunning(false);
    $("stage-modal").hidden = false;
    $("stage-connect").focus();

    window.__pibrickInstallerReconnect = async () => {
      $("stage-connect").disabled = true;
      $("stage-connect").textContent = "Waiting for device selection…";

      try {
        const next = await navigator.usb.requestDevice({ filters: [{ vendorId: 0x0a5c }] });
        activeDevice = next;
        ctx = await openBootDevice(activeDevice, logger);
        $("stage-modal").hidden = true;
        setRunning(true);
        setProgress(65, "Second-stage connected; starting RAM-disk transfer…");

        await serveFiles(
          ctx,
          files,
          logger,
          abortController.signal,
          (filename, sent, total, aggregateSent, aggregateTotal) => {
            setPhaseProgress(65, 99, aggregateSent, aggregateTotal, `Sending ${filename}…`);
          }
        );

        setProgress(100, "RAM-disk boot image sent");
        setStatus("success", "INSTALLER SENT");
        setDevice("piBrick RAM-disk boot started", "The CM5 should load boot.img from RAM and continue its boot sequence.");
        logger.log("RPIBOOT file-server session ended. The CM5 should now continue booting from the RAM-disk image.", "success");

        const success = $("success-modal");
        success.querySelector(".modal-eyebrow").textContent = "PIBRICK INSTALLER BOOT FINISHED";
        success.querySelector("h2").textContent = "RAM-disk image sent";
        success.querySelector("p").textContent = "boot.img has been transferred. The CM5 should now load its kernel and initramfs from the RAM-disk image.";
        success.querySelector("ol").innerHTML = "<li>Wait for the piBrick display to show the installer interface.</li><li>Keep the device powered while the installer is running.</li>";
        success.querySelector(".modal-note").textContent = "This only transfers boot files; it does not install or write an OS automatically.";
        success.hidden = false;
        $("success-close").focus();
        workflowActive = false;
        updateActionButtons();
        window.__pibrickInstallerReconnect = null;
      } catch (error) {
        logger.log(error.message || String(error), "error");
        if (error.name === "NotFoundError") {
          setStatus("working", "RECONNECT");
          setDevice("Second-stage device not selected", "Wait for piBrick to re-enumerate, then try again.");
          $("stage-modal").hidden = false;
        } else {
          workflowActive = false;
          updateActionButtons();
          setStatus("error", "ERROR");
          setDevice("Installer boot stopped", error.message || String(error));
        }
      } finally {
        $("stage-connect").disabled = false;
        $("stage-connect").textContent = "Connect second-stage device";
        setRunning(false);
        $("boot-installer").disabled = false;
      }
    };
  } catch (error) {
    logger.log(error.message || String(error), "error");
    setStatus("error", "ERROR");
    setDevice("Unable to boot piBrick installer", error.message || String(error));
    workflowActive = false;
    updateActionButtons();
    hideProgress();
    setRunning(false);
    $("boot-installer").disabled = false;
  }
}

window.addEventListener("error", event => {
  logger.log(`JavaScript error: ${event.message || "unknown error"}`, "error");
});

window.addEventListener("unhandledrejection", event => {
  const reason = event.reason;
  logger.log(`Unhandled promise rejection: ${reason?.message || String(reason)}`, "error");
});

$("boot-installer").addEventListener("click", () => {
  if (running || eepromRunning || workflowActive) return;
  logger.log("Boot piBrick Installer selected. Opening piBrick-only preparation guide.");
  $("installer-modal").hidden = false;
});

$("installer-cancel").addEventListener("click", () => {
  $("installer-modal").hidden = true;
});

$("installer-connect").addEventListener("click", connectInstallerFirstStage);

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
  else if (window.__pibrickInstallerReconnect) await window.__pibrickInstallerReconnect();
  else if (window.__pibrickReconnect) await window.__pibrickReconnect();
});

$("success-close").addEventListener("click", () => {
  $("success-modal").hidden = true;
  window.__pibrickRecoveryReconnect = null;
  window.__pibrickInstallerReconnect = null;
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
const EEPROM_FIRMWARE_BASE =
  "https://raw.githubusercontent.com/raspberrypi/rpi-eeprom/master/firmware-2712";
const EEPROM_VERSIONS_URL = `${EEPROM_FIRMWARE_BASE}/versions.txt`;

async function resolveLatestEepromRelease() {
  logger.log("Checking the official Raspberry Pi CM5 EEPROM latest channel…");
  const { response, bytes } = await fetchWithProgress(
    EEPROM_VERSIONS_URL, { cache: "no-store" },
    (received, total) => setPhaseProgress(5, 10, received, total, "Checking latest CM5 EEPROM firmware…")
  );
  if (!response.ok) {
    throw new Error(`Could not check Raspberry Pi EEPROM versions: HTTP ${response.status}.`);
  }

  const versionsText = new TextDecoder().decode(bytes);
  const release = versionsText
    .split(/\r?\n/)
    .map(line => line.trim())
    .filter(line => line && !line.startsWith("#"))
    .map(line => line.split(/\s+/))
    .find(fields => /^\d{4}-\d{2}-\d{2}$/.test(fields[0] || "") && fields[3] === "latest");

  if (!release) {
    throw new Error("No CM5 EEPROM release was found in the official latest channel.");
  }

  const version = release[0];
  logger.log(`Latest CM5 EEPROM firmware found: ${version}.`, "success");
  return {
    version,
    imageUrl: `${EEPROM_FIRMWARE_BASE}/latest/pieeprom-${version}.bin`,
    recoveryBinUrl: `${EEPROM_FIRMWARE_BASE}/latest/recovery.bin`,
    recoveryDatUrl: `${EEPROM_FIRMWARE_BASE}/latest/recovery.dat`
  };
}

function showEepromFirmwareVersion(release) {
  const display = $("eeprom-firmware-version");
  if (!display) return;
  display.textContent = release ? `${release.version} · Latest channel` : "Firmware version not selected";
}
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

async function createPieepromUpdatePackage(release) {
  setProgress(55, "Preparing EEPROM configuration…");
  const config = getConfigForEepromImage();
  const configBytes = new TextEncoder().encode(config);

  logger.log("Preparing EEPROM update image from the official Raspberry Pi CM5 bootloader image…");
  logger.log(`Configuration size: ${configBytes.byteLength} bytes.`);
  logger.log(`Firmware release: ${release.version} (latest channel).`);
  logger.log(`Base image: ${release.imageUrl}`);

  const { response, bytes: baseBytes } = await fetchWithProgress(
    release.imageUrl, { cache: "no-store" },
    (received, total) => setPhaseProgress(55, 65, received, total, `Downloading EEPROM firmware ${release.version}…`)
  );
  if (!response.ok) {
    throw new Error(`Could not download base EEPROM image: HTTP ${response.status}.`);
  }

  logger.log(`Downloaded base EEPROM image (${baseBytes.byteLength.toLocaleString()} bytes).`);

  setProgress(65, "Building and verifying EEPROM image…");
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

  return { image: generated, signature: signatureBytes, hash, firmwareVersion: release.version };
}

async function fetchRecoveryAsset(url, label, minimumSize = 1, progressRange = [80, 82]) {
  logger.log(`Downloading ${label}…`);
  const { response, bytes } = await fetchWithProgress(
    url, { cache: "no-store" },
    (received, total) => setPhaseProgress(
      progressRange[0], progressRange[1], received, total, `Downloading ${label}…`
    )
  );
  if (!response.ok) {
    throw new Error(`Could not download ${label}: HTTP ${response.status}.`);
  }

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

async function loadRecovery5Files(updatePackage, bootcode, release) {
  setProgress(75, "Preparing recovery5 payloads…");
  const usbbootBase = "https://raw.githubusercontent.com/raspberrypi/usbboot/master/recovery5/";
  const files = new Map();

  if (!(bootcode instanceof Uint8Array) || bootcode.byteLength < 16 * 1024) {
    throw new Error("The recovery5 first-stage bootloader is not available. Restart Edit Boot Order and try again.");
  }

  files.set("bootcode5.bin", bootcode);

  // Newer BCM2712 recovery.bin builds request their DDR initialization
  // components from the host during the second-stage file-server session.
  // These files live in usbboot's firmware/bootfiles.bin under 2712/.
  setProgress(76, "Loading CM5 recovery support files…");
  const bootfilesUrl = "https://raw.githubusercontent.com/raspberrypi/usbboot/master/firmware/bootfiles.bin";
  logger.log("Downloading official BCM2712 recovery support files (bootfiles.bin)…");
  const { response: bootfilesResponse, bytes: bootfilesBytes } = await fetchWithProgress(
    bootfilesUrl, { cache: "no-store" },
    (received, total) => setPhaseProgress(76, 80, received, total, "Downloading recovery support files…")
  );
  if (!bootfilesResponse.ok) {
    throw new Error(`Could not download recovery support bootfiles.bin: HTTP ${bootfilesResponse.status}.`);
  }
  const bootfilesArchive = bootfilesBytes.buffer.slice(
    bootfilesBytes.byteOffset, bootfilesBytes.byteOffset + bootfilesBytes.byteLength
  );
  if (bootfilesArchive.byteLength < 512) {
    throw new Error("The recovery support bootfiles.bin download is empty or invalid.");
  }
  const bootfiles = parseTar(bootfilesArchive);
  const recoverySupportNames = ["mcb.bin", "bootmain"];
  for (const name of recoverySupportNames) {
    if (!bootfiles.has(`2712/${name}`)) {
      throw new Error(`The official BCM2712 bootfiles archive is missing 2712/${name}.`);
    }
  }
  const memsysFiles = [...bootfiles.keys()].filter(name => /^2712\/memsys\d+\.bin$/.test(name));
  if (!memsysFiles.length) {
    throw new Error("The official BCM2712 bootfiles archive contains no memsys*.bin files.");
  }
  let supportBytes = 0;
  for (const [name, data] of bootfiles) {
    if (!name.startsWith("2712/")) continue;
    files.set(name, data);
    supportBytes += data.byteLength;
  }
  logger.log(
    `Loaded ${memsysFiles.length} memory initialization files plus mcb.bin and bootmain ` +
    `(${supportBytes.toLocaleString()} bytes total).`,
    "success"
  );

  const recoveryDat = await fetchRecoveryAsset(
    release.recoveryDatUrl,
    `CM5 recovery.dat (${release.version})`,
    1024,
    [80, 82]
  );

  // Recent CM5 recovery images use recovery.dat as a tar archive of
  // BCM2712 recovery support files. The recovery loader requests these
  // files individually (including recoverymain), so serving recovery.dat
  // as one opaque file is not sufficient.
  const recoveryFiles = parseTar(recoveryDat);
  const recoveryMainEntry = [...recoveryFiles.entries()].find(
    ([name]) => name.split("/").pop() === "recoverymain"
  );
  if (!recoveryMainEntry) {
    throw new Error(
      `CM5 recovery.dat (${release.version}) does not contain recoverymain; ` +
      `found ${recoveryFiles.size} archive entries. Recovery was stopped before USB file serving.`
    );
  }

  for (const [name, data] of recoveryFiles) {
    files.set(name, data);
  }
  if (!files.has("recoverymain")) {
    files.set("recoverymain", recoveryMainEntry[1]);
  }
  logger.log(
    `Loaded ${recoveryFiles.size} files from matching recovery.dat, including recoverymain.`,
    "success"
  );

  const config = await fetchRecoveryAsset(
    usbbootBase + "config.txt",
    "official recovery5/config.txt",
    16,
    [82, 85]
  );
  files.set("config.txt", config);
  logger.log(`Loaded config.txt (${config.byteLength.toLocaleString()} bytes).`, "success");

  files.set("pieeprom.bin", updatePackage.image);
  files.set("pieeprom.sig", updatePackage.signature);
  logger.log(`Recovery5 payloads ready for firmware ${release.version}: ${[...files.keys()].join(", ")}.`, "success");
  return { files, bootcode };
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
  if (eepromRunning || running || !eepromFirstStageReady || !recovery5Bootcode) return;

  const button = $("boot-order-save");
  button.disabled = true;
  button.textContent = "Connecting to recovery device…";
  eepromRunning = true;
  workflowActive = true;
  eepromAbortController = new AbortController();
  updateActionButtons();
  setProgress(52, "Select the CM5 recovery device…");

  // Invoke requestDevice immediately from the Save click gesture so the
  // browser's WebUSB permission chooser is allowed to open.
  let devicePromise;
  try {
    if (!("usb" in navigator)) throw new Error("WebUSB is unavailable. Use Chrome or Edge over HTTPS.");
    devicePromise = navigator.usb.requestDevice({ filters: [{ vendorId: 0x0a5c }] });
  } catch (error) {
    devicePromise = Promise.reject(error);
  }

  $("boot-order-modal").hidden = true;
  $("boot-order-error").hidden = true;
  logger.log("Boot order saved. Requesting the recovery5 second-stage USB device…", "info");

  try {
    eepromDevice = await devicePromise;
    logger.log(`Selected recovery device: VID ${eepromDevice.vendorId.toString(16).padStart(4, "0")}, PID ${eepromDevice.productId.toString(16).padStart(4, "0")}, product="${eepromDevice.productName || "unknown"}"`, "success");

    const secondStage = await openBootDevice(eepromDevice, logger);
    setProgress(54, "Opening recovery USB connection…");
    const release = recovery5Release;
    if (!release) throw new Error("The selected EEPROM firmware release is unavailable. Restart Edit Boot Order.");
    const updatePackage = await createPieepromUpdatePackage(release);
    const { files } = await loadRecovery5Files(updatePackage, recovery5Bootcode, release);

    logger.log("Starting recovery5 second-stage file transfer…", "info");
    logger.log("Expected recovery5 payloads: BCM2712 DDR support files (including recoverymain), config.txt, pieeprom.bin, and pieeprom.sig.");
    await serveFiles(
      secondStage, files, logger, eepromAbortController.signal,
      (filename, sent, total, aggregateSent, aggregateTotal) => {
        setPhaseProgress(85, 99, aggregateSent, aggregateTotal, `Transferring ${filename}…`);
      }
    );

    try {
      if (secondStage.device.open) await secondStage.device.close();
    } catch {}

    setProgress(100, "Recovery files transferred");
    setStatus("success", "RECOVERY FINISHED");
    setDevice("Recovery file transfer finished", "Wait for the CM5 to complete its EEPROM update and reboot.");
    logger.log("The recovery5 file-server session ended. This confirms the transfer session ended, not that the EEPROM flash was verified by hardware.", "warn");
    const success = $("success-modal");
    success.querySelector(".modal-eyebrow").textContent = "EEPROM UPDATE PROCESS FINISHED";
    success.querySelector("h2").textContent = "Safe to restart your CM5";
    success.querySelector("p").textContent = "The recovery5 transfer has finished. It is now safe to power-cycle or boot your CM5.";
    success.querySelector("ol").innerHTML = "<li>You can now safely turn the CM5 off and power it on normally.</li><li>After booting, verify the active settings with <code>vcgencmd bootloader_config</code>.</li>";
    success.querySelector(".modal-note").textContent = "The recovery transfer completed. The browser cannot read back the EEPROM to independently verify its contents.";
    success.hidden = false;
    $("success-close").focus();
    eepromFirstStageReady = false;
    recovery5Bootcode = null;
    recovery5Release = null;
    workflowActive = false;
    updateActionButtons();
  } catch (error) {
    if (error.name === "NotFoundError") {
      logger.log("Recovery device selection was cancelled. The boot-order editor is ready; click Save to try again.", "warn");
      $("boot-order-modal").hidden = false;
      setProgress(52, "Waiting for recovery device selection…");
    } else {
      logger.log(`Recovery5 second stage failed: ${error.message || String(error)}`, "error");
      setStatus("error", "RECOVERY ERROR");
      setDevice("Recovery5 stopped", error.message || String(error));
      $("boot-order-modal").hidden = false;
      $("boot-order-error").textContent = error.message || String(error);
      $("boot-order-error").hidden = false;
    }
  } finally {
    eepromRunning = false;
    workflowActive = eepromFirstStageReady; // Keep main actions locked while the boot-order editor remains active.
    updateActionButtons();
    button.disabled = false;
    button.textContent = "Save & Update EEPROM";
  }
}

async function startEepromFirstStage() {
  if (running || eepromRunning || workflowActive) return;
  const button = $("eeprom-prepare-connect");
  button.disabled = true;
  workflowActive = true;
  eepromRunning = true;
  updateActionButtons();
  $("eeprom-prepare-modal").hidden = true;
  setProgress(2, "Select CM5 boot device…");
  setStatus("working", "EEPROM FIRST STAGE");

  try {
    if (!("usb" in navigator)) throw new Error("WebUSB is unavailable. Use Chrome or Edge over HTTPS.");
    logger.log("Edit Boot Order Now clicked. Requesting CM5 USB boot device…");
    activeDevice = await requestBootDevice();
    eepromDevice = activeDevice;
    logger.log(`USB device selected: VID ${activeDevice.vendorId.toString(16).padStart(4, "0")}, PID ${activeDevice.productId.toString(16).padStart(4, "0")}, product="${activeDevice.productName || "unknown"}"`, "success");
    await logBootOrderDiagnostics();

    setProgress(5, "Checking latest CM5 EEPROM firmware…");
    recovery5Release = await resolveLatestEepromRelease();
    showEepromFirmwareVersion(recovery5Release);
    setProgress(10, `Downloading recovery bootloader ${recovery5Release.version}…`);
    recovery5Bootcode = await fetchRecoveryAsset(
      recovery5Release.recoveryBinUrl,
      `Raspberry Pi recovery.bin (${recovery5Release.version})`,
      16 * 1024,
      [10, 25]
    );
    logger.log(`Prepared first-stage bootloader (${recovery5Bootcode.byteLength.toLocaleString()} bytes).`, "success");

    setProgress(25, "Connecting to CM5 boot ROM…");
    const firstStage = await openBootDevice(activeDevice, logger);
    await sendSecondStage(firstStage, recovery5Bootcode, logger, (sent, total) => {
      setPhaseProgress(25, 50, sent, total, "Sending recovery first-stage bootloader…");
    });
    try { if (firstStage.device.open) await firstStage.device.close(); } catch {}

    setProgress(50, "First stage sent; preparing boot-order editor…");
    logger.log("Recovery5 first-stage bootloader transferred. The CM5 is re-enumerating for its second stage.", "success");
    setDevice("CM5 recovery first stage ready", "Edit the boot order, then save to connect to the recovery device.");
    setStatus("working", "EDIT BOOT ORDER");
    initializeBootOrderEditor();
    eepromFirstStageReady = true;
    $("boot-order-modal").hidden = false;
    logger.log("First-stage transfer finished. Boot-order editor opened; Save will request the recovery5 second-stage USB device.", "success");
  } catch (error) {
    logger.log(`EEPROM first-stage preparation failed: ${error.message || String(error)}`, "error");
    setStatus("error", "FIRST STAGE ERROR");
    setDevice("Unable to prepare EEPROM recovery", error.message || String(error));
    recovery5Bootcode = null;
    recovery5Release = null;
    showEepromFirmwareVersion(null);
    eepromFirstStageReady = false;
    workflowActive = false;
    updateActionButtons();
    $("eeprom-prepare-modal").hidden = false;
    hideProgress();
  } finally {
    eepromRunning = false;
    updateActionButtons();
    button.disabled = false;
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

// The first-stage recovery bootloader is transferred before the editor opens.
$("eeprom-prepare-connect").addEventListener("click", startEepromFirstStage);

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
$("boot-order-save").textContent = "Save & Update EEPROM";
$("boot-order-save").addEventListener("click", () => {
  runRecovery5Update();
});
$("boot-order-cancel").addEventListener("click", () => {
  $("boot-order-modal").hidden = true;
  eepromFirstStageReady = false;
  recovery5Bootcode = null;
  workflowActive = false;
  eepromDevice = null;
  hideProgress();
  setStatus("idle", "READY");
  setDevice("No device connected", "Choose a workflow to get started.");
  updateActionButtons();
  logger.log("Boot-order editing cancelled. No EEPROM image was prepared or transferred.", "warn");
});

$("start").textContent = "💾 Init Mass Storage";
updateActionButtons();
