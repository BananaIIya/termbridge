import fs from "node:fs";

// tsc never removes outputs for deleted or renamed sources. Keep native
// binaries available to build:js, but recreate both generated JS trees.
for (const directory of ["apps", "packages"]) {
  fs.rmSync(new URL(`../dist/${directory}/`, import.meta.url), { recursive: true, force: true });
}
