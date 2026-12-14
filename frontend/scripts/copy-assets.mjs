import { cp, mkdir } from "node:fs/promises";

const target = new URL("../dist/", import.meta.url);
await mkdir(target, { recursive: true });
await cp(new URL("../index.html", import.meta.url), new URL("index.html", target));
await cp(new URL("../src/styles.css", import.meta.url), new URL("styles.css", target));
await cp(new URL("../logo.png", import.meta.url), new URL("logo.png", target));
process.stdout.write("Mini App assets copied to frontend/dist\n");
