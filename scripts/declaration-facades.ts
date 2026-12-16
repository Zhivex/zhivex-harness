import { mkdir, writeFile } from "node:fs/promises";
import path from "node:path";
import manifest from "../package.json";

// tsc preserves relative imports across packages. Keep the historical public
// declaration paths and ship the complete compiler tree alongside them.
export async function writeDeclarationFacades(directory: string) {
  for (const { types } of Object.values(manifest.exports)) {
    const name = types.replace(/^\.\/dist\//, "");
    const file = path.join(directory, name);
    const target = path.join(directory, "core/src", name.replace(/\.d\.ts$/, ".js"));
    const relative = path.relative(path.dirname(file), target).split(path.sep).join("/");
    await mkdir(path.dirname(file), { recursive: true });
    await writeFile(file, `export * from "./${relative}";\n`);
  }
}

if (import.meta.main) await writeDeclarationFacades("dist");
