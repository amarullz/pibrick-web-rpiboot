import { Logger } from "./logger.js";
import { requestBootDevice, openBootDevice, CM5_BOOT_FILTER } from "./usb.js";
import { parseTar } from "./tar.js";
import { sendSecondStage, serveFiles } from "./rpiboot.js";

const $ = id => document.getElementById(id);
const logger = new Logger($("log"), $("log-count"));
let activeDevice = null;
let abortController = null;
let running = false;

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
  $("start").disabled = value;
  $("stop").disabled = !value;
}
async function loadBootFiles() {
  // Pin to a specific upstream revision before production deployment. The branch
  // URL is used for this development starter and should be replaced with a release tag.
  const url = "https://raw.githubusercontent.com/raspberrypi/usbboot/master/firmware/bootfiles.bin";
  logger.log("Downloading official Raspberry Pi CM5 bootfiles.bin...");
  const response = await fetch(url, { cache: "no-store" });
  if (!response.ok) throw new Error(`Could not download bootfiles.bin: HTTP ${response.status}`);
  const archive = await response.arrayBuffer();
  if (archive.byteLength < 512) {
    const preview = new TextDecoder().decode(archive).slice(0, 120).replace(/\\s+/g, " ");
    throw new Error(`bootfiles.bin response is only ${archive.byteLength} bytes, not a valid archive. Response: ${preview}`);
  }
  logger.log(`Downloaded bootfiles.bin (${archive.byteLength.toLocaleString()} bytes).`);
  const files = parseTar(archive);
  logger.log(`Indexed ${files.size} files from bootfiles.bin.`);

  // The official rpiboot setup uses files from mass-storage-gadget64/ as
  // directory overlays in addition to firmware/bootfiles.bin. In particular,
  // config.txt and boot.img are not entries in bootfiles.bin.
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
  if (running) return;
  setRunning(true);
  abortController = new AbortController();
  setStatus("working", "WORKING");
  $("boot-modal").hidden = true;
  try {
    if (!("usb" in navigator)) throw new Error("WebUSB is not supported. Use Chrome or Edge on HTTPS.");
    logger.log("Requesting Raspberry Pi CM5 USB boot device...");
    activeDevice = await requestBootDevice();
    setDevice("CM5 boot device selected", `USB ${activeDevice.vendorId.toString(16)}:${activeDevice.productId.toString(16)}`);
    const { files, bootcode } = await loadBootFiles();

    let ctx = await openBootDevice(activeDevice, logger);
    if (activeDevice.productId !== CM5_BOOT_FILTER.productId) {
      throw new Error("The selected device is not the expected BCM2712 / CM5 boot ROM.");
    }
    await sendSecondStage(ctx, bootcode, logger);

    logger.log("The CM5 should now disconnect and re-enumerate for the second stage.", "warn");
    setDevice("Waiting for CM5 re-enumeration", "If prompted, select the newly appeared Raspberry Pi USB device.");
    // WebUSB permission may be required again after re-enumeration. User gesture is
    // required for requestDevice, so deliberately expose a second-stage reconnect button.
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
        await serveFiles(ctx, files, logger, abortController.signal);
        setStatus("success", "BOOT FILES SENT");
        setDevice("USB mass storage ready", "The CM5 eMMC should now appear as a drive on your computer.");
        logger.log("RPIBOOT file-server session ended. Check your operating system for the CM5 eMMC mass-storage device.", "success");
        $("success-modal").hidden = false;
        $("success-close").focus();
      } catch (e) {
        logger.log(e.message, "error");
        if (e.name === "NotFoundError") {
          logger.log("No device was selected. Wait for the second-stage device, then try again.", "warn");
          setStatus("working", "RECONNECT");
          setDevice("Second-stage device not selected", "Use the reconnect prompt when the CM5 appears again.");
          $("stage-modal").hidden = false;
        } else {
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
    setRunning(false);
    $("start").textContent = "Connect";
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
  if (running) return;
  logger.log("Connect clicked. Showing USB boot-mode guide.");
  $("boot-modal").hidden = false;
});
$("boot-connect").addEventListener("click", async () => {
  logger.log("User confirmed boot-mode guide and clicked Connect.");
  await connectFirstStage();
});
$("stage-connect").addEventListener("click", async () => {
  logger.log("Second-stage reconnect button clicked.");
  if (window.__pibrickReconnect) await window.__pibrickReconnect();
});
$("success-close").addEventListener("click", () => {
  $("success-modal").hidden = true;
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
$("stop").addEventListener("click", async () => {
  $("boot-modal").hidden = true;
  $("stage-modal").hidden = true;
  $("success-modal").hidden = true;
  window.__pibrickReconnect = null;
  abortController?.abort();
  try { if (activeDevice?.opened) await activeDevice.close(); } catch {}
  logger.log("Stopped by user.", "warn");
  setStatus("idle", "STOPPED");
  setDevice("No active session", "You can reconnect the CM5 and start again.");
  setRunning(false);
  $("start").textContent = "Connect";
});
$("copy").addEventListener("click", async () => {
  try { await logger.copy(); $("copy").textContent = "Copied"; setTimeout(() => $("copy").textContent = "Copy", 1200); }
  catch { logger.log("Clipboard access was blocked by the browser.", "warn"); }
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
