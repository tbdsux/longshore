const PER_CHUNK = 6;
const SIZE = 500;
const PART_MS = 90;

export class UploadDemo extends HTMLElement {
  cells!: HTMLElement[];
  log!: HTMLElement;
  main!: HTMLButtonElement;
  fail!: HTMLButtonElement;
  stored = 0;
  cutAt!: number;
  failNext = false;

  connectedCallback() {
    // Not in the constructor, because React adds the children and attributes after it creates the element.
    this.cells = [...this.querySelectorAll<HTMLElement>(".stack i")];
    this.log = this.querySelector<HTMLElement>("[data-log]")!;
    this.main = this.querySelector<HTMLButtonElement>("[data-main]")!;
    this.fail = this.querySelector<HTMLButtonElement>("[data-fail]")!;
    this.cutAt = Number(this.dataset.droppedAt);
    this.main.addEventListener("click", () => this.act());
    this.fail.addEventListener("click", () => this.armFailure(!this.failNext));
    this.querySelector<HTMLElement>(".buttons")!.hidden = false;

    // Load up to the dropped connection, then wait for the visitor. Without motion, start there.
    if (matchMedia("(prefers-reduced-motion: reduce)").matches) this.drop(this.cutAt, 24);
    else void this.start();
  }

  action: "reconnect" | "cut" | "restart" = "cut";

  act() {
    if (this.action === "cut") this.cutAt = this.stored;
    else if (this.action === "reconnect") void this.resume();
    else {
      this.cutAt = -1;
      void this.start();
    }
  }

  set(action: UploadDemo["action"], status: string) {
    this.action = action;
    this.main.textContent = { cut: "Cut the connection", reconnect: "Reconnect", restart: "Upload it again" }[action];
    this.querySelector("[data-status]")!.textContent = status;
  }

  armFailure(on: boolean) {
    this.failNext = on;
    this.fail.setAttribute("aria-pressed", String(on));
  }

  show(stored: number) {
    this.stored = stored;
    this.cells.forEach((cell, i) => (cell.className = i < stored ? "stored" : ""));
    this.querySelector("[data-stored]")!.textContent = `${Math.min(stored * 8, SIZE)} MB`;
  }

  request(name: string) {
    const item = document.createElement("li");
    const code = document.createElement("code");
    const result = document.createElement("span");
    code.textContent = name;
    item.append(code, " ", result);
    this.log.append(item);

    while (this.log.children.length > 5) this.log.firstElementChild!.remove();

    return (text: string) => (result.textContent = text);
  }

  wait = (ms: number) => new Promise((done) => setTimeout(done, ms));

  async start() {
    this.log.replaceChildren();
    this.show(0);
    this.fail.disabled = false;
    this.set("cut", "Uploading.");
    const answer = this.request("POST /api/upload");
    await this.wait(200);
    answer("201 created");
    await this.send();
  }

  async resume() {
    this.cutAt = -1;
    this.set("cut", "Uploading.");
    const answer = this.request("HEAD how much is stored?");
    await this.wait(500);
    answer(`200 ${this.stored * 8} MB`);
    await this.send();
  }

  async send() {
    while (this.stored < this.cells.length) {
      const from = this.stored;
      const answer = this.request(`PATCH from ${from * 8} MB`);

      for (const end = Math.min(from + PER_CHUNK, this.cells.length); this.stored < end; ) {
        this.cells[this.stored]!.className = "sending";
        await this.wait(PART_MS);

        if (this.cutAt === this.stored) {
          answer("connection lost");

          return this.drop(this.stored);
        }

        this.show(this.stored + 1);
      }

      answer("204 stored");
    }

    await this.finish();
  }

  drop(at: number, from?: number) {
    this.show(at);
    this.cells[at]!.className = "lost";

    if (from !== undefined) this.log.innerHTML = `<li><code>PATCH from ${from * 8} MB</code> <span>connection lost</span></li>`;

    this.set("reconnect", "The connection dropped.");
  }

  async finish(): Promise<void> {
    this.set("cut", "Every byte is in. Running onStored.");
    this.main.disabled = true;
    this.fail.disabled = true;
    const answer = this.request("POST finish");
    await this.wait(900);

    if (this.failNext) {
      this.armFailure(false);
      answer("500 callback_failed");
      this.set("cut", "onStored failed, so the client tries again.");
      await this.wait(1200);

      return this.finish();
    }

    answer('200 { fileId: "8f3c…" }');
    this.main.disabled = false;
    this.set("restart", "Your code has run, so the upload is done.");
  }
}

customElements.define("upload-demo", UploadDemo);
