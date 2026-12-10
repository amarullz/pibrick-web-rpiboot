# piBrick Web RPIBoot

A browser-based USB boot utility for putting a Raspberry Pi Compute Module 5 (CM5) into USB mass-storage mode, so its eMMC can be accessed by the host computer.

**Website:** https://rpiboot.pibrick.net  
**Repository:** https://github.com/amarullz/pibrick-web-rpiboot

The application runs in a Chromium-based browser and uses WebUSB. It does **not** flash an operating-system image. Once the CM5 exposes its eMMC as USB mass storage, use Raspberry Pi Imager, balenaEtcher, or another disk-imaging tool.

## Features

- Browser-based CM5 USB boot flow; no local `rpiboot` installation.
- Separate first-stage and second-stage connection prompts.
- piBrick and CM5 IO Board boot-mode instructions.
- Live log with copy and clear controls.
- Loads the Raspberry Pi `bootfiles.bin` archive and the mass-storage-gadget overlay files at runtime.
- Responsive dark interface with links to piBrick resources.

## Requirements

- Raspberry Pi Compute Module 5 with eMMC.
- A USB data cable and a host USB port.
- A recent Chromium-based browser such as Google Chrome or Microsoft Edge.
- HTTPS (the GitHub Pages deployment provides a secure context).
- Permission to access the USB device.
- For piBrick, follow the on-screen hardware instructions in the **piBrick** tab.
- For a CM5 IO Board, follow the on-screen **CM5 IO Board** instructions and the documentation for the exact board revision.

WebUSB is not supported by Firefox or Safari. Availability on Android varies by device and browser; this project is primarily intended for desktop Chromium browsers.

## Using piBrick Web RPIBoot

1. Open https://rpiboot.pibrick.net in Chrome or Edge.
2. Click **Connect**.
3. In the popup, select the **piBrick** or **CM5 IO Board** tab and follow the boot-mode instructions.
4. Click **Connect** in the popup and select the Raspberry Pi USB boot device in the browser's device picker.
5. Wait while the first-stage bootloader is transferred. Follow the second-stage popup when the CM5 disconnects and re-enumerates.
6. Click **Connect second-stage device** and select the newly enumerated Raspberry Pi USB device.
7. Wait for the file-server process to finish. The success dialog explains the next steps.
8. Confirm that the CM5 eMMC appears as a USB mass-storage drive in the host operating system.
9. Use Raspberry Pi Imager, balenaEtcher, or another disk-imaging utility to write an OS image to the eMMC.

The success dialog indicates that the browser-side RPIBOOT file-server session ended. It does not independently inspect the host operating system's disk list. Confirm that the eMMC is visible before attempting to flash it.

## piBrick boot-mode guide

The in-app guide describes the piBrick sequence:

1. Press and hold the **top-right button**.
2. While holding it, slide the **Power On switch** to turn piBrick on.
3. Then press the **top-left power button**.
4. Release the buttons and keep the USB data cable connected.

Use the in-app guide and your hardware revision's documentation if your device's controls differ.

## CM5 IO Board boot-mode guide

The in-app guide explains that the CM5 IO Board must enter USB boot mode with its nRPIBOOT signal asserted while powering on. Jumper/button placement can vary by board revision; consult the relevant IO Board documentation for the exact procedure.

## How it works

1. The browser requests access to the CM5 USB boot ROM device (BCM2712 USB ID `0a5c:2712`).
2. The app downloads the upstream `firmware/bootfiles.bin` archive and extracts the files needed by the second-stage bootloader.
3. It transfers `bootcode5.bin`.
4. After the CM5 re-enumerates, the user explicitly selects the second-stage USB device.
5. The browser serves requested files from the firmware archive and from `mass-storage-gadget64/`, including `config.txt` and `boot.img`.
6. The CM5 boots the mass-storage gadget, which exposes the eMMC to the host over USB.

The host operating system, not this web application, mounts and writes the mass-storage device.

## Deployment to GitHub Pages

This repository is intended for GitHub Pages.

1. Push the repository to `amarullz/pibrick-web-rpiboot`.
2. In GitHub, open **Settings → Pages** and configure deployment from the desired branch/root (or the project's chosen Pages workflow).
3. Configure the custom domain `rpiboot.pibrick.net`.
4. Ensure the repository root contains the `CNAME` file with exactly `rpiboot.pibrick.net`.
5. At the DNS provider, create the appropriate GitHub Pages DNS record for `rpiboot.pibrick.net` according to GitHub's current Pages documentation.
6. Enable HTTPS after GitHub Pages verifies the domain.

The site is static and does not require a build step.

## Project structure

```text
.
├── CNAME
├── LICENSE
├── README.md
├── index.html
├── assets/
│   ├── pibrick-logo.svg
│   └── style.css
└── src/
    ├── logger.js
    ├── main.js
    ├── rpiboot.js
    ├── tar.js
    └── usb.js
```

## Upstream source and licensing

This project uses protocol and firmware-file conventions from the Raspberry Pi [`usbboot`](https://github.com/raspberrypi/usbboot) project.

- The original host-side `usbboot` source is licensed under Apache-2.0; see the upstream repository for its license and notices.
- Firmware and boot files may have separate licensing terms. They are fetched at runtime from the upstream repository and are not bundled in this repository.
- This project's own source and website files are licensed under the MIT License in [`LICENSE`](LICENSE), except for third-party assets and materials that retain their own licenses.
- The piBrick logo is supplied by the piBrick project and is included as a brand asset, not as a claim that it is covered by the project's MIT license.

The application currently fetches files from the upstream `master` branch. Before a production release, review and pin a specific upstream commit or release and record the corresponding revision/checksums. A moving branch can change without a corresponding change to this application.

## Safety and limitations

- This tool does not flash or erase an OS image itself.
- Once the CM5 exposes eMMC as USB mass storage, any disk-writing application can overwrite it. Select the correct target drive carefully.
- Disconnecting the device during an image write can corrupt the eMMC contents.
- Browser USB permissions may need to be granted again after the CM5 re-enumerates.
- The WebUSB implementation is not a drop-in replacement for every `rpiboot` feature or every USB host/browser combination. Validate on the target hardware and browser before relying on it for production workflows.
- The final success dialog follows completion of the browser file-server session; it cannot guarantee that the host OS mounted the eMMC.

## Related piBrick resources

- [piBrick website](https://pibrick.net)
- [Installing CM5 eMMC OS](https://github.com/amarullz/piBrick/wiki/Installing-CM5-eMMC-OS)
- [piBrick Web Serial Monitor](https://serial.pibrick.net)
- [piBrick Web RPIBoot source](https://github.com/amarullz/pibrick-web-rpiboot)
