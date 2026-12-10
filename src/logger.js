export class Logger {
  constructor(element, countElement) {
    this.element = element;
    this.countElement = countElement;
    this.entries = [];
    this.startedAt = performance.now();
  }
  log(message, level = "info") {
    const elapsed = Math.floor((performance.now() - this.startedAt) / 1000);
    const stamp = new Date(elapsed * 1000).toISOString().slice(11, 19);
    const row = document.createElement("div");
    row.className = `log-entry ${level}`;
    const time = document.createElement("time");
    time.textContent = stamp;
    const text = document.createElement("span");
    text.textContent = message;
    row.append(time, text);
    this.element.append(row);
    this.element.scrollTop = this.element.scrollHeight;
    this.entries.push(`${stamp} [${level.toUpperCase()}] ${message}`);
    this.countElement.textContent = `${this.entries.length} entries`;
  }
  clear() {
    this.entries = [];
    this.element.replaceChildren();
    this.countElement.textContent = "0 entries";
  }
  copy() { return navigator.clipboard.writeText(this.entries.join("\n")); }
}
